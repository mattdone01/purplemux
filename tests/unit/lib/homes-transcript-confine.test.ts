import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// S5e review r1 F1 (the reviewer's probe, kept): under service-user mode the transcript roots are in the agent home,
// which the agents own. A root they swap for a link must never let a request read a file of the server. Each case
// builds real folders and links in a scratch folder; the homes are mocked to point there.

const homes = vi.hoisted(() => ({ server: '', agent: '', user: 'agent' as string | undefined }));

vi.mock('@/lib/homes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/homes')>()),
  serverHome: () => homes.server,
  agentHome: () => homes.agent,
  serverStateDir: () => path.join(homes.server, '.purplemux'),
  agentUser: () => homes.user,
}));

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's5e-confine-')));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const write = (file: string, text: string): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

let n = 0;
/** A fresh pair of homes for one case: SRV with a server audit file, and AGT. */
const freshHomes = (split: boolean): { SRV: string; AGT: string } => {
  n += 1;
  const SRV = path.join(base, `case-${n}`, 'srv');
  const AGT = split ? path.join(base, `case-${n}`, 'agt') : SRV;
  write(path.join(SRV, '.purplemux', 'audit', 'coordination.jsonl'), '{"secret":"server-audit"}\n');
  write(path.join(SRV, 'notes', 'n.jsonl'), '{"secret":"server-home"}\n');
  fs.mkdirSync(path.join(AGT, '.claude'), { recursive: true });
  homes.server = SRV;
  homes.agent = AGT;
  homes.user = split ? 'agent' : undefined;
  return { SRV, AGT };
};

const load = async () => {
  vi.resetModules();
  return import('@/lib/path-validation');
};

/** The text read through the transcript's source (tails judged on each opened descriptor), or the refusal's name. */
const readVia = async (file: string): Promise<string> => {
  const { transcriptSource } = await load();
  try {
    return (await transcriptSource(file).range(0)).data.toString('utf-8');
  } catch (error) {
    return `refused: ${(error as Error).name}`;
  }
};

describe('service-user mode: an agent root linked out of the agent home reads nothing', () => {
  beforeEach(() => vi.resetModules());

  it('the probe: ~/.claude/projects linked to the server state is refused, and the read never returns it', async () => {
    const { SRV, AGT } = freshHomes(true);
    fs.symlinkSync(path.join(SRV, '.purplemux'), path.join(AGT, '.claude', 'projects'));
    const file = path.join(AGT, '.claude', 'projects', 'audit', 'coordination.jsonl');
    expect(await (await load()).isAllowedJsonlPathReal(file)).toBe(false);
    expect(await readVia(file)).toBe('refused: PathConfinementError');
  });

  it('a link into the server home outside its state is refused too', async () => {
    const { SRV, AGT } = freshHomes(true);
    fs.symlinkSync(SRV, path.join(AGT, '.claude', 'projects'));
    const file = path.join(AGT, '.claude', 'projects', 'notes', 'n.jsonl');
    expect(await (await load()).isAllowedJsonlPathReal(file)).toBe(false);
    expect(await readVia(file)).toBe('refused: PathConfinementError');
  });

  it('a root linked anywhere outside the agent home is refused', async () => {
    const { AGT } = freshHomes(true);
    const elsewhere = path.join(base, `elsewhere-${n}`);
    write(path.join(elsewhere, 'p', 's.jsonl'), '{"other":1}\n');
    fs.symlinkSync(elsewhere, path.join(AGT, '.claude', 'projects'));
    expect(await (await load()).isAllowedJsonlPathReal(path.join(AGT, '.claude', 'projects', 'p', 's.jsonl'))).toBe(false);
  });

  it('a workspaces folder linked to the server\'s is refused', async () => {
    const { SRV, AGT } = freshHomes(true);
    const serverCopy = write(path.join(SRV, '.purplemux', 'workspaces', 'ws-a', 'claude-home', 'projects', 'p', 's.jsonl'), '{"s":1}\n');
    fs.mkdirSync(path.join(AGT, '.purplemux'), { recursive: true });
    fs.symlinkSync(path.join(SRV, '.purplemux', 'workspaces'), path.join(AGT, '.purplemux', 'workspaces'));
    const file = path.join(AGT, '.purplemux', 'workspaces', 'ws-a', 'claude-home', 'projects', 'p', 's.jsonl');
    expect(fs.existsSync(serverCopy)).toBe(true);
    expect(await (await load()).isAllowedJsonlPathReal(file)).toBe(false);
  });

  it('a transcript in the agent home, and a remote copy in the server state, are read', async () => {
    const { SRV, AGT } = freshHomes(true);
    const own = write(path.join(AGT, '.claude', 'projects', 'p', 's.jsonl'), '{"own":1}\n');
    const work = write(path.join(AGT, '.purplemux', 'workspaces', 'ws-a', 'claude-home', 'projects', 'p', 's.jsonl'), '{"ws":1}\n');
    const remote = write(path.join(SRV, '.purplemux', 'remote-transcripts', 'host', 's.jsonl'), '{"remote":1}\n');
    expect(await readVia(own)).toBe('{"own":1}\n');
    expect(await readVia(work)).toBe('{"ws":1}\n');
    expect(await readVia(remote)).toBe('{"remote":1}\n');
  });
});

describe('single-user mode: one home', () => {
  it('~/.claude/projects linked to ~/.purplemux is refused; a workspace transcript there is still read', async () => {
    const { SRV } = freshHomes(false);
    fs.symlinkSync(path.join(SRV, '.purplemux'), path.join(SRV, '.claude', 'projects'));
    const work = write(path.join(SRV, '.purplemux', 'workspaces', 'ws-a', 'claude-home', 'projects', 'p', 's.jsonl'), '{"ws":1}\n');
    expect(await (await load()).isAllowedJsonlPathReal(path.join(SRV, '.claude', 'projects', 'audit', 'coordination.jsonl'))).toBe(false);
    expect(await readVia(work)).toBe('{"ws":1}\n');
  });

  it('a root linked outside the home is still read: the agent-home rule holds only with an agent user', async () => {
    const { SRV } = freshHomes(false);
    const elsewhere = path.join(base, `elsewhere-${n}`);
    write(path.join(elsewhere, 'p', 's.jsonl'), '{"disk":1}\n');
    fs.symlinkSync(elsewhere, path.join(SRV, '.claude', 'projects'));
    expect(await readVia(path.join(SRV, '.claude', 'projects', 'p', 's.jsonl'))).toBe('{"disk":1}\n');
  });
});
