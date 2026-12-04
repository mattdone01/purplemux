import path from 'path';
import { agentHome } from '@/lib/homes';
import { agentDirEntries, transcriptSource } from '@/lib/path-validation';
import { transcriptLines, type ITranscriptSource } from '@/lib/transcript-source';
import { toClaudeProjectName } from '@/lib/providers/claude/session-detection';
import { claudeHomeForSession } from '@/lib/workspace-home';
import { getSessionCwd } from '@/lib/tmux';
import { createLogger } from '@/lib/logger';
import { createMetaCache } from '@/lib/session-meta-cache';
import type { ISessionMeta } from '@/types/timeline';

const log = createLogger('session-list');

const GLOBAL_PROJECTS_DIR = path.join(agentHome(), '.claude', 'projects');
const MAX_CONCURRENCY = 10;
const MAX_FIRST_MESSAGE_LENGTH = 200;

const metaCache = createMetaCache();

// A workspace-shaped tmux session runs claude with the workspace's own
// CLAUDE_CONFIG_DIR (src/lib/tmux.ts), so its transcripts live in that
// claude-home — resolving against ~/.claude there would list sessions the
// scoped claude cannot see, let alone resume. Sessions without a workspace
// resolve to the global store, as before.
export const cwdToProjectPath = (cwd: string, tmuxSession?: string): string => {
  const home = tmuxSession ? claudeHomeForSession(tmuxSession) : null;
  const projectsDir = home ? path.join(home, 'projects') : GLOBAL_PROJECTS_DIR;
  return path.join(projectsDir, toClaudeProjectName(cwd));
};

const runWithConcurrency = async <T>(
  tasks: (() => Promise<T>)[],
  limit: number,
): Promise<PromiseSettledResult<T>[]> => {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length);
  let nextIndex = 0;

  const runNext = async (): Promise<void> => {
    while (nextIndex < tasks.length) {
      const idx = nextIndex++;
      try {
        const value = await tasks[idx]();
        results[idx] = { status: 'fulfilled', value };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  };

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => runNext());
  await Promise.all(workers);
  return results;
};

const truncateMessage = (text: string): string =>
  text.length <= MAX_FIRST_MESSAGE_LENGTH
    ? text
    : text.slice(0, MAX_FIRST_MESSAGE_LENGTH) + '…';

interface IJsonlScanResult {
  startedAt: string | null;
  firstMessage: string;
  turnCount: number;
}

/** The time a transcript line names, as ISO text, or null. */
const lineTimestamp = (line: string): string | null => {
  if (!line.includes('"timestamp"')) return null;
  try {
    const entry = JSON.parse(line);
    return entry.timestamp ? new Date(entry.timestamp).toISOString() : null;
  } catch {
    return null;
  }
};

/**
 * One pass over the transcript, read in bounded tails through the agent side (S5b2-2c). `startedAt` is the first
 * timestamp a line names. The pin's birth time is not used: it is 0 where the file system keeps none, and a copied
 * transcript gets a new one, so the first stamped record stands for the file's start.
 */
const scanJsonl = async (source: ITranscriptSource): Promise<IJsonlScanResult> => {
  let startedAt: string | null = null;
  let firstMessage = '';
  let turnCount = 0;

  for await (const line of transcriptLines(source)) {
    if (startedAt === null) startedAt = lineTimestamp(line);

    const isHumanOrUser =
      line.includes('"type":"human"') ||
      line.includes('"type": "human"') ||
      line.includes('"type":"user"') ||
      line.includes('"type": "user"');
    if (isHumanOrUser && !line.includes('"isMeta":true') && !line.includes('"isMeta": true')) {
      turnCount++;

      if (!firstMessage) {
        try {
          const entry = JSON.parse(line);
          if ((entry.type === 'human' || entry.type === 'user') && !entry.isMeta) {
            const msg = entry.message;
            if (msg) {
              if (typeof msg === 'string') {
                firstMessage = truncateMessage(msg);
              } else if (Array.isArray(msg.content)) {
                const textBlock = msg.content.find(
                  (b: { type: string; text?: string }) => b.type === 'text' && b.text,
                );
                if (textBlock) firstMessage = truncateMessage(textBlock.text);
              } else if (typeof msg.content === 'string') {
                firstMessage = truncateMessage(msg.content);
              }
            }
          }
        } catch {}
      }
    }
  }

  return { startedAt, firstMessage, turnCount };
};

/**
 * A transcript's meta, or null when the agent side cannot read it or it is absent (logged). The stat is a tail of no
 * bytes, so the stat and the scan see the same file (S5b2-2c). With no stamped record, the session starts at its last
 * activity, not at the pin's birth time (scanJsonl says why).
 */
export const parseSessionMeta = async (jsonlPath: string): Promise<ISessionMeta | null> => {
  const source = transcriptSource(jsonlPath);
  try {
    const stat = await source.tail(0, 0);
    const sessionId = path.basename(jsonlPath, '.jsonl');

    const cached = metaCache.get('claude', sessionId);
    if (cached && !metaCache.isStale('claude', sessionId, stat.mtimeMs)) {
      return cached;
    }

    const { startedAt: startedAtFromFile, firstMessage, turnCount } = await scanJsonl(source);

    const lastActivityAt = new Date(stat.mtimeMs).toISOString();
    const startedAt = startedAtFromFile || lastActivityAt;

    const meta: ISessionMeta = {
      sessionId,
      startedAt,
      lastActivityAt,
      firstMessage,
      turnCount,
    };

    metaCache.set('claude', sessionId, meta, stat.mtimeMs);
    return meta;
  } catch (err) {
    log.warn({ err }, `failed to parse session meta: ${jsonlPath}`);
    return null;
  }
};

export const listSessions = async (tmuxSession: string, cwdHint?: string): Promise<ISessionMeta[]> => {
  const cwd = cwdHint || await getSessionCwd(tmuxSession);
  if (!cwd) throw new Error('cwd-lookup-failed');

  const projectDir = cwdToProjectPath(cwd, tmuxSession);

  // An absent project folder has no sessions; any other listing failure rejects (the caller's error state).
  const files = (await agentDirEntries(projectDir)).map((entry) => entry.name).filter((f) => f.endsWith('.jsonl'));

  const tasks = files.map((file) => () => parseSessionMeta(path.join(projectDir, file)));
  const results = await runWithConcurrency(tasks, MAX_CONCURRENCY);

  const sessions: ISessionMeta[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) {
      sessions.push(result.value);
    }
  }

  sessions.sort(
    (a, b) => new Date(b.lastActivityAt).getTime() - new Date(a.lastActivityAt).getTime(),
  );

  return sessions;
};
