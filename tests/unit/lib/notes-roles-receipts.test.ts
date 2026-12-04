import { beforeEach, describe, expect, it } from 'vitest';
import type { ICaller } from '@/lib/caller';
import type { IEnqueueRequest } from '@/lib/inbox-store';
import { renderInboxLine } from '@/lib/inbox-templates';
import { NoteError, NOTE_REMIND_MS, NOTE_SENDER_NOTICE_MS, NOTE_UNDELIVERED_NOTICE_MS } from '@/lib/notes-store';
import { NotesService, type INotesDeps } from '@/lib/notes-service';
import type { IRoleHolderDeps, TRoleNameMode } from '@/lib/role-holders';
import type { INotePointPort } from '@/lib/note-pointer';
import type { TAllowVerdict } from '@/lib/tab-allowlist';
import type { IInboxItem } from '@/types/inbox';
import type { INotesState } from '@/types/note';

// mc-receipts R2a: notes to a role (design §2) and the received stamp (design §1, addition 2), through fakes. The live
// fleet of 3 Dec is the fixture (M11): the workspace named "Scrum Master" (ws-lfWyYT) is the owner's chat, tab-BVyJY2;
// the selected Scrum Master is ws-SpQPPj "Flow", tab-dBMEnw; the sender is the PurpleMux Fixes lead, tab-nQ-J-V.

const T0 = Date.parse('2026-12-03T22:27:00.000Z');
const MIN = 60_000;

const caller = (workspaceId: string, tabId: string | null, verified = true): ICaller =>
  ({ scope: { type: 'workspace', workspaceId }, workspaceId, tabId, tabName: tabId, verified, identity: 'launch', admin: false } as unknown as ICaller);
const ADMIN = { scope: { type: 'admin' }, workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true } as unknown as ICaller;

const LEAD = caller('ws-L-ii_b', 'tab-nQ-J-V');
const WORKER = caller('ws-L-ii_b', 'tab-wkr');
const SM = caller('ws-SpQPPj', 'tab-dBMEnw');
const SM_WORKER = caller('ws-SpQPPj', 'tab-smw');
const SM_TOKEN = caller('ws-SpQPPj', null);
const OWNER_CHAT = caller('ws-lfWyYT', 'tab-BVyJY2');
const OTHER = caller('ws-other', 'tab-oth');

class Fleet {
  now = T0;
  state: INotesState = { notes: [] };
  workspaces = new Map<string, { name: string; orchestrator: string | null }>([
    ['ws-lfWyYT', { name: 'Scrum Master', orchestrator: 'tab-BVyJY2' }],
    ['ws-SpQPPj', { name: 'Flow', orchestrator: 'tab-dBMEnw' }],
    ['ws-L-ii_b', { name: 'PurpleMux Fixes', orchestrator: 'tab-nQ-J-V' }],
    ['ws-other', { name: 'Other', orchestrator: 'tab-oth' }],
  ]);
  live = new Set(['ws-lfWyYT/tab-BVyJY2', 'ws-SpQPPj/tab-dBMEnw', 'ws-SpQPPj/tab-smw', 'ws-SpQPPj/tab-seat',
    'ws-L-ii_b/tab-nQ-J-V', 'ws-L-ii_b/tab-wkr', 'ws-other/tab-oth']);
  seat: { workspaceId: string; tabId: string } | null = { workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' };
  ownerChat: string | null = null;
  mode: TRoleNameMode = 'warn';
  modeReads = 0;
  nameReads = 0;
  inbox = new Map<string, IInboxItem>();
  sent: Array<IEnqueueRequest<'note'> & { line: string; id: string }> = [];
  writes = 0;
  failWrites = 0;
  /** The portfolio selection cannot be read (review R2a r1, 1). */
  seatUnreadable = false;
  allowRefused = new Set<string>();
  pointed: Array<{ workspaceId: string; tabId: string }> = [];
  private seq = 0;

  roles(): IRoleHolderDeps {
    return {
      ownerChatValue: async () => this.ownerChat,
      scrumMasterSeat: async () => {
        if (this.seatUnreadable) throw new Error('portfolio store locked');
        return this.seat;
      },
      orchestration: async (ws) => ({ exists: this.workspaces.has(ws), tabId: this.workspaces.get(ws)?.orchestrator ?? null }),
      workspaceName: async (ws) => { this.nameReads += 1; return this.workspaces.get(ws)?.name ?? null; },
      tabName: async (_ws, tab) => tab,
      tabState: async (ws, tab) => (this.live.has(`${ws}/${tab}`) ? 'live' : 'closed'),
    };
  }

  deps(): INotesDeps {
    return {
      now: () => this.now,
      newId: () => `n-note${++this.seq}`,
      mutate: async (fn) => {
        const { state, value } = await fn(this.state);
        if (state !== this.state) {
          if (this.failWrites > 0) {
            this.failWrites -= 1;
            throw new Error('disk full');
          }
          this.writes += 1;
        }
        this.state = state;
        return value;
      },
      read: async () => this.state,
      epicHolder: async () => null,
      holdsEpic: async () => false,
      orchestratorOf: async (ws) => this.workspaces.get(ws)?.orchestrator ?? null,
      withMappingRead: async (_ws, work) => work(),
      workspaceExists: async (ws) => this.workspaces.has(ws),
      liveTabs: async () => ({
        tabs: [...this.live].map((k) => ({ workspaceId: k.split('/')[0], tabId: k.split('/')[1] })),
        uncertainWorkspaceIds: new Set<string>(),
      }),
      enqueue: async (req) => {
        const id = `i-item${this.sent.length + 1}`;
        const line = renderInboxLine('note', req.fields).line;
        this.sent.push({ ...req, line, id });
        const item = {
          id, kind: 'note', dedupeKey: req.dedupeKey, state: 'queued', targetWorkspaceId: req.targetWorkspaceId,
          targetTabId: req.targetTabId, createdAt: this.now, deliveredAt: null, lastRefusal: null, heldReason: null,
        } as unknown as IInboxItem;
        this.inbox.set(id, item);
        return { item };
      },
      withdraw: async (id) => {
        const item = this.inbox.get(id);
        if (!item || (item.state !== 'queued' && item.state !== 'held')) return false;
        this.inbox.set(id, { ...item, state: 'dropped' } as IInboxItem);
        return true;
      },
      inboxItems: async () => [...this.inbox.values()],
      roles: this.roles(),
      allowGate: async ({ tabId }) => (this.allowRefused.has(tabId)
        ? { outcome: 'refuse', refusal: { error: `${tabId} takes only its allow-list; allowed: owner=*` } } as unknown as TAllowVerdict
        : { outcome: 'pass' }),
      pointPort: async () => ({
        withTarget: async (workspaceId: string, tabId: string) => { this.pointed.push({ workspaceId, tabId }); return null; },
      }) as unknown as INotePointPort,
      roleNameMode: async () => { this.modeReads += 1; return this.mode; },
    };
  }

  note(id: string) {
    return this.state.notes.find((n) => n.id === id)!;
  }

  /** The inbox dropped the line (a preflight rejected it). */
  drop(id: string) {
    this.inbox.set(id, { ...this.inbox.get(id)!, state: 'dropped' } as IInboxItem);
  }
}

const expectCode = async (promise: Promise<unknown>, code: string) => {
  await expect(promise).rejects.toBeInstanceOf(NoteError);
  await expect(promise).rejects.toMatchObject({ code });
};

describe('notes to a role (design §2, M11)', () => {
  let f: Fleet;
  let svc: NotesService;
  beforeEach(() => {
    f = new Fleet();
    svc = new NotesService(f.deps());
  });

  it('routes --to-role scrum-master to the selected seat, never to the workspace named "Scrum Master"', async () => {
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 'receipts design', body: 'read §2' });
    expect(sent.to).toEqual({ epic: null, workspaceId: null, role: 'scrum-master' });
    expect(sent.deliveredTo).toEqual({ workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' });
    expect(f.sent.map((s) => `${s.targetWorkspaceId}/${s.targetTabId}`)).toEqual(['ws-SpQPPj/tab-dBMEnw']);
    expect(f.sent.some((s) => s.targetWorkspaceId === 'ws-lfWyYT')).toBe(false);
    expect(sent.recipient).toEqual({
      role: 'scrum-master', status: 'held', workspaceId: 'ws-SpQPPj', workspaceName: 'Flow', tabId: 'tab-dBMEnw', tabName: 'tab-dBMEnw',
      live: true, source: 'portfolio-selection',
    });
  });

  it('routes the owner chat from mission.opener.owner-chat, and bounces target-role-unheld while it is unset', async () => {
    const unheld = await svc.send(LEAD, { toRole: 'owner-chat', subject: 's', body: 'b' });
    expect(unheld).toMatchObject({ state: 'undeliverable', routingReason: 'target-role-unheld', deliveredTo: null });
    expect(unheld.recipient).toMatchObject({ role: 'owner-chat', status: 'unheld', reason: 'owner-chat-unset',
      source: 'fleet-config:mission.opener.owner-chat' });
    const bounce = f.sent.find((s) => s.fields.event === 'bounced')!;
    expect(bounce).toMatchObject({ targetWorkspaceId: 'ws-L-ii_b', targetTabId: 'tab-nQ-J-V' });
    expect(bounce.line).toContain('it bounced (target-role-unheld): nobody holds the role');
    // The key is set: the next pass routes the waiting note.
    f.ownerChat = 'ws-lfWyYT/tab-BVyJY2';
    await svc.tick();
    expect(f.note(unheld.id)).toMatchObject({ state: 'delivered', deliveredTo: { workspaceId: 'ws-lfWyYT', tabId: 'tab-BVyJY2' } });
  });

  it('bounces target-role-holder-not-live when the holder tab is closed', async () => {
    f.live.delete('ws-SpQPPj/tab-dBMEnw');
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
    expect(sent).toMatchObject({ state: 'undeliverable', routingReason: 'target-role-holder-not-live' });
    expect(sent.recipient).toMatchObject({ status: 'held', live: false });
    expect(f.sent.find((s) => s.fields.event === 'bounced')!.line).toContain('the tab that holds the role is not live');
  });

  it('reads the holder again at the paste: a new selection moves the note, and only the new holder acks it', async () => {
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
    const first = f.inbox.get(sent.inboxItemId!)!;
    f.seat = { workspaceId: 'ws-SpQPPj', tabId: 'tab-seat' };
    await expect(svc.preflight(first)).resolves.toEqual({ ok: false, reason: 'note-recipient-changed' });
    await svc.tick();
    const moved = f.note(sent.id);
    expect(moved.deliveredTo).toEqual({ workspaceId: 'ws-SpQPPj', tabId: 'tab-seat' });
    expect(f.inbox.get(first.id)!.state).toBe('dropped');
    expect(f.sent.at(-1)).toMatchObject({ targetTabId: 'tab-seat', fields: { event: 'delivered' } });
    // tab-seat is not its workspace's orchestrator: the role, not the orchestrator, acks.
    await expectCode(svc.ack(SM, sent.id, null), 'forbidden');
    await expect(svc.ack(caller('ws-SpQPPj', 'tab-seat'), sent.id, 'applied: on it')).resolves.toMatchObject({ state: 'acked' });
  });

  it('routes --to-role orchestrator -w WS to that workspace\'s orchestrator, locally from a worker', async () => {
    const sent = await svc.send(WORKER, { toRole: 'orchestrator', roleWorkspace: 'ws-L-ii_b', subject: 's', body: 'b' });
    expect(sent.to).toEqual({ epic: null, workspaceId: null, role: 'orchestrator', roleWorkspaceId: 'ws-L-ii_b' });
    expect(sent.admission?.mode).toBe('local');
    expect(sent.deliveredTo).toEqual({ workspaceId: 'ws-L-ii_b', tabId: 'tab-nQ-J-V' });
    // A worker reaches another workspace's role only as its coordinator does (ADR-0013).
    await expectCode(svc.send(WORKER, { toRole: 'scrum-master', subject: 's', body: 'b' }), 'forbidden');
    await expectCode(svc.send(WORKER, { toRole: 'orchestrator', roleWorkspace: 'ws-nope', subject: 's', body: 'b' }), 'note-target-missing');
  });

  it('a service token sends to a role only, as svc:<name>, and never to a workspace or an epic', async () => {
    const SERVICE = { scope: { type: 'service', name: 'board-collect' }, workspaceId: null, tabId: null, tabName: null, verified: false,
      identity: 'none', admin: false, service: 'board-collect' } as unknown as ICaller;
    const sent = await svc.send(SERVICE, { toRole: 'scrum-master', subject: 'board', body: 'tick' });
    expect(sent.admission).toMatchObject({ mode: 'service', service: 'board-collect', sender: { workspaceId: null, tabId: null } });
    expect(sent.from).toMatchObject({ workspaceId: null, tabId: null, service: 'board-collect' });
    expect(sent.deliveredTo).toEqual({ workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' });
    expect(f.sent.at(-1)!.line).toContain('svc:board-collect');
    await expect(svc.send(SERVICE, { toWorkspace: 'ws-SpQPPj', subject: 's', body: 'b' })).rejects.toMatchObject({
      code: 'forbidden', message: 'service token board-collect sends to a role only (--to-role); measured: --to-workspace ws-SpQPPj',
    });
    await expect(svc.send(SERVICE, { toEpic: 'some-epic', subject: 's', body: 'b' })).rejects.toMatchObject({
      code: 'forbidden', message: 'service token board-collect sends to a role only (--to-role); measured: --to-epic some-epic',
    });
    expect(f.state.notes).toHaveLength(1);
  });

  it('caps the open notes of each service on its own name: one timer never fills another\'s cap', async () => {
    const { NOTE_OPEN_PER_SENDER } = await import('@/lib/notes-store');
    const serviceCaller = (name: string) => ({ scope: { type: 'service', name }, workspaceId: null, tabId: null, tabName: null,
      verified: false, identity: 'none', admin: false, service: name }) as unknown as ICaller;
    const A = serviceCaller('board-collect');
    const B = serviceCaller('status-push');
    for (let i = 0; i < NOTE_OPEN_PER_SENDER; i += 1) await svc.send(A, { toRole: 'scrum-master', subject: `a${i}`, body: 'b' });
    await expectCode(svc.send(A, { toRole: 'scrum-master', subject: 'one more', body: 'b' }), 'note-cap');
    await expect(svc.send(B, { toRole: 'scrum-master', subject: 'b0', body: 'b' })).resolves.toMatchObject({ from: { service: 'status-push' } });
  });

  it('refuses a target that is not exactly one of epic, workspace or role', async () => {
    await expectCode(svc.send(LEAD, { toRole: 'scrum-master', toWorkspace: 'ws-SpQPPj', subject: 's', body: 'b' }), 'note-target-missing');
    await expectCode(svc.send(LEAD, { toRole: 'Scrum Master', subject: 's', body: 'b' }), 'note-target-missing');
    await expectCode(svc.send(LEAD, { toRole: 'orchestrator', subject: 's', body: 'b' }), 'note-target-missing');
    await expectCode(svc.send(LEAD, { toRole: 'scrum-master', roleWorkspace: 'ws-SpQPPj', subject: 's', body: 'b' }), 'note-target-missing');
    await expectCode(svc.send(LEAD, { toWorkspace: 'ws-SpQPPj', roleWorkspace: 'ws-SpQPPj', subject: 's', body: 'b' }), 'note-target-missing');
    expect(f.state.notes).toHaveLength(0);
  });

  describe('the name trap (note.role-name.mode)', () => {
    const TEXT = 'workspace "Scrum Master" (ws-lfWyYT) does not hold scrum-master; holder ws-SpQPPj/tab-dBMEnw (Flow): use --to-role scrum-master';

    it('warn (the default): sends to the named workspace and answers the warning', async () => {
      const sent = await svc.send(LEAD, { toWorkspace: 'ws-lfWyYT', subject: 's', body: 'b' });
      expect(sent.deliveredTo).toEqual({ workspaceId: 'ws-lfWyYT', tabId: 'tab-BVyJY2' });
      expect(sent.roleNameWarning).toBe(TEXT);
      const plain = await svc.send(LEAD, { toWorkspace: 'ws-SpQPPj', subject: 's', body: 'b' });
      expect(plain.roleNameWarning).toBeUndefined();
    });

    it('block: refuses 409 note-role-name with the same text, and stores and types nothing', async () => {
      f.mode = 'block';
      const sending = svc.send(LEAD, { toWorkspace: 'ws-lfWyYT', subject: 's', body: 'b' });
      await expectCode(sending, 'note-role-name');
      await expect(sending).rejects.toThrow(TEXT);
      expect(f.state.notes).toHaveLength(0);
      expect(f.sent).toHaveLength(0);
      // A workspace that holds the role it names passes.
      f.seat = { workspaceId: 'ws-lfWyYT', tabId: 'tab-BVyJY2' };
      await expect(svc.send(LEAD, { toWorkspace: 'ws-lfWyYT', subject: 's', body: 'b' })).resolves.toMatchObject({ state: 'pending' });
    });

    it('off: reads no name and warns nothing; a note to a role or an epic is never checked', async () => {
      f.mode = 'off';
      const sent = await svc.send(LEAD, { toWorkspace: 'ws-lfWyYT', subject: 's', body: 'b' });
      expect(sent.roleNameWarning).toBeUndefined();
      expect(f.nameReads).toBe(0);
      f.mode = 'block';
      const reads = f.modeReads;
      await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
      expect(f.modeReads).toBe(reads);
    });

    it('an unreadable mode reads warn', async () => {
      const svc2 = new NotesService({ ...f.deps(), roleNameMode: async () => { throw new Error('config down'); } });
      await expect(svc2.send(LEAD, { toWorkspace: 'ws-lfWyYT', subject: 's', body: 'b' })).resolves.toMatchObject({ roleNameWarning: TEXT });
    });
  });
});

describe('the received stamp (design §1, addition 2)', () => {
  let f: Fleet;
  let svc: NotesService;
  beforeEach(() => {
    f = new Fleet();
    svc = new NotesService(f.deps());
  });

  it('M12 as a fixture: of six notes with no composer paste, the two the recipient read are received, and only the other four get undelivered', async () => {
    const n1 = await svc.send(LEAD, { toRole: 'scrum-master', subject: 'one', body: 'b1' });
    const n2 = await svc.send(LEAD, { toRole: 'scrum-master', subject: 'two', body: 'b2' });
    f.now = T0 + 1 * MIN;
    await svc.show(SM, n1.id);
    const listed = await svc.list(SM, { open: true, toMe: true });
    expect(listed.map((n) => [n.id, n.stamps.receivedVia])).toEqual([[n1.id, 'show'], [n2.id, 'list']]);
    f.now = T0 + 2 * MIN;
    const rest = [];
    for (const s of ['three', 'four', 'five', 'six']) rest.push(await svc.send(LEAD, { toRole: 'scrum-master', subject: s, body: 'b' }));
    for (const n of [n1, n2, ...rest]) expect(f.note(n.id).deliveredAt).toBeNull();

    f.now = T0 + 2 * MIN + NOTE_UNDELIVERED_NOTICE_MS;
    await svc.tick();
    const undelivered = f.sent.filter((s) => s.fields.event === 'undelivered').map((s) => s.fields.noteId);
    expect(undelivered.sort()).toEqual(rest.map((n) => n.id).sort());
    expect(f.note(n1.id)).toMatchObject({ receivedAt: T0 + MIN, receivedBy: { workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' }, receivedVia: 'show' });
    expect(f.note(n2.id)).toMatchObject({ receivedAt: T0 + MIN, receivedVia: 'list', senderNotifiedAt: null });
    // Received and not applied: the existing unacked line at 60 min.
    f.now = T0 + NOTE_SENDER_NOTICE_MS;
    await svc.tick();
    expect(f.sent.filter((s) => s.fields.event === 'unacked').map((s) => s.fields.noteId).sort()).toEqual([n1.id, n2.id].sort());
  });

  it('a read by the sender, the admin token, a token with no tab, another tab of the recipient workspace or the Scrum Master oversight stamps nothing', async () => {
    const local = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
    const other = await svc.send(caller('ws-other', 'tab-oth'), { toWorkspace: 'ws-L-ii_b', subject: 's', body: 'b' });
    const base = f.writes;
    await svc.show(LEAD, local.id);
    await svc.list(LEAD, { fromMe: true });
    await svc.show(ADMIN, local.id);
    await svc.list(ADMIN, {});
    await svc.show(SM_TOKEN, local.id);
    await svc.list(SM_TOKEN, {});
    await svc.show(SM_WORKER, local.id);
    await svc.list(SM_WORKER, {});
    await svc.show(SM, other.id, ['ws-L-ii_b']); // the Scrum Master's oversight read of a note it is not routed
    expect(f.note(local.id).receivedAt ?? null).toBeNull();
    expect(f.note(other.id).receivedAt ?? null).toBeNull();
    expect(f.writes).toBe(base);
    await expectCode(svc.show(OTHER, local.id), 'forbidden');
  });

  it('only the first read writes, and a failed stamp write still answers the read and is taken again at the next', async () => {
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'the body' });
    f.failWrites = 1;
    f.now = T0 + MIN;
    const failed = await svc.show(SM, sent.id);
    expect(failed.body).toBe('the body');
    expect(failed.note.stamps.receivedAt).toBeNull();
    f.now = T0 + 2 * MIN;
    const ok = await svc.show(SM, sent.id);
    expect(ok.note.stamps).toMatchObject({ receivedAt: T0 + 2 * MIN, receivedVia: 'show' });
    const writes = f.writes;
    f.now = T0 + 3 * MIN;
    await svc.show(SM, sent.id);
    await svc.list(SM, { toMe: true });
    expect(f.writes).toBe(writes);
    expect(f.note(sent.id)).toMatchObject({ receivedAt: T0 + 2 * MIN, receivedVia: 'show' });
  });

  it('note ack sets applied, and received when unset; the stamps view carries the four stamps', async () => {
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
    f.now = T0 + 4 * MIN;
    const done = await svc.ack(SM, sent.id, 'applied: merged the fix');
    expect(done.stamps).toEqual({
      sentAt: T0, deliveredAt: null, receivedAt: T0 + 4 * MIN, receivedBy: { workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' },
      receivedVia: 'ack', appliedAt: T0 + 4 * MIN, appliedBy: { workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' }, receipt: 'applied: merged the fix',
    });
    const listedFirst = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's2', body: 'b' });
    f.now = T0 + 5 * MIN;
    await svc.list(SM, { toMe: true });
    f.now = T0 + 6 * MIN;
    const acked = await svc.ack(SM, listedFirst.id, null);
    expect(acked.stamps).toMatchObject({ receivedAt: T0 + 5 * MIN, receivedVia: 'list', appliedAt: T0 + 6 * MIN, receipt: null });
    // The sender's --from-me list carries the same stamps.
    const mine = await svc.list(LEAD, { fromMe: true });
    expect(mine.map((n) => n.stamps.receivedVia)).toEqual(['ack', 'list']);
  });

  it('the stamps view reads the paste from the note, else from its delivered notice', async () => {
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
    expect(sent.stamps).toMatchObject({ sentAt: T0, deliveredAt: null, receivedAt: null, appliedAt: null });
    f.inbox.set(sent.inboxItemId!, { ...f.inbox.get(sent.inboxItemId!)!, state: 'delivered', deliveredAt: T0 + 7 } as IInboxItem);
    const [view] = await svc.list(LEAD, { fromMe: true });
    expect(view.stamps.deliveredAt).toBe(T0 + 7);
  });

  it('the recipient reminder counts from the first receipt: a pull-read with no paste', async () => {
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
    f.now = T0 + 2 * MIN;
    await svc.list(SM, { toMe: true });
    f.now = T0 + 2 * MIN + NOTE_REMIND_MS - 1;
    await svc.tick();
    expect(f.sent.filter((s) => s.fields.event === 'reminder')).toHaveLength(0);
    f.now = T0 + 2 * MIN + NOTE_REMIND_MS;
    await svc.tick();
    expect(f.sent.filter((s) => s.fields.event === 'reminder')).toEqual([
      expect.objectContaining({ targetWorkspaceId: 'ws-SpQPPj', targetTabId: 'tab-dBMEnw', fields: expect.objectContaining({ noteId: sent.id }) }),
    ]);
  });

  it('note-already-read: a shown note drops its still-queued line at the preflight and is not routed again; a listed one keeps it', async () => {
    const shown = await svc.send(LEAD, { toRole: 'scrum-master', subject: 'shown', body: 'b' });
    const listed = await svc.send(LEAD, { toRole: 'scrum-master', subject: 'listed', body: 'b' });
    await svc.show(SM, shown.id);
    await expect(svc.preflight(f.inbox.get(shown.inboxItemId!)!)).resolves.toEqual({ ok: false, reason: 'note-already-read' });
    const kept = await svc.preflight(f.inbox.get(listed.inboxItemId!)!);
    expect(kept.ok).toBe(true);
    if (kept.ok) kept.settle();
    f.drop(shown.inboxItemId!);
    const sentBefore = f.sent.length;
    await svc.tick();
    expect(f.sent.length).toBe(sentBefore);
    expect(f.note(shown.id)).toMatchObject({ state: 'delivered', inboxItemId: shown.inboxItemId, receivedVia: 'show' });
  });

  it('a re-route clears the receipt: the new holder has not received the note', async () => {
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
    await svc.list(SM, { toMe: true });
    expect(f.note(sent.id).receivedVia).toBe('list');
    f.seat = { workspaceId: 'ws-SpQPPj', tabId: 'tab-seat' };
    await svc.tick();
    expect(f.note(sent.id)).toMatchObject({ deliveredTo: { tabId: 'tab-seat' }, receivedAt: null, receivedBy: null, receivedVia: null });
  });

  it('an owner item whose body the recipient read (show) takes no pointer, by note point or by the server', async () => {
    const sent = await svc.send(LEAD, { toWorkspace: 'ws-SpQPPj', subject: 's', body: 'b', ownerItem: true });
    await svc.show(SM, sent.id);
    f.pointed = [];
    const port = { withTarget: async () => { throw new Error('not reached'); } } as unknown as INotePointPort;
    const pointing = svc.point(LEAD, sent.id, port);
    await expectCode(pointing, 'forbidden');
    await expect(pointing).rejects.toThrow(/already read by its recipient \(show\)/);
    await svc.pointOwnerItems();
    expect(f.pointed).toEqual([]);
  });

  it('a list receipt keeps the one pointer line: note point and the server still point (design §1; review R2a r1, 5)', async () => {
    const sent = await svc.send(LEAD, { toWorkspace: 'ws-SpQPPj', subject: 's', body: 'b', ownerItem: true });
    await svc.list(SM, { toMe: true });
    expect(f.note(sent.id).receivedVia).toBe('list');
    f.pointed = [];
    await svc.pointOwnerItems();
    expect(f.pointed).toEqual([{ workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' }]);
    const reached: string[] = [];
    const port = { withTarget: async (_ws: string, tab: string) => { reached.push(tab); return null; } } as unknown as INotePointPort;
    await expectCode(svc.point(LEAD, sent.id, port), 'tab-not-found');
    expect(reached).toEqual(['tab-dBMEnw']);
  });

  it('an unreadable role source is not "nobody holds it": the note, its stamp and its line stay, and nothing bounces (review R2a r1, 1)', async () => {
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
    await svc.list(SM, { toMe: true });
    const before = f.note(sent.id);
    const lines = f.sent.length;
    f.seatUnreadable = true;
    f.now = T0 + MIN;
    await svc.tick();
    await svc.tick();
    expect(f.note(sent.id)).toEqual(before);
    expect(f.note(sent.id)).toMatchObject({ state: 'delivered', receivedVia: 'list', deliveredTo: { tabId: 'tab-dBMEnw' } });
    expect(f.sent.length).toBe(lines);
    expect(f.sent.some((s) => s.fields.event === 'bounced')).toBe(false);
    expect(f.inbox.get(sent.inboxItemId!)!.state).toBe('queued');
    // The paste preflight refuses with an error (the inbox retries it), never a bounce.
    await expect(svc.preflight(f.inbox.get(sent.inboxItemId!)!)).rejects.toThrow(/portfolio store locked/);
    // A send stores nothing while the source is unreadable.
    const notes = f.state.notes.length;
    await expect(svc.send(LEAD, { toRole: 'scrum-master', subject: 's2', body: 'b' })).rejects.toThrow(/portfolio store locked/);
    expect(f.state.notes.length).toBe(notes);
    // The source is back: the note stays where it was, typed once.
    f.seatUnreadable = false;
    await svc.tick();
    expect(f.note(sent.id)).toMatchObject({ state: 'delivered', receivedVia: 'list', inboxItemId: sent.inboxItemId });
    expect(f.sent.filter((s) => s.fields.event === 'delivered' && s.fields.noteId === sent.id)).toHaveLength(1);
  });

  it('an ack by a tab the note was not routed to applies it and does not receive it (review R2a r1, 2)', async () => {
    f.live.add('ws-L-ii_b/tab-wk2');
    const sent = await svc.send(WORKER, { toRole: 'orchestrator', roleWorkspace: 'ws-L-ii_b', subject: 's', body: 'b' });
    expect(sent.deliveredTo).toEqual({ workspaceId: 'ws-L-ii_b', tabId: 'tab-nQ-J-V' });
    const done = await svc.ack(caller('ws-L-ii_b', 'tab-wk2'), sent.id, 'applied: by another tab');
    expect(done.stamps).toMatchObject({ receivedAt: null, receivedBy: null, receivedVia: null,
      appliedAt: T0, appliedBy: { workspaceId: 'ws-L-ii_b', tabId: 'tab-wk2' } });
  });

  it('the sender\'s queued undelivered line is refused at the paste once the recipient read the note (review R2a r1, 3)', async () => {
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
    f.now = T0 + NOTE_UNDELIVERED_NOTICE_MS;
    await svc.tick();
    const line = f.sent.find((s) => s.fields.event === 'undelivered' && s.fields.noteId === sent.id)!;
    expect(line).toMatchObject({ targetWorkspaceId: 'ws-L-ii_b', targetTabId: 'tab-nQ-J-V' });
    const item = f.inbox.get(line.id)!;
    const before = await svc.preflight(item);
    expect(before.ok).toBe(true);
    if (before.ok) before.settle();
    await svc.list(SM, { toMe: true });
    await expect(svc.preflight(item)).resolves.toEqual({ ok: false, reason: 'note-terminal:delivered' });
  });

  it('a role note whose holder has a block-mode allow-list is policyblocked (G2; review R2a r1, 4)', async () => {
    f.allowRefused.add('tab-dBMEnw');
    const sent = await svc.send(LEAD, { toRole: 'scrum-master', subject: 's', body: 'b' });
    expect(sent).toMatchObject({ state: 'undeliverable', routingStatus: 'policyblocked',
      routingReason: 'allow-list-refused: tab-dBMEnw takes only its allow-list; allowed: owner=*' });
    expect(f.sent.some((s) => s.targetTabId === 'tab-dBMEnw')).toBe(false);
  });

  it('a note sent to itself is not received by its own read', async () => {
    const self = await svc.send(LEAD, { toRole: 'orchestrator', roleWorkspace: 'ws-L-ii_b', subject: 's', body: 'b' });
    expect(self.deliveredTo).toEqual({ workspaceId: 'ws-L-ii_b', tabId: 'tab-nQ-J-V' });
    await svc.show(LEAD, self.id);
    expect(f.note(self.id).receivedAt ?? null).toBeNull();
  });

  it('the owner chat reads its own notes as their recipient', async () => {
    f.ownerChat = 'ws-lfWyYT/tab-BVyJY2';
    const sent = await svc.send(LEAD, { toRole: 'owner-chat', subject: 's', body: 'b' });
    await svc.show(OWNER_CHAT, sent.id);
    expect(f.note(sent.id).receivedVia).toBe('show');
  });
});
