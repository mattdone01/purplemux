import { createHash, randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import { MissionControlError } from '@/lib/mission-control-errors';
import { itemClosedAs } from '@/lib/mission-receipts';
import type {
  IMissionAttachment,
  IMissionComment,
  IMissionCommentDelivery,
  IMissionCommentRequest,
  IMissionHistoryQuery,
  IMissionHistoryResponse,
  IMissionHistoryRow,
  IMissionThreadSummary,
  IMissionUnreadReplyThread,
  TMissionCommentAuthor,
  TMissionCommentDeliveryState,
  TMissionClosedAs,
  TMissionCommentRoute,
  TMissionItemState,
} from '@/types/mission-control';

/**
 * The reply thread, the attachment records, the owner's read marks and the history read of Mission Control
 * (ADR-0051). Unversioned side tables in the Mission Control database, like the openers: a release from before them
 * still opens the file. A comment never changes an item's state, revision or answer.
 */

export const CLOSED_ITEM_STATES: readonly TMissionItemState[] = ['answered', 'resolved', 'cancelled'];
export const HISTORY_DEFAULT_LIMIT = 20;
export const HISTORY_MAX_LIMIT = 50;
export const ANSWER_SUMMARY_MAX = 200;
/** An attachment that no answer or comment links is pruned this long after its upload (ADR-0051 §5). */
export const ORPHAN_ATTACHMENT_MS = 7 * 86_400_000;
/** A comment held for want of a live tab is tried again this often, for this long (ADR-0051 §4). */
export const COMMENT_RETRY_MS = 60_000;
export const COMMENT_RETRY_WINDOW_MS = 86_400_000;
export const NO_LIVE_TARGET = 'no-live-target';
/** A held comment whose 24 h retry window ended: nothing tries it again until the owner sends it again. */
export const RETRY_WINDOW_ENDED = 'retry-window-ended';
/** The reason an owner's "Send again" leaves on the comment while it waits for its new handoff. */
export const RESENT_BY_OWNER = 'resent-by-owner';

const EMPTY_SUMMARY: IMissionThreadSummary = { comments: 0, attachments: 0, unreadReplies: 0, lastCommentAt: null };

/**
 * Effective read watermark for an item's thread: the newest of:
 * - the owner's explicit thread read (or owner comment),
 * - the latest human answer on that item (pre-answer agent comments are behind the owner once they answer),
 * - for a cancelled item, its cancellation time (`i.updated_at`), so comments written before withdrawal don't linger
 *   while any agent comment posted AFTER cancellation still surfaces as unread.
 */
const EFFECTIVE_READ_SQL = `MAX(
  COALESCE(r.read_at, 0),
  COALESCE((SELECT MAX(a.created_at) FROM answers a WHERE a.item_id = c.item_id AND a.actor NOT LIKE 'system:%'), 0),
  CASE WHEN i.state = 'cancelled' THEN i.updated_at ELSE 0 END
)`;

interface ICommentRow {
  id: string;
  submission_id: string;
  request_hash: string;
  item_id: string;
  workspace_id: string;
  author: TMissionCommentAuthor;
  actor: string;
  text: string;
  created_at: number;
  delivery_state: TMissionCommentDeliveryState | null;
  delivery_route: TMissionCommentRoute | null;
  delivery_tab_id: string | null;
  delivery_reason: string | null;
  inbox_item_id: string | null;
  next_attempt_at: number | null;
  delivered_at: number | null;
  /** The tab whose notice failed: the next handoff prefers any other live target (review r1, finding 1). */
  avoid_tab_id: string | null;
  /** Start of the 24 h retry window: the comment's creation, or the owner's last "Send again". */
  retry_since: number | null;
}

interface IAttachmentRow {
  id: string;
  filename: string;
  mime: string;
  size: number;
  path: string;
  uploader: 'owner' | 'agent';
  actor: string;
  workspace_id: string | null;
  item_id: string | null;
  answer_id: string | null;
  comment_id: string | null;
  created_at: number;
}

export interface INewAttachment {
  id?: string;
  filename: string;
  mime: string;
  size: number;
  path: string;
  uploader: 'owner' | 'agent';
  actor: string;
  /** The agent's own workspace; null for an owner upload, which any item of the owner may link. */
  workspaceId: string | null;
  createdAt: number;
}

export interface IStoredAttachment extends IMissionAttachment {
  path: string;
  uploader: 'owner' | 'agent';
  workspaceId: string | null;
  itemId: string | null;
}

/** A comment the delivery worker should hand off now, with the item's asking tab. */
export interface ICommentToDeliver {
  comment: IMissionComment;
  askerTabId: string | null;
  /** The tab whose notice last failed; a live other target goes first. */
  avoidTabId: string | null;
}

/** An owner comment that waits on an inbox notice. */
export interface IQueuedComment {
  id: string;
  inboxItemId: string;
  tabId: string | null;
  workspaceId: string;
  /** Start of the retry window (creation, or the last "Send again"). */
  retrySince: number;
}

export interface ICommentDeliveryPatch {
  state: TMissionCommentDeliveryState;
  route?: TMissionCommentRoute | null;
  tabId?: string | null;
  reason?: string | null;
  inboxItemId?: string | null;
  nextAttemptAt?: number | null;
  deliveredAt?: number | null;
  avoidTabId?: string | null;
}

export const attachmentUrl = (id: string): string => `/api/mission-control/attachments/${encodeURIComponent(id)}`;

const hashOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const attachmentFromRow = (row: IAttachmentRow): IStoredAttachment => ({
  id: row.id,
  filename: row.filename,
  size: row.size,
  mime: row.mime,
  createdAt: row.created_at,
  url: attachmentUrl(row.id),
  path: row.path,
  uploader: row.uploader,
  workspaceId: row.workspace_id,
  itemId: row.item_id,
});

/** The served view: `path` only for a CLI read (ADR-0051 §5). */
export const attachmentView = (stored: IStoredAttachment, withPath: boolean): IMissionAttachment => ({
  id: stored.id,
  filename: stored.filename,
  size: stored.size,
  mime: stored.mime,
  createdAt: stored.createdAt,
  url: stored.url,
  ...(withPath ? { path: stored.path } : {}),
});

const deliveryFromRow = (row: ICommentRow): IMissionCommentDelivery | null => row.delivery_state === null ? null : {
  state: row.delivery_state,
  route: row.delivery_route,
  tabId: row.delivery_tab_id,
  reason: row.delivery_reason,
  deliveredAt: row.delivered_at,
};

/** A cursor names the last row of a page: its `updatedAt` and id. */
export const encodeHistoryCursor = (updatedAt: number, id: string): string =>
  Buffer.from(JSON.stringify([updatedAt, id]), 'utf8').toString('base64url');

export const decodeHistoryCursor = (cursor: string): { updatedAt: number; id: string } => {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(value) && value.length === 2 && Number.isSafeInteger(value[0]) && typeof value[1] === 'string') {
      return { updatedAt: value[0] as number, id: value[1] };
    }
  } catch {
    // Fall through to the refusal: a cursor this server did not make.
  }
  throw new MissionControlError(400, 'invalid-request', 'before is not a history cursor');
};

const likePattern = (q: string): string => `%${q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

const questionTitle = (json: string): string => {
  try {
    const title = (JSON.parse(json) as { title?: unknown }).title;
    return typeof title === 'string' ? title : '';
  } catch {
    return '';
  }
};

/** Option labels, then the answer text, at most 200 characters (ADR-0051 §2). */
export const answerSummary = (questionJson: string, requestJson: string): string | null => {
  let options: Array<{ id: string; label: string }> = [];
  let request: { optionIds?: unknown; text?: unknown; actionCompleted?: unknown };
  try {
    options = ((JSON.parse(questionJson) as { options?: Array<{ id: string; label: string }> }).options) ?? [];
    request = JSON.parse(requestJson) as typeof request;
  } catch {
    return null;
  }
  const labels = (Array.isArray(request.optionIds) ? request.optionIds : [])
    .map((optionId) => options.find((option) => option.id === optionId)?.label ?? String(optionId));
  const text = typeof request.text === 'string' ? request.text.trim() : '';
  const parts = [...labels, ...(text ? [text] : []), ...(request.actionCompleted === true && !labels.length && !text ? ['Done'] : [])];
  if (!parts.length) return null;
  const joined = parts.join(' — ').replace(/\s+/g, ' ');
  return joined.length > ANSWER_SUMMARY_MAX ? `${joined.slice(0, ANSWER_SUMMARY_MAX - 1)}…` : joined;
};

const HISTORY_STATES: Record<IMissionHistoryQuery['state'], readonly TMissionItemState[]> = {
  closed: CLOSED_ITEM_STATES,
  all: ['candidate', 'open', 'answered', 'resolved', 'cancelled'],
  open: ['open'],
  answered: ['answered'],
  resolved: ['resolved'],
  cancelled: ['cancelled'],
};

export class MissionThreadStore {
  constructor(private readonly database: Database.Database) {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS mission_item_comments (
        id TEXT PRIMARY KEY, submission_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
        item_id TEXT NOT NULL, workspace_id TEXT NOT NULL, author TEXT NOT NULL, actor TEXT NOT NULL,
        text TEXT NOT NULL, created_at INTEGER NOT NULL,
        delivery_state TEXT, delivery_route TEXT, delivery_tab_id TEXT, delivery_reason TEXT,
        inbox_item_id TEXT, next_attempt_at INTEGER, delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS mission_item_comments_item_idx ON mission_item_comments(item_id, created_at);
      CREATE INDEX IF NOT EXISTS mission_item_comments_delivery_idx ON mission_item_comments(delivery_state, next_attempt_at);
      CREATE TABLE IF NOT EXISTS mission_attachments (
        id TEXT PRIMARY KEY, filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, path TEXT NOT NULL,
        uploader TEXT NOT NULL, actor TEXT NOT NULL, workspace_id TEXT, item_id TEXT, answer_id TEXT, comment_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mission_attachments_item_idx ON mission_attachments(item_id);
      CREATE INDEX IF NOT EXISTS mission_attachments_answer_idx ON mission_attachments(answer_id);
      CREATE INDEX IF NOT EXISTS mission_attachments_comment_idx ON mission_attachments(comment_id);
      CREATE TABLE IF NOT EXISTS mission_item_reads (item_id TEXT PRIMARY KEY, read_at INTEGER NOT NULL);
    `);
    // A table made before review r1 gains the re-route columns; an old row's window starts at its creation.
    const columns = (this.database.prepare('PRAGMA table_info(mission_item_comments)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!columns.includes('avoid_tab_id')) this.database.exec('ALTER TABLE mission_item_comments ADD COLUMN avoid_tab_id TEXT');
    if (!columns.includes('retry_since')) this.database.exec('ALTER TABLE mission_item_comments ADD COLUMN retry_since INTEGER');
  }

  // ----- attachments -----

  createAttachment = (input: INewAttachment): IStoredAttachment => {
    const id = input.id ?? randomUUID();
    this.database.prepare(`INSERT INTO mission_attachments
      (id, filename, mime, size, path, uploader, actor, workspace_id, item_id, answer_id, comment_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`)
      .run(id, input.filename, input.mime, input.size, input.path, input.uploader, input.actor, input.workspaceId, input.createdAt);
    return this.attachment(id) as IStoredAttachment;
  };

  attachment = (id: string): IStoredAttachment | null => {
    const row = this.database.prepare('SELECT * FROM mission_attachments WHERE id = ?').get(id) as IAttachmentRow | undefined;
    return row ? attachmentFromRow(row) : null;
  };

  /**
   * Link uploaded files to one answer or one comment, inside the caller's transaction. Each id must exist, be unlinked,
   * and belong to the poster: an owner links owner uploads; an agent links its own workspace's uploads.
   */
  linkAttachments = (
    target: { answerId: string } | { commentId: string },
    itemId: string,
    workspaceId: string,
    uploader: 'owner' | 'agent',
    ids: readonly string[],
  ): void => {
    if (new Set(ids).size !== ids.length) throw new MissionControlError(400, 'invalid-request', 'an attachment is listed twice');
    for (const id of ids) {
      const row = this.database.prepare('SELECT * FROM mission_attachments WHERE id = ?').get(id) as IAttachmentRow | undefined;
      if (!row) throw new MissionControlError(400, 'invalid-request', `attachment ${id} not found`);
      if (row.answer_id !== null || row.comment_id !== null) {
        throw new MissionControlError(400, 'invalid-request', `attachment ${id} is already linked`);
      }
      if (row.uploader !== uploader || (uploader === 'agent' && row.workspace_id !== workspaceId)) {
        throw new MissionControlError(400, 'invalid-request', `attachment ${id} was not uploaded by this poster`);
      }
      this.database.prepare(`UPDATE mission_attachments SET item_id = ?, workspace_id = ?, answer_id = ?, comment_id = ? WHERE id = ?`)
        .run(itemId, workspaceId, 'answerId' in target ? target.answerId : null, 'commentId' in target ? target.commentId : null, id);
    }
  };

  attachmentsOfAnswers = (answerIds: readonly string[]): Map<string, IStoredAttachment[]> => this.groupAttachments('answer_id', answerIds);

  private attachmentsOfComments = (commentIds: readonly string[]): Map<string, IStoredAttachment[]> =>
    this.groupAttachments('comment_id', commentIds);

  private groupAttachments = (column: 'answer_id' | 'comment_id', ids: readonly string[]): Map<string, IStoredAttachment[]> => {
    const grouped = new Map<string, IStoredAttachment[]>();
    if (!ids.length) return grouped;
    const rows = this.database.prepare(`SELECT * FROM mission_attachments WHERE ${column} IN (SELECT value FROM json_each(?))
      ORDER BY created_at, id`).all(JSON.stringify(ids)) as IAttachmentRow[];
    for (const row of rows) {
      const key = row[column] as string;
      grouped.set(key, [...(grouped.get(key) ?? []), attachmentFromRow(row)]);
    }
    return grouped;
  };

  /** Unlinked uploads older than 7 days: their records go, and the caller removes the returned files. */
  pruneOrphanAttachments = (now: number): string[] => this.database.transaction(() => {
    const rows = this.database.prepare(`SELECT id, path FROM mission_attachments
      WHERE answer_id IS NULL AND comment_id IS NULL AND created_at < ?`).all(now - ORPHAN_ATTACHMENT_MS) as Array<{ id: string; path: string }>;
    const remove = this.database.prepare('DELETE FROM mission_attachments WHERE id = ?');
    for (const row of rows) remove.run(row.id);
    return rows.map((row) => row.path);
  })();

  // ----- comments -----

  /**
   * Record one comment, idempotent per submission id: the same content replays, other content is a conflict. The
   * caller checks that the item exists. An owner comment starts `pending` for the delivery worker and marks the item
   * read; an agent comment carries no delivery.
   */
  addComment = (
    item: { id: string; workspaceId: string },
    request: IMissionCommentRequest,
    author: TMissionCommentAuthor,
    actor: string,
    now: number,
  ): { comment: IMissionComment; replayed: boolean } => this.database.transaction(() => {
    const requestHash = hashOf({ itemId: item.id, author, text: request.text, attachmentIds: request.attachmentIds });
    const existing = this.database.prepare('SELECT * FROM mission_item_comments WHERE submission_id = ?').get(request.submissionId) as ICommentRow | undefined;
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new MissionControlError(409, 'conflict', `submission ${request.submissionId} was already used with different content`);
      }
      return { comment: this.commentFromRow(existing, false), replayed: true };
    }
    const id = randomUUID();
    this.database.prepare(`INSERT INTO mission_item_comments
      (id, submission_id, request_hash, item_id, workspace_id, author, actor, text, created_at,
       delivery_state, delivery_route, delivery_tab_id, delivery_reason, inbox_item_id, next_attempt_at, delivered_at,
       avoid_tab_id, retry_since)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, NULL, NULL, ?)`)
      .run(id, request.submissionId, requestHash, item.id, item.workspaceId, author, actor, request.text, now,
        author === 'owner' ? 'pending' : null, author === 'owner' ? now : null, author === 'owner' ? now : null);
    this.linkAttachments({ commentId: id }, item.id, item.workspaceId, author, request.attachmentIds);
    if (author === 'owner') this.markRead(item.id, now);
    return { comment: this.comment(id, false) as IMissionComment, replayed: false };
  })();

  comment = (id: string, withPath: boolean): IMissionComment | null => {
    const row = this.database.prepare('SELECT * FROM mission_item_comments WHERE id = ?').get(id) as ICommentRow | undefined;
    return row ? this.commentFromRow(row, withPath) : null;
  };

  /** The item a comment belongs to, or null: the CLI accepts a comment id where it takes an item id. */
  itemOfComment = (id: string): string | null =>
    (this.database.prepare('SELECT item_id FROM mission_item_comments WHERE id = ?').pluck().get(id) as string | undefined) ?? null;

  comments = (itemId: string, withPath: boolean): IMissionComment[] => {
    const rows = this.database.prepare('SELECT * FROM mission_item_comments WHERE item_id = ? ORDER BY created_at, rowid')
      .all(itemId) as ICommentRow[];
    const attachments = this.attachmentsOfComments(rows.map((row) => row.id));
    return rows.map((row) => this.commentFromRow(row, withPath, attachments.get(row.id) ?? []));
  };

  private commentFromRow = (row: ICommentRow, withPath: boolean, attachments?: IStoredAttachment[]): IMissionComment => ({
    id: row.id,
    itemId: row.item_id,
    workspaceId: row.workspace_id,
    author: row.author,
    actor: row.actor,
    text: row.text,
    attachments: (attachments ?? this.attachmentsOfComments([row.id]).get(row.id) ?? []).map((stored) => attachmentView(stored, withPath)),
    createdAt: row.created_at,
    delivery: deliveryFromRow(row),
  });

  // ----- reads and summaries -----

  markRead = (itemId: string, at: number): number => {
    this.database.prepare(`INSERT INTO mission_item_reads (item_id, read_at) VALUES (?, ?)
      ON CONFLICT (item_id) DO UPDATE SET read_at = MAX(read_at, excluded.read_at)`).run(itemId, at);
    return this.readAt(itemId) as number;
  };

  readAt = (itemId: string): number | null =>
    (this.database.prepare('SELECT read_at FROM mission_item_reads WHERE item_id = ?').pluck().get(itemId) as number | undefined) ?? null;

  /** The thread counts of the given items; an item with no thread reads as zeros. */
  summaries = (itemIds: readonly string[]): Map<string, IMissionThreadSummary> => {
    const result = new Map<string, IMissionThreadSummary>(itemIds.map((id) => [id, { ...EMPTY_SUMMARY }]));
    if (!itemIds.length) return result;
    const ids = JSON.stringify(itemIds);
    const commentRows = this.database.prepare(`SELECT c.item_id AS itemId, COUNT(*) AS comments, MAX(c.created_at) AS lastCommentAt,
        SUM(CASE WHEN c.author = 'agent' AND c.created_at > ${EFFECTIVE_READ_SQL} THEN 1 ELSE 0 END) AS unreadReplies
      FROM mission_item_comments c
      JOIN attention_items i ON i.id = c.item_id
      LEFT JOIN mission_item_reads r ON r.item_id = c.item_id
      WHERE c.item_id IN (SELECT value FROM json_each(?)) GROUP BY c.item_id`).all(ids) as Array<{
      itemId: string; comments: number; lastCommentAt: number; unreadReplies: number;
    }>;
    for (const row of commentRows) {
      result.set(row.itemId, { ...(result.get(row.itemId) ?? EMPTY_SUMMARY), comments: row.comments, lastCommentAt: row.lastCommentAt, unreadReplies: row.unreadReplies });
    }
    const attachmentRows = this.database.prepare(`SELECT item_id AS itemId, COUNT(*) AS attachments FROM mission_attachments
      WHERE item_id IN (SELECT value FROM json_each(?)) GROUP BY item_id`).all(ids) as Array<{ itemId: string; attachments: number }>;
    for (const row of attachmentRows) {
      result.set(row.itemId, { ...(result.get(row.itemId) ?? EMPTY_SUMMARY), attachments: row.attachments });
    }
    return result;
  };

  /** Items, in the whole store, with an agent reply the owner did not read. */
  unreadReplyItemCount = (): number => Number(this.database.prepare(`SELECT COUNT(DISTINCT c.item_id)
    FROM mission_item_comments c
    JOIN attention_items i ON i.id = c.item_id
    LEFT JOIN mission_item_reads r ON r.item_id = c.item_id
    WHERE c.author = 'agent' AND c.created_at > ${EFFECTIVE_READ_SQL}`).pluck().get());

  /**
   * Every item in the store (open or closed, even past `closedLimit`) with an unread agent reply, newest reply first,
   * carrying the latest unread agent comment so the owner can read and reply directly in Needs you.
   */
  unreadReplyThreads = (): IMissionUnreadReplyThread[] => {
    const rows = this.database.prepare(`SELECT
        i.id AS itemId,
        i.workspace_id AS workspaceId,
        i.state AS state,
        i.answer_id AS answerId,
        i.question_json AS questionJson,
        a.request_json AS answerJson,
        m.closed_as AS closedMark,
        (SELECT COUNT(*) FROM mission_item_comments allc WHERE allc.item_id = i.id) AS totalComments,
        COUNT(c.id) AS unreadCount,
        MAX(c.created_at) AS lastReplyAt
      FROM attention_items i
      JOIN mission_item_comments c ON c.item_id = i.id
      LEFT JOIN mission_item_reads r ON r.item_id = i.id
      LEFT JOIN answers a ON a.id = i.answer_id
      LEFT JOIN mission_answer_marks m ON m.answer_id = i.answer_id AND m.kind = 'closed'
      WHERE c.author = 'agent' AND c.created_at > ${EFFECTIVE_READ_SQL}
      GROUP BY i.id
      ORDER BY lastReplyAt DESC, i.id DESC`).all() as Array<{
      itemId: string;
      workspaceId: string;
      state: TMissionItemState;
      answerId: string | null;
      questionJson: string;
      answerJson: string | null;
      closedMark: TMissionClosedAs | null;
      totalComments: number;
      unreadCount: number;
      lastReplyAt: number;
    }>;
    if (!rows.length) return [];
    const latestAgentComment = this.database.prepare(`SELECT id, actor, text, created_at FROM mission_item_comments
      WHERE item_id = ? AND author = 'agent' ORDER BY created_at DESC, rowid DESC LIMIT 1`);
    return rows.flatMap((row) => {
      const latest = latestAgentComment.get(row.itemId) as { id: string; actor: string; text: string; created_at: number } | undefined;
      if (!latest) return [];
      return [{
        itemId: row.itemId,
        workspaceId: row.workspaceId,
        title: questionTitle(row.questionJson),
        state: row.state,
        closedAs: itemClosedAs(row.state, row.answerId, row.closedMark),
        unreadCount: row.unreadCount,
        totalComments: row.totalComments,
        lastReplyId: latest.id,
        lastReplyActor: latest.actor,
        lastReplyText: latest.text,
        lastReplyAt: latest.created_at,
        answerSummary: row.answerJson === null ? null : answerSummary(row.questionJson, row.answerJson),
      }];
    });
  };

  closedItemCount = (): number => Number(this.database.prepare(`SELECT COUNT(*) FROM attention_items
    WHERE state IN ('answered','resolved','cancelled')`).pluck().get());

  // ----- history -----

  history = (query: IMissionHistoryQuery, workspaceName: (workspaceId: string) => string | null): IMissionHistoryResponse => {
    const read = this.database.transaction((): IMissionHistoryResponse => {
      const where: string[] = ['i.state IN (SELECT value FROM json_each(?))'];
      const args: unknown[] = [JSON.stringify(HISTORY_STATES[query.state])];
      if (query.workspaceId) {
        where.push('i.workspace_id = ?');
        args.push(query.workspaceId);
      }
      if (query.q) {
        const pattern = likePattern(query.q);
        where.push(`(i.id LIKE ? ESCAPE '\\'
          OR json_extract(i.question_json, '$.title') LIKE ? ESCAPE '\\'
          OR json_extract(i.question_json, '$.context') LIKE ? ESCAPE '\\'
          OR json_extract(i.question_json, '$.decision') LIKE ? ESCAPE '\\'
          OR json_extract(i.question_json, '$.whyNow') LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM json_each(i.question_json, '$.options') o
            WHERE json_extract(o.value, '$.label') LIKE ? ESCAPE '\\'
              OR json_extract(o.value, '$.description') LIKE ? ESCAPE '\\'
              OR json_extract(o.value, '$.consequence') LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM answers a WHERE a.item_id = i.id AND json_extract(a.request_json, '$.text') LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM mission_item_comments c WHERE c.item_id = i.id AND c.text LIKE ? ESCAPE '\\'))`);
        args.push(...Array.from({ length: 10 }, () => pattern));
      }
      const total = Number(this.database.prepare(`SELECT COUNT(*) FROM attention_items i WHERE ${where.join(' AND ')}`).pluck().get(...args));
      const pageWhere = [...where];
      const pageArgs = [...args];
      if (query.before) {
        const cursor = decodeHistoryCursor(query.before);
        pageWhere.push('(i.updated_at < ? OR (i.updated_at = ? AND i.id < ?))');
        pageArgs.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
      }
      const rows = this.database.prepare(`SELECT i.id, i.workspace_id, i.state, i.answer_id, i.question_json, i.created_at, i.updated_at,
          a.created_at AS answered_at, a.request_json AS answer_json, m.closed_as AS closed_mark
        FROM attention_items i LEFT JOIN answers a ON a.id = i.answer_id
          LEFT JOIN mission_answer_marks m ON m.answer_id = i.answer_id AND m.kind = 'closed'
        WHERE ${pageWhere.join(' AND ')} ORDER BY i.updated_at DESC, i.id DESC LIMIT ?`)
        .all(...pageArgs, query.limit + 1) as Array<{
        id: string; workspace_id: string; state: TMissionItemState; answer_id: string | null; question_json: string; created_at: number;
        updated_at: number; answered_at: number | null; answer_json: string | null; closed_mark: TMissionClosedAs | null;
      }>;
      const page = rows.slice(0, query.limit);
      const summaries = this.summaries(page.map((row) => row.id));
      const result: IMissionHistoryRow[] = page.map((row) => {
        const summary = summaries.get(row.id) ?? EMPTY_SUMMARY;
        return {
          id: row.id,
          title: questionTitle(row.question_json),
          state: row.state,
          workspaceId: row.workspace_id,
          workspaceName: workspaceName(row.workspace_id),
          askedAt: row.created_at,
          answeredAt: row.answered_at,
          closedAs: itemClosedAs(row.state, row.answer_id, row.closed_mark),
          updatedAt: row.updated_at,
          answerSummary: row.answer_json === null ? null : answerSummary(row.question_json, row.answer_json),
          replyCount: summary.comments,
          attachmentCount: summary.attachments,
          unreadReplies: summary.unreadReplies,
        };
      });
      const last = page.at(-1);
      return {
        schemaVersion: 1,
        rows: result,
        nextCursor: rows.length > query.limit && last ? encodeHistoryCursor(last.updated_at, last.id) : null,
        total,
      };
    });
    return read();
  };

  // ----- comment delivery -----

  /**
   * Owner comments due for a handoff: `pending`, or held with a next attempt that is due, inside the 24 h retry window.
   * A hold with no next attempt (an uncertain paste, a lost notice, an ended window) waits for the owner's "Send again".
   */
  commentsToDeliver = (now: number, limit: number): ICommentToDeliver[] => {
    const rows = this.database.prepare(`SELECT * FROM mission_item_comments
      WHERE author = 'owner' AND (delivery_state = 'pending'
        OR (delivery_state = 'held' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ? AND COALESCE(retry_since, created_at) > ?))
      ORDER BY created_at, rowid LIMIT ?`).all(now, now - COMMENT_RETRY_WINDOW_MS, limit) as ICommentRow[];
    return rows.map((row) => ({ comment: this.commentFromRow(row, false), askerTabId: this.askerTabOf(row.item_id), avoidTabId: row.avoid_tab_id }));
  };

  /** Holds whose 24 h window ended stop promising a retry: their reason becomes `retry-window-ended`. Returns the count. */
  endExpiredRetries = (now: number): number => this.database.prepare(`UPDATE mission_item_comments
      SET delivery_reason = ?, next_attempt_at = NULL
      WHERE author = 'owner' AND delivery_state = 'held' AND next_attempt_at IS NOT NULL AND COALESCE(retry_since, created_at) <= ?`)
    .run(RETRY_WINDOW_ENDED, now - COMMENT_RETRY_WINDOW_MS).changes;

  /** Owner comments that wait on an inbox notice. */
  queuedComments = (): IQueuedComment[] =>
    (this.database.prepare(`SELECT id, inbox_item_id, delivery_tab_id, workspace_id, COALESCE(retry_since, created_at) AS retry_since
      FROM mission_item_comments WHERE delivery_state = 'queued' AND inbox_item_id IS NOT NULL`).all() as Array<{
      id: string; inbox_item_id: string; delivery_tab_id: string | null; workspace_id: string; retry_since: number;
    }>).map((row) => ({ id: row.id, inboxItemId: row.inbox_item_id, tabId: row.delivery_tab_id, workspaceId: row.workspace_id, retrySince: row.retry_since }));

  /**
   * The owner's "Send again" on a held comment (review r1, finding 1): back to `pending` with a new 24 h window and no
   * avoided tab, so the next pass routes it as new. Idempotent: a comment that is not held is left as it is.
   * Null for an unknown comment, or one with no delivery (an agent reply).
   */
  resendComment = (id: string, now: number): { comment: IMissionComment; changed: boolean } | null => this.database.transaction(() => {
    const row = this.database.prepare('SELECT * FROM mission_item_comments WHERE id = ?').get(id) as ICommentRow | undefined;
    if (!row || row.delivery_state === null) return null;
    if (row.delivery_state !== 'held') return { comment: this.commentFromRow(row, false), changed: false };
    this.database.prepare(`UPDATE mission_item_comments SET delivery_state = 'pending', delivery_route = NULL, delivery_tab_id = NULL,
        delivery_reason = ?, inbox_item_id = NULL, next_attempt_at = NULL, avoid_tab_id = NULL, retry_since = ?
      WHERE id = ? AND delivery_state = 'held'`).run(RESENT_BY_OWNER, now, id);
    return { comment: this.comment(id, false) as IMissionComment, changed: true };
  })();

  /** Write a delivery outcome; `expectState` makes it a compare-and-set. False when the row moved first. */
  setCommentDelivery = (id: string, patch: ICommentDeliveryPatch, expectState?: TMissionCommentDeliveryState): boolean => {
    const current = this.database.prepare('SELECT * FROM mission_item_comments WHERE id = ?').get(id) as ICommentRow | undefined;
    if (!current || current.delivery_state === null) return false;
    if (expectState !== undefined && current.delivery_state !== expectState) return false;
    const value = <K extends keyof ICommentDeliveryPatch>(key: K, fallback: ICommentDeliveryPatch[K]) =>
      Object.hasOwn(patch, key) ? patch[key] : fallback;
    return this.database.prepare(`UPDATE mission_item_comments SET delivery_state = ?, delivery_route = ?, delivery_tab_id = ?,
        delivery_reason = ?, inbox_item_id = ?, next_attempt_at = ?, delivered_at = ?, avoid_tab_id = ?
      WHERE id = ? AND delivery_state = ?`)
      .run(patch.state, value('route', current.delivery_route), value('tabId', current.delivery_tab_id),
        value('reason', current.delivery_reason), value('inboxItemId', current.inbox_item_id),
        value('nextAttemptAt', current.next_attempt_at), value('deliveredAt', current.delivered_at),
        value('avoidTabId', current.avoid_tab_id), id, current.delivery_state).changes === 1;
  };

  /** The tab that asked the item: its recorded opener, else its run's bound tab; null when neither is recorded. */
  askerTabOf = (itemId: string): string | null => {
    const opener = this.database.prepare('SELECT tab_id FROM mission_item_openers WHERE item_id = ?').pluck().get(itemId) as string | undefined;
    if (opener) return opener;
    const binding = this.database.prepare(`SELECT r.binding_json FROM attention_items i JOIN runs r ON r.id = i.run_id WHERE i.id = ?`)
      .pluck().get(itemId) as string | null | undefined;
    if (!binding) return null;
    try {
      const tabId = (JSON.parse(binding) as { tabId?: unknown }).tabId;
      return typeof tabId === 'string' ? tabId : null;
    } catch {
      return null;
    }
  };
}
