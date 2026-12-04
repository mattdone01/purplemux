# ADR-0051: Mission Control answers: a slim snapshot, history, a reply thread on any item, attachments

## Status
Accepted (2026-12-01, ticket MC-3 of the Mission Control rework, brief `_output/mc-rework/briefs/MC-3.md`). The phone
ticket MOB-3 builds against this contract. Amends ADR-0012 (one new `mission` notice event) and ADR-0037 amendment D2
(a closed item now carries a thread; its state machine does not change).

## Context
The owner, 1 Dec 2026: the questions and answers are the section the owner uses most. Three problems:

1. `GET /api/mission-control` returns every item, answer and delivery ever stored. The page and the phone poll it every
   5 s, and the list grows without limit.
2. A closed item is final. After the owner answers "send this message to X", the owner cannot add X's reply to the same
   item, so the agent loses the context. The only continuation is a new item with `followsUp` (ADR-0037 D2), which only
   an agent can open.
3. An answer is text only. The owner cannot attach a screenshot or a file.

## Decision

### 1. The slim snapshot (`GET /api/mission-control`, human route only)
- The response keeps its shape (`IMissionSnapshot`): every field that a shipped phone parses stays, with the same type.
- `items` holds every item in state `open` or `candidate`, every `answered` item whose delivery is not yet
  `acknowledged` (it is still in motion, and `awaitingAcknowledgement` counts it), and the 20 most recent other closed
  items (`answered`, `resolved`, `cancelled`), newest `updatedAt` first.
  Amended by mc-receipts R8 (review r1, F4, 4 Dec): every `answered` item that is not done is returned, whatever its
  delivery state, pinned included, unless its receipt is `orphaned` (its workspace is deleted). Only `resolved`,
  `cancelled` and orphaned `answered` items compete for the 20. On the live store of 4 Dec the old rule returned 0 of
  the 16 received, not done answers in live workspaces. The orphaned answers are counted per workspace in
  `orphanedByWorkspace`, which the fold line reads.
- `answers` and `deliveries` hold only the rows of the returned items.
- New additive fields:
  - `historyTotal: number`: the count of closed items in the store (all of them, not only the 20 returned).
  - `unreadReplyItems: number`: the count of items, returned or not, with an agent reply that the owner did not read.
  - `answeredTotal: number`: the count of items in state `answered`, returned or not (review r1, finding 2).
  - `acknowledgedUnresolvedTotal: number`: the count of `answered` items whose delivery is `acknowledged`, returned or
    not: the phone's "Acknowledged, awaiting resolution" list (review r1, finding 2).
- Lists the cut shortens, and the total that goes with each (lead ruling on review r1 finding 2: the owner rarely looks
  back and wants less loaded, so the cut stays):
  - closed items of any state → `historyTotal`;
  - `answered` items, the web "Mission records" view's "Answer delivery" list → `answeredTotal`;
  - "Acknowledged, awaiting resolution" (answered, delivery acknowledged, not resolved) → `acknowledgedUnresolvedTotal`.
    This list is cut too: on the live store of 1 Dec it held 699 items, and the slim snapshot returns 12 of them.
  A client shows a cut list as "N of M" with a way to History, never N as the whole. An older server sends no total;
  the client then shows N alone. The in-motion answered items (delivery not acknowledged) are never cut.
- Each returned item gains an additive `thread: IMissionThreadSummary` (below).
- Workspace counts (`openItems`, `awaitingAcknowledgement`) are computed over the whole store, as before.
- The CLI route `GET /api/cli/mission-control` is NOT slimmed: `purplemux mission answers --all` keeps its history.

```ts
interface IMissionThreadSummary {
  comments: number;          // all comments, owner and agent
  attachments: number;       // attachments on the answer and on every comment
  unreadReplies: number;     // agent comments created after the owner's last read of the item
  lastCommentAt: number | null;
}
```

### 2. History (`GET /api/mission-control/history`)
Query: `q` (search text, at most 200 chars), `state` (`closed` default, `all`, `open`, `answered`, `resolved`,
`cancelled`), `workspaceId` (optional), `before` (opaque cursor from the previous page), `limit` (1..50, default 20).

- Order: `updatedAt` descending, then `id` descending. The cursor encodes the last row's `(updatedAt, id)`.
- Search: a case-insensitive substring match (SQLite `LIKE` with `\` escape) over the item id, the question's
  title, context, decision and whyNow, each option's label, description and consequence (so the label of a chosen
  option matches), the text of every answer to the item, and the text of every comment. Other `question_json` fields
  are not searched.
  Decision: `LIKE`, not FTS5. The store holds thousands of items, not millions; `LIKE` needs no index kept in step by
  triggers and finds a substring inside a word (an id, a PR number), which FTS5 tokens do not.
- Candidate items are not in history unless `state=all`.

```ts
interface IMissionHistoryResponse {
  schemaVersion: 1;
  rows: IMissionHistoryRow[];
  nextCursor: string | null;   // null on the last page
  total: number;               // rows that match q/state/workspaceId, all pages
}
interface IMissionHistoryRow {
  id: string;
  title: string;
  state: 'candidate' | 'open' | 'answered' | 'resolved' | 'cancelled';
  workspaceId: string;
  workspaceName: string | null;  // null: the workspace is gone from the layout
  askedAt: number;               // item createdAt
  answeredAt: number | null;     // the answer's createdAt; null when never answered
  updatedAt: number;
  answerSummary: string | null;  // option labels, then the answer text, at most 200 chars; null when never answered
  replyCount: number;            // comments on the item
  attachmentCount: number;
  unreadReplies: number;
}
```

### 3. Item detail (`GET /api/mission-control/items/<id>`)
```ts
interface IMissionItemDetail {
  schemaVersion: 1;
  item: IMissionAttentionItem;            // with `thread`
  answers: IMissionAnswer[];              // oldest first; each with `attachments`
  deliveries: IMissionDelivery[];
  comments: IMissionComment[];            // oldest first
  workspaceName: string | null;
  readAt: number | null;                  // the owner's last read of this item
}
```
404 `not-found` for an unknown item. A GET never changes state. The owner marks the thread read with
`POST /api/mission-control/items/<id>/read` (body `{ at?: number }`, default now; same-origin) → `{ readAt }`.

### 4. The reply thread
A thread sits beside an item in any state, open or closed. A comment never changes the item's state, revision or
answer, and an item's state machine is unchanged. New table `mission_item_comments`.

```ts
interface IMissionComment {
  id: string;                     // server-made UUID
  itemId: string;
  workspaceId: string;
  author: 'owner' | 'agent';
  actor: string;                  // the human session subject, or "<workspaceId>/<tabId>" for an agent
  text: string;                   // 1..8000 chars; may be empty only when attachmentIds is not empty
  attachments: IMissionAttachment[];
  createdAt: number;
  delivery: IMissionCommentDelivery | null;   // null on an agent comment
}
interface IMissionCommentDelivery {
  state: 'pending' | 'queued' | 'delivered' | 'held';
  route: 'asker' | 'orchestrator' | null;     // which tab it went to; null while none was found
  tabId: string | null;
  reason: string | null;                      // a held comment's reason, e.g. "no-live-target"
  deliveredAt: number | null;
}
```

**Owner comment:** `POST /api/mission-control/items/<id>/comments`, same-origin, body (64 kb cap):
`{ submissionId: string, text: string, attachmentIds?: string[] }` → 201 `{ comment, replayed: false }`; the same
`submissionId` with the same content → 200 `{ comment, replayed: true }`; the same `submissionId` with other content
→ 409 `conflict`. Unknown item → 404. An unknown attachment id, or one already linked elsewhere → 400 `invalid-request`.

**Delivery of an owner comment** (the runtime worker, on its 1 s tick):
1. Target: the item's asking tab (the opener tab, ADR-0023; else the run binding's tab) when that tab is a live agent;
   else the workspace's configured orchestrator when it is a live agent; else the comment is `held` with reason
   `no-live-target`, and the worker tries again every 60 s for 24 h.
2. The worker queues one inbox notice of kind `mission`, event `comment`. Its line carries only server-made fields:
   `[purplemux mission <commentId>] the owner replied on a Mission Control item at <time> — read the item and its whole
   thread: purplemux mission thread <commentId> -w <ws>`.
   The item id is not typed: producer-chosen item ids are text, not ids (ADR-0012), so the server resolves a comment id.
3. The inbox's paste-time preflight types the line only while the comment still waits on that notice and the tab is
   live. The worker maps the inbox outcome onto the comment: `delivered`, or `held` with the inbox's reason.

**4.3 A failed notice (amended by review r1, finding 1).** A notice can fail after the worker queued it. The asking tab
closes, the notice goes stale, the tab refuses it 30 times, or the tab turns out not to be an agent. The worker then
acts on the inbox outcome:
- Back to routing (`pending`, reason `rerouted:<inbox reason>`), inside the comment's 24 h window: a notice the inbox
  dropped, for any reason; a hold for the refusal budget (`… (N refusals)`) or for 24 h undelivered; a hold
  `target-not-agent`. The next pass routes it again and tries the tab that failed last. That tab is chosen
  only when no other target is live (a busy asker with no orchestrator). A held notice is withdrawn from the inbox, and
  its preflight refuses it in any case, because the comment no longer waits on it.
- Final, `held` with the inbox's reason: a paste that may have run (`stranded-in-composer`, `transport-uncertain:`), a
  notice the inbox lost (`inbox-item-missing`), and any failure after the window. A second notice could type twice.
- A failed enqueue is held `inbox-enqueue-failed:<error>` and tried again every 60 s inside the window.
- When the window ends, a hold that still has a next attempt stops: its reason becomes `retry-window-ended`.
  The page says that nothing tries the comment again.
- **Send again:** `POST /api/mission-control/items/<id>/comments/<commentId>/resend` (human, same origin) → 200
  `{ comment, changed }`. A `held` comment goes back to `pending` with a new 24 h window, no avoided tab, and reason
  `resent-by-owner`, and a delivery pass starts. Idempotent: a comment that is not held is answered unchanged with
  `changed: false`. A comment of another item → 404. An agent reply has no delivery → 409 `conflict`. The page shows
  "Send again" on every held owner comment.

**Agent reply:** `POST /api/cli/mission-control/items/<id>/comments?workspaceId=<ws>` (CLI token; the item must be in a
workspace the token reaches), body `{ submissionId, text, attachmentIds? }`, same idempotency. The author is `agent`;
the actor is the token's `<ws>/<tab>`. An agent reply is not delivered to a tab; it marks the item unread for the owner.

**Device alert for an agent reply (MOB-3 review).** Each new agent reply sends one device alert of kind
`mission-reply`, through the same alert and push path as `attention-opened` (WebSocket `notification:alert`, and FCM):
- `itemId`: the item's id. This is the same optional `IAlert` field that `attention-opened` uses, and FCM carries it as
  `data.itemId`.
- `title`: the item's title, cut at a word to 100 characters; `Mission Control: new reply` when the title is empty.
- `body`: the reply's first non-empty line, cut at a word to 100 characters. An attachment-only reply gives `The agent
  replied with an attachment.`
- `tabId`: the replying tab when the CLI token names one, else the workspace's orchestrator.
- An owner comment sends no alert. A replayed agent comment (the same `submissionId`) sends no second alert.
- The web shows the alert as a toast. Its "Open the reply" action opens the item's page.
- FCM sends it at Android priority `high`, as `needs-input` and `attention-opened`: the owner waits on the reply, and an
  idle phone does not hold it back (review r2).

**Agent read:** `GET /api/cli/mission-control/items/<itemOrCommentId>/thread?workspaceId=<ws>` → `IMissionItemDetail`
where each attachment also carries `path` (absolute host path). A comment id resolves to its item.

### 5. Attachments
- Upload: `POST /api/mission-control/attachments` (human, same-origin) and
  `POST /api/cli/mission-control/attachments?workspaceId=<ws>` (CLI token). Raw body, as `upload-file.ts`:
  header `x-pmux-filename` (URI-encoded name), `content-type`. → 201 `IMissionAttachment`.
- Allowed by extension, and checked against the file's first bytes: `pdf, txt, md, csv, png, jpg, jpeg, webp, heic,
  zip`. The stored `mime` comes from the extension, never from the client. Text types refuse a NUL byte.
- Limits: 25 MB (26 214 400 bytes). Refusals, each `{ error, code: 'invalid-request', reason }`:
  413 `too-large`; 400 `empty`, `type-not-allowed`, `content-mismatch`, `name-missing`.
- Store: `~/.purplemux/mission-attachments/<yyyy-mm>/<id>-<safe name>`, no TTL. An attachment that no answer or
  comment links is pruned 7 days after its upload.
- Serve: `GET /api/mission-control/attachments/<id>` (human) and `GET /api/cli/mission-control/attachments/<id>`
  (CLI token, the attachment's workspace). `Content-Type` is the stored mime, `X-Content-Type-Options: nosniff`,
  `Content-Disposition: inline` for png/jpg/webp, `attachment` for every other type.
- Link: an answer body (`POST /api/mission-control/items/<id>/answers`) gains optional `attachmentIds: string[]`
  (at most 10); a comment body takes the same. An attachment links to one answer or one comment, once.

```ts
interface IMissionAttachment {
  id: string;        // server-made UUID
  filename: string;
  size: number;      // bytes
  mime: string;
  createdAt: number;
  url: string;       // "/api/mission-control/attachments/<id>"
  path?: string;     // CLI reads only: the absolute path on the server host
}
```
`IMissionAnswer` gains additive `attachments: IMissionAttachment[]` (empty when none).

### 6. CLI
- `purplemux mission thread <itemId|commentId> -w WS [--json]`: prints the question, the answer (with attachment
  paths), and the whole thread oldest first, each attachment with its path.
- `purplemux mission comment <itemId> -w WS --text-file F [--attach PATH]...`: uploads each file, then posts the reply.
- `purplemux mission attachment <id> -w WS -o FILE`: downloads an attachment (a remote tab cannot read the host path).
- `purplemux mission answers` shows each answer's attachments with their paths.

### 7. Web
`?view=answers`: open questions, then "Recent" (the closed items of the slim snapshot), then a link to
`?view=history`. `?view=history`: search, state filter, 20 per page, "Older". `?item=<id>`: the item page with question,
answer, thread and a composer (attach button, drag and drop, paste of an image). An unread agent reply shows a badge
on its item and on the Answers nav entry. The composer's submission id follows its content (review r2): after a failed send the
draft reuses the failed send's id only while it holds the same text and files, so a resend replays and never doubles,
and other content takes a new id. The item page marks read with `{ at }`, the newest agent reply it shows.

## Consequences
- The poll payload is bounded by the open items plus 20 closed items.
- An older phone that reads the slim snapshot sees only the 20 recent closed items; it parses the response unchanged.
  Its "Acknowledged, awaiting resolution" count shows the returned rows only until it reads
  `acknowledgedUnresolvedTotal` (MOB-3).
- A comment is a pointer the agent pulls; no comment text is typed into a tab.
- Attachments are durable until removed by hand; orphans are pruned after 7 days.

## Amendment (mc-receipts R1, 4 Dec 2026): the totals stay additive

`acknowledgedUnresolvedTotal` keeps the meaning of §1: every `answered` item whose delivery is `acknowledged`, pinned
answers included. The installed phone reads it as the whole of "Acknowledged, awaiting resolution". mc-receipts adds,
on every snapshot, `notReceivedTotal`, `overdueTotal`, `pinnedTotal` and `receivedNotDoneTotal`: the last is the
current answers received (read or acknowledged) with no live pin, the "Received, not done" section of the web (R3)
and phone (R4) faces, which show Pinned apart. No field changes its meaning; a face that reads the new fields shows
"N of receivedNotDoneTotal" and "N of pinnedTotal".
