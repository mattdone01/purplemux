import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSide, REFUSING_AGENT_SIDE, setAgentSide } from '@/lib/agent-side';
import { checkServerMessage } from '@/lib/agent-side/protocol';
import { readRuleError } from '@/lib/agent-side/tail-grammar';
import { tailRequestOf } from '@/lib/agent-side/tail-wire';
import { AGENT_FILE_REPLACED, AGENT_TAIL_MAX_BYTES, type IAgentReadRule } from '@/lib/agent-side/types';
import { agentDirEntries, agentFileReadRule, agentFileSource, agentStat, claudeSubagentSource, uploadSource } from '@/lib/path-validation';
import {
  isAbsentRead, readTranscript, settleTranscriptReads, transcriptText, TranscriptsUnreadableError,
} from '@/lib/transcript-source';
import { sourceOf } from './transcript-source-helper';

// S5b2-2c: the helpers the converted readers share. A read the agent side cannot make is unreadable; only a file that
// is not there at the first tail is absent (the consult ruling).

let dir: string;
const savedHome = process.env.HOME;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agent-read-helpers-')));
});

afterEach(async () => {
  process.env.HOME = savedHome;
  await fs.rm(dir, { recursive: true, force: true });
});

const put = async (name: string, data: string | Buffer): Promise<string> => {
  const file = path.join(dir, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
  return file;
};

/** Runs `body` with no agent side installed: every agent-side call rejects ENOAGENTSIDE. */
const withoutSide = async (body: () => Promise<void>): Promise<void> => {
  const side = agentSide();
  setAgentSide(REFUSING_AGENT_SIDE);
  try {
    await body();
  } finally {
    setAgentSide(side);
  }
};

describe('isAbsentRead', () => {
  it('is true only for a file absent at the first tail', async () => {
    const absent = sourceOf(path.join(dir, 'none.jsonl'));
    const error = await absent.size().catch((e: unknown) => e);
    expect(isAbsentRead(absent, error)).toBe(true);
  });

  it('is false for a pinned file that is gone: it vanished during the read', async () => {
    const file = await put('a.jsonl', 'x\n');
    const source = sourceOf(file);
    await source.size();
    await fs.rm(file);
    const error = await source.size().catch((e: unknown) => e);
    expect(source.refused).toBe(true);
    expect(isAbsentRead(source, error)).toBe(false);
  });

  it('is false for a file replaced after the pin and for a refusal', async () => {
    const file = await put('b.jsonl', 'x\n');
    const source = sourceOf(file);
    await source.size();
    // The old file stays alive beside the new one, so the new one cannot reuse its inode: a removed file's inode can
    // be given at once to the next file (it was, on CI), and then the two are one file by dev and ino.
    await fs.rename(file, `${file}.old`);
    await put('b.jsonl', 'y\n');
    expect((await fs.stat(file)).ino).not.toBe((await fs.stat(`${file}.old`)).ino);
    const replaced = await source.size().catch((e: unknown) => e);
    expect(replaced).toMatchObject({ code: AGENT_FILE_REPLACED });
    expect(isAbsentRead(source, replaced)).toBe(false);
    const link = path.join(dir, 'link.jsonl');
    await fs.symlink(file, link);
    const linked = sourceOf(link);
    expect(isAbsentRead(linked, await linked.size().catch((e: unknown) => e))).toBe(false);
  });
});

describe('readTranscript and settleTranscriptReads', () => {
  it('sorts a read, an absent file and an unreadable one', async () => {
    const file = await put('ok.jsonl', 'one\n');
    const link = path.join(dir, 'link.jsonl');
    await fs.symlink(file, link);
    const text = (source: Parameters<typeof transcriptText>[0]) => transcriptText(source);
    await expect(readTranscript(sourceOf(file), text)).resolves.toEqual({ kind: 'read', value: 'one\n' });
    await expect(readTranscript(sourceOf(path.join(dir, 'gone.jsonl')), text)).resolves.toEqual({ kind: 'absent' });
    await expect(readTranscript(sourceOf(link), text)).resolves.toEqual({ kind: 'unreadable', code: 'path-outside-root' });
  });

  it('drops an absent file and throws on any unreadable one: never a part summed as the whole', () => {
    expect(settleTranscriptReads([{ kind: 'read', value: 1 }, { kind: 'absent' }, { kind: 'read', value: 2 }])).toEqual([1, 2]);
    const thrown = (() => {
      try {
        settleTranscriptReads([{ kind: 'read', value: 1 }, { kind: 'unreadable', code: 'path-outside-root' }, { kind: 'absent' }]);
      } catch (error) {
        return error;
      }
      return null;
    })();
    expect(thrown).toBeInstanceOf(TranscriptsUnreadableError);
    expect(thrown).toMatchObject({ code: 'path-outside-root', unreadable: 1, total: 3 });
  });

  it('throws at once when the agent side is down', async () => {
    const file = await put('down.jsonl', 'x\n');
    await withoutSide(async () => {
      const source = agentFileSource(file);
      await expect(readTranscript(source, transcriptText)).rejects.toMatchObject({
        name: 'TranscriptsUnreadableError', code: 'ENOAGENTSIDE',
      });
    });
  });
});

describe('transcriptText', () => {
  it('reads a file longer than one tail whole', async () => {
    const big = `${'a'.repeat(AGENT_TAIL_MAX_BYTES)}\n${'b'.repeat(1000)}\n`;
    await expect(transcriptText(sourceOf(await put('big.jsonl', big)))).resolves.toBe(big);
  });
});

describe('agentFileSource', () => {
  it('reads exactly the named file through the agent side', async () => {
    const file = await put('holds.txt', 'held\n');
    await expect(transcriptText(agentFileSource(file))).resolves.toBe('held\n');
  });

  it('refuses a link in the last part, and a file in the server state folder', async () => {
    const file = await put('real.txt', 'x');
    const link = path.join(dir, 'link.txt');
    await fs.symlink(file, link);
    await expect(transcriptText(agentFileSource(link))).rejects.toMatchObject({ code: 'path-outside-root' });
    process.env.HOME = dir;
    const state = await put(path.join('.purplemux', 'secret.json'), '{}');
    await expect(transcriptText(agentFileSource(state))).rejects.toMatchObject({ code: 'path-outside-root' });
    const workspace = await put(path.join('.purplemux', 'workspaces', 'ws', 'grok-home', 'sessions', 'g', 's', 'summary.json'), '{}');
    await expect(transcriptText(agentFileSource(workspace))).resolves.toBe('{}');
  });

  it('with `home`, refuses a file whose folder is outside the agent home', async () => {
    process.env.HOME = path.join(dir, 'home');
    await fs.mkdir(process.env.HOME);
    const outside = await put('elsewhere.jsonl', 'x');
    await expect(transcriptText(agentFileSource(outside, { home: true }))).rejects.toMatchObject({ code: 'path-outside-root' });
    const inside = await put(path.join('home', '.claude', 'history.jsonl'), 'h\n');
    await expect(transcriptText(agentFileSource(inside, { home: true }))).resolves.toBe('h\n');
    expect(agentFileReadRule(inside, { home: true })).toMatchObject({
      root: path.dirname(inside), rel: ['history.jsonl'], home: process.env.HOME,
    });
  });
});

describe('agentFileReadRule and the tail grammar (S5c-4)', () => {
  it('every rule it makes passes the grammar a runner checks, with and without an agent user, `home`, `link` and `within`', () => {
    // An invented agent user whose home is a temporary folder: the test reads no real passwd entry or home.
    const realReadFileSync = fsSync.readFileSync;
    vi.spyOn(fsSync, 'readFileSync').mockImplementation(((file: fsSync.PathOrFileDescriptor, ...rest: unknown[]) =>
      (file === '/etc/passwd'
        ? `pmuxagent:x:4242:4242::${path.join(dir, 'agent')}:/bin/sh\n`
        : (realReadFileSync as (...a: unknown[]) => unknown)(file, ...rest))) as typeof fsSync.readFileSync);
    try {
      // a single-user install, then a service-user one
      for (const user of ['', 'pmuxagent']) {
        vi.stubEnv('PMUX_AGENT_USER', user);
        process.env.HOME = path.join(dir, 'home');
        expect(agentFileReadRule('/etc/hosts').allowed?.length, user).toBe(user ? 0 : 1);
        for (const file of [path.join(dir, 'home', '.claude', 'history.jsonl'), '/etc/hosts', path.join(dir, 'a b', '.x'), 'rel/x.json']) {
          for (const options of [{}, { home: true }, { home: true, link: true }, { link: true, within: dir }]) {
            const rule = agentFileReadRule(file, options);
            expect(readRuleError(rule), `${file} ${JSON.stringify(options)} user=${user}`).toBeNull();
            const wire = tailRequestOf(path.resolve(file), { offset: 0, maxBytes: AGENT_TAIL_MAX_BYTES, rule });
            expect(checkServerMessage({ t: 'req', id: 1, ...wire })).toEqual({ t: 'req', id: 1, ...wire });
          }
        }
      }
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it('an upload\'s rule: with an agent user, its root in the agent home and nothing of the server\'s home (S5b2-2d part 7a)', async () => {
    const realReadFileSync = fsSync.readFileSync;
    const agent = path.join(dir, 'agent');
    vi.spyOn(fsSync, 'readFileSync').mockImplementation(((file: fsSync.PathOrFileDescriptor, ...rest: unknown[]) =>
      (file === '/etc/passwd'
        ? `pmuxagent:x:4242:4242::${agent}:/bin/sh\n`
        : (realReadFileSync as (...a: unknown[]) => unknown)(file, ...rest))) as typeof fsSync.readFileSync);
    const root = path.join(agent, '.purplemux', 'uploads');
    const file = path.join(root, 'ws', 'tab', 'a.png');
    const rules: IAgentReadRule[] = [];
    const side = agentSide();
    setAgentSide({ ...side, files: { ...side.files, tail: (_file, { rule }) => {
      rules.push(rule);
      return Promise.reject(new Error('seen'));
    } } });
    try {
      vi.stubEnv('PMUX_AGENT_USER', 'pmuxagent');
      process.env.HOME = path.join(dir, 'home');
      await expect(uploadSource(root, file).size()).rejects.toThrow('seen');
      const server = path.join(dir, 'home');
      expect(rules).toEqual([{ root, home: agent, denied: [path.join(server, '.purplemux'), server], allowed: [] }]);
      const wire = tailRequestOf(file, { offset: 0, maxBytes: AGENT_TAIL_MAX_BYTES, rule: rules[0] });
      expect(checkServerMessage({ t: 'req', id: 1, ...wire })).toEqual({ t: 'req', id: 1, ...wire });
    } finally {
      setAgentSide(side);
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it('a linkHome that is no agent path is refused (S5b2-2d)', () => {
    expect(readRuleError({ root: '/tmp/r', linkHome: 'home' })).toBe('bad rule linkHome');
    expect(readRuleError({ root: '/tmp/r', linkHome: '/tmp/h' })).toBeNull();
  });

  it("the root itself is no file: its rule's empty last part is refused (EINVAL), never read", () => {
    expect(readRuleError(agentFileReadRule('/'))).toBe('bad rule rel');
    expect(() => tailRequestOf('/', { offset: 0, maxBytes: 1, rule: agentFileReadRule('/') })).toThrow(expect.objectContaining({ code: 'EINVAL' }));
  });
});

describe('who reads with a link home (S5b2-2d, #180 r2 (5))', () => {
  const ROOT = path.resolve(__dirname, '../../..');
  const sources = async (rel: string): Promise<string[]> => {
    const out: string[] = [];
    for (const entry of await fs.readdir(path.join(ROOT, rel), { withFileTypes: true })) {
      const child = path.join(rel, entry.name);
      if (entry.isDirectory()) out.push(...await sources(child));
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(child);
    }
    return out;
  };
  /** A call of agentFileSource or agentFileReadRule whose statement names the `link` option. */
  const LINK_OPTION = /\bagentFile(?:Source|ReadRule)\([^;]*\blink\b/;
  /** The modules that may name the rule's `linkHome`: the agent side that applies it, and the helper that sets it. */
  const LINK_HOME_MODULES = [
    'src/lib/agent-side/local-files.ts', 'src/lib/agent-side/protocol.ts', 'src/lib/agent-side/runner.ts',
    'src/lib/agent-side/tail-grammar.ts', 'src/lib/agent-side/tail-wire.ts', 'src/lib/agent-side/types.ts',
    'src/lib/path-validation.ts',
  ];

  it('only the credentials, the statusline settings and the AWS config reads follow a final link in the home', async () => {
    const files = await sources('src');
    const texts = await Promise.all(files.map(async (file) => [file, await fs.readFile(path.join(ROOT, file), 'utf-8')] as const));
    const callers = texts.filter(([file, text]) => file !== 'src/lib/path-validation.ts' && LINK_OPTION.test(text));
    expect(callers.map(([file]) => file).sort()).toEqual([
      'src/lib/aws-sso-cache.ts', 'src/lib/claude-usage-poller.ts', 'src/pages/api/status/statusline.ts',
    ]);
    expect(texts.filter(([, text]) => /\blinkHome\b/.test(text)).map(([file]) => file).sort()).toEqual(LINK_HOME_MODULES);
  });

  it('the link option sets linkHome to the agent home, and nothing else does', () => {
    expect(agentFileReadRule(path.join(os.homedir(), '.claude', 'settings.json'), { home: true }).linkHome).toBeUndefined();
    expect(agentFileReadRule(path.join(os.homedir(), '.claude', 'settings.json'), { home: true, link: true }).linkHome).toBe(path.resolve(os.homedir()));
  });
});

describe('agentDirEntries and agentStat', () => {
  it('list and stat through the agent side; an absent path has no entries and no stat', async () => {
    await put(path.join('d', 'a.jsonl'), 'x');
    await expect(agentDirEntries(path.join(dir, 'd'))).resolves.toEqual([{ name: 'a.jsonl', kind: 'file' }]);
    await expect(agentDirEntries(path.join(dir, 'none'))).resolves.toEqual([]);
    await expect(agentStat(path.join(dir, 'd', 'a.jsonl'))).resolves.toMatchObject({ kind: 'file', size: 1 });
    await expect(agentStat(path.join(dir, 'none'))).resolves.toBeNull();
  });

  it('reject when the agent side cannot answer: never an empty folder or an absent file', async () => {
    await put(path.join('d', 'a.jsonl'), 'x');
    await withoutSide(async () => {
      await expect(agentDirEntries(path.join(dir, 'd'))).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
      await expect(agentStat(path.join(dir, 'd', 'a.jsonl'))).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    });
  });
});

describe('claudeSubagentSource', () => {
  it('reads a subagent transcript of a workspace claude-home and of the global projects folder', async () => {
    process.env.HOME = dir;
    const ws = await put(path.join('.purplemux', 'workspaces', 'ws1', 'claude-home', 'projects', '-p', 's1', 'subagents', 'agent-a.jsonl'), 'w\n');
    const flow = await put(
      path.join('.purplemux', 'workspaces', 'ws1', 'claude-home', 'projects', '-p', 's1', 'subagents', 'workflows', 'wf', 'agent-b.jsonl'), 'f\n');
    const global = await put(path.join('.claude', 'projects', '-p', 's1', 'subagents', 'agent-c.jsonl'), 'g\n');
    await expect(transcriptText(claudeSubagentSource(ws))).resolves.toBe('w\n');
    await expect(transcriptText(claudeSubagentSource(flow))).resolves.toBe('f\n');
    await expect(transcriptText(claudeSubagentSource(global))).resolves.toBe('g\n');
  });

  it('refuses a link in place of a subagent file, and a workspace path outside the subagent grammar', async () => {
    process.env.HOME = dir;
    const target = await put('outside.jsonl', 'secret\n');
    const link = path.join(dir, '.purplemux', 'workspaces', 'ws1', 'claude-home', 'projects', '-p', 's1', 'subagents', 'agent-l.jsonl');
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(target, link);
    await expect(transcriptText(claudeSubagentSource(link))).rejects.toMatchObject({ code: 'path-outside-root' });
    const stray = await put(path.join('.purplemux', 'workspaces', 'ws1', 'claude-home', 'other', 'a', 'b', 'c', 'x.jsonl'), 'x\n');
    await expect(transcriptText(claudeSubagentSource(stray))).rejects.toMatchObject({ code: 'path-outside-root' });
  });
});
