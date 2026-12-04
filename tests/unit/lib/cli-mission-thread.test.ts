import { execFile } from 'child_process';
import fs from 'fs';
import { createServer, type IncomingMessage } from 'http';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, it } from 'vitest';

// ADR-0051 §6: `mission thread`, `mission comment` and `mission attachment` against a stub server.

const callerFreeEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PMUX_'))),
  NODE_ENV: process.env.NODE_ENV,
});

const run = promisify(execFile);
const cli = path.resolve('bin/cli.js');
const servers: ReturnType<typeof createServer>[] = [];
const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
  for (const directory of scratch.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

interface ISeen { method: string; url: string; headers: IncomingMessage['headers']; body: Buffer }
type TReply = { status: number; body: unknown; type?: string };

const stub = async (reply: (seen: ISeen) => TReply): Promise<{ port: number; seen: ISeen[] }> => {
  const seen: ISeen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const entry = { method: request.method ?? '', url: request.url ?? '', headers: request.headers, body: Buffer.concat(chunks) };
      seen.push(entry);
      const answer = reply(entry);
      response.writeHead(answer.status, { 'Content-Type': answer.type ?? 'application/json' });
      response.end(Buffer.isBuffer(answer.body) ? answer.body : JSON.stringify(answer.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind a port');
  return { port: address.port, seen };
};

const mission = (port: number, args: string[]) => run(process.execPath, [cli, 'mission', ...args, '-w', 'ws-one'], {
  env: { ...callerFreeEnv(), PMUX_PORT: String(port), PMUX_TOKEN: 'test-token' },
});

const tempDir = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-mission-thread-'));
  scratch.push(directory);
  return directory;
};

const detail = {
  schemaVersion: 1,
  workspaceName: 'Payments',
  readAt: null,
  deliveries: [],
  item: {
    id: 'nd-0123456789abcdef', workspaceId: 'ws-one', state: 'answered', title: 'Send the note to Priya',
    decision: 'Send it now?', context: 'Line one\nLine two', createdAt: Date.UTC(2026, 11, 1, 1, 0, 0),
    options: [{ id: 'yes', label: 'Yes, send it' }], resolution: null,
  },
  answers: [{
    id: 'answer-1', actor: 'owner', optionIds: ['yes'], text: 'cc the bank', actionCompleted: false, createdAt: Date.UTC(2026, 11, 1, 2, 0, 0),
    attachments: [{ id: 'f-1', filename: 'draft.pdf', mime: 'application/pdf', size: 12, url: '/u', path: '/home/x/.purplemux/mission-attachments/2026-12/f-1-draft.pdf' }],
  }],
  comments: [
    { id: 'c-1', author: 'owner', actor: 'owner', text: 'Priya replied:\napproved', createdAt: Date.UTC(2026, 11, 1, 3, 0, 0), attachments: [
      { id: 'f-2', filename: 'reply.png', mime: 'image/png', size: 40, url: '/u2', path: '/home/x/.purplemux/mission-attachments/2026-12/f-2-reply.png' },
    ] },
    { id: 'c-2', author: 'agent', actor: 'ws-one/tab-a', text: 'Applied it.', createdAt: Date.UTC(2026, 11, 1, 4, 0, 0), attachments: [] },
  ],
};

describe('purplemux mission thread', () => {
  it('prints the question, the answer and the whole thread with attachment paths', async () => {
    const { port, seen } = await stub(() => ({ status: 200, body: detail }));
    const { stdout } = await mission(port, ['thread', 'c-1']);
    expect(seen[0].url).toBe('/api/cli/mission-control/items/c-1/thread?workspaceId=ws-one');
    expect(stdout).toBe([
      'Mission Control item nd-0123456789abcdef [answered] in Payments',
      'Asked: 2026-12-01T01:00:00Z',
      'Question: Send the note to Priya',
      'Decision: Send it now?',
      'Context:',
      '  Line one',
      '  Line two',
      'Answer by owner at 2026-12-01T02:00:00Z: Yes, send it — cc the bank',
      '  attachment: draft.pdf (application/pdf, 12 bytes) /home/x/.purplemux/mission-attachments/2026-12/f-1-draft.pdf',
      'Thread (2, oldest first):',
      '  [2026-12-01T03:00:00Z] owner:',
      '    Priya replied:',
      '    approved',
      '    attachment: reply.png (image/png, 40 bytes) /home/x/.purplemux/mission-attachments/2026-12/f-2-reply.png',
      '  [2026-12-01T04:00:00Z] agent ws-one/tab-a:',
      '    Applied it.',
      'Reply: purplemux mission comment nd-0123456789abcdef -w ws-one --text-file FILE [--attach PATH]',
      '',
    ].join('\n'));
  });

  it('prints the raw detail with --json, and says when there is no answer or reply', async () => {
    const bare = { ...detail, answers: [], comments: [] };
    const { port } = await stub(() => ({ status: 200, body: bare }));
    expect(JSON.parse((await mission(port, ['thread', 'item-a', '--json'])).stdout)).toEqual(bare);
    const { stdout } = await mission(port, ['thread', 'item-a']);
    expect(stdout).toContain('Answer: none');
    expect(stdout).toContain('Thread: no replies');
  });

  it('names how an answered item that a close cancelled closed, never [cancelled] alone (R8)', async () => {
    const closed = (closedAs: string | null | undefined) => ({ ...detail, item: { ...detail.item, state: 'cancelled', closedAs } });
    const head = async (closedAs: string | null | undefined): Promise<string> => {
      const { port } = await stub(() => ({ status: 200, body: closed(closedAs) }));
      return (await mission(port, ['thread', 'item-a'])).stdout.split('\n')[0];
    };
    expect(await head('record')).toBe('Mission Control item nd-0123456789abcdef [answered · closed with a record] in Payments');
    expect(await head('workspace-deleted')).toBe('Mission Control item nd-0123456789abcdef [answered · workspace deleted] in Payments');
    expect(await head('cancelled')).toBe('Mission Control item nd-0123456789abcdef [cancelled] in Payments');
    expect(await head(undefined)).toBe('Mission Control item nd-0123456789abcdef [cancelled] in Payments');
    expect(await head('toString')).toBe('Mission Control item nd-0123456789abcdef [cancelled] in Payments');
  });

  it('gives every case of the shared label vector its words, in lower case (R8, tests/fixtures/mc-closed-as)', async () => {
    const { vectors } = JSON.parse(fs.readFileSync(path.resolve('tests/fixtures/mc-closed-as/labels.json'), 'utf8')) as {
      vectors: Array<{ name: string; state: string; closedAs: string | null; closedLabel: string | null }>;
    };
    for (const vector of vectors) {
      const { port } = await stub(() => ({ status: 200, body: { ...detail, item: { ...detail.item, state: vector.state, closedAs: vector.closedAs } } }));
      const line = (await mission(port, ['thread', 'item-a'])).stdout.split('\n')[0];
      expect(line, vector.name).toBe(`Mission Control item nd-0123456789abcdef [${vector.closedLabel?.toLowerCase() ?? vector.state}] in Payments`);
    }
  });

  it('exits 2 with no id', async () => {
    const { port } = await stub(() => ({ status: 200, body: {} }));
    await expect(mission(port, ['thread'])).rejects.toMatchObject({ code: 2 });
  });
});

describe('purplemux mission comment', () => {
  it('uploads each file, then posts the reply with their ids', async () => {
    const directory = tempDir();
    const text = path.join(directory, 'reply.md');
    const shot = path.join(directory, 'shot.png');
    fs.writeFileSync(text, '  Priya replied: approved \n');
    fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const { port, seen } = await stub((request) => request.url.startsWith('/api/cli/mission-control/attachments')
      ? { status: 201, body: { id: 'f-9', filename: 'shot.png', size: 4, mime: 'image/png', url: '/u', path: '/p' } }
      : { status: 201, body: { replayed: false, comment: { id: 'c-9' } } });
    const { stdout } = await mission(port, ['comment', 'item-a', '--text-file', text, '--attach', shot, '--submission-id', 'sub-1']);
    expect(JSON.parse(stdout)).toEqual({ replayed: false, comment: { id: 'c-9' } });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/cli/mission-control/attachments?workspaceId=ws-one' });
    expect(seen[0].headers['x-pmux-filename']).toBe('shot.png');
    expect(seen[0].body.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    expect(seen[1]).toMatchObject({ method: 'POST', url: '/api/cli/mission-control/items/item-a/comments?workspaceId=ws-one' });
    expect(JSON.parse(seen[1].body.toString())).toEqual({ submissionId: 'sub-1', text: 'Priya replied: approved', attachmentIds: ['f-9'] });
  });

  it('states the refusal reason of a file the server refuses, and posts nothing', async () => {
    const directory = tempDir();
    const exe = path.join(directory, 'tool.exe');
    fs.writeFileSync(exe, 'MZ');
    const { port, seen } = await stub(() => ({
      status: 400, body: { error: 'This file type is not allowed.', code: 'invalid-request', reason: 'type-not-allowed' },
    }));
    const failure = await mission(port, ['comment', 'item-a', '--attach', exe]).catch((error: { code: number; stderr: string }) => error);
    expect(failure).toMatchObject({ code: 1 });
    expect((failure as { stderr: string }).stderr).toContain('type-not-allowed');
    expect(seen).toHaveLength(1);
  });

  it('exits 2 without text or a file', async () => {
    const { port } = await stub(() => ({ status: 200, body: {} }));
    await expect(mission(port, ['comment', 'item-a'])).rejects.toMatchObject({ code: 2 });
  });
});

describe('purplemux mission attachment', () => {
  it('writes the downloaded file', async () => {
    const directory = tempDir();
    const target = path.join(directory, 'out.pdf');
    const { port, seen } = await stub(() => ({ status: 200, body: Buffer.from('%PDF-1.7'), type: 'application/pdf' }));
    const { stdout } = await mission(port, ['attachment', 'f-1', '-o', target]);
    expect(seen[0].url).toBe('/api/cli/mission-control/attachments/f-1?workspaceId=ws-one');
    expect(fs.readFileSync(target, 'utf8')).toBe('%PDF-1.7');
    expect(JSON.parse(stdout)).toEqual({ id: 'f-1', path: target, size: 8 });
  });
});
