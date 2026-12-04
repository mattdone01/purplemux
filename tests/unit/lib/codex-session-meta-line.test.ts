import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentSide } from '@/lib/agent-side';
import { readRolloutFirstLine } from '@/lib/providers/codex/session-meta-line';

// S5b2-2c: a rollout's first line comes through the agent side's bounded tails, read whole with no byte cap.
describe('readRolloutFirstLine through the agent side', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });
  const rolloutIn = async (root: string, content: string): Promise<string> => {
    await fs.mkdir(root, { recursive: true });
    const dir = await fs.mkdtemp(path.join(root, 'pmux-meta-'));
    dirs.push(dir);
    const file = path.join(dir, 'rollout-x.jsonl');
    await fs.writeFile(file, content);
    return file;
  };

  it('joins a first line longer than one tail, with no cap, from tails of the agent side', async () => {
    const first = JSON.stringify({ type: 'session_meta', payload: { base_instructions: 'i'.repeat(1_300_000) } });
    const file = await rolloutIn(path.join(os.homedir(), '.codex', 'sessions'), `${first}\n{"type":"turn_context"}\n`);
    const tail = vi.spyOn(agentSide().files, 'tail');
    expect(await readRolloutFirstLine(file)).toEqual({ kind: 'read', line: first });
    expect(tail.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('reads a caller-chosen root under that root alone, a link in it as refused, and no file as absent', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-meta-root-'));
    dirs.push(root);
    const file = await rolloutIn(root, '{"type":"session_meta"}\n');
    expect(await readRolloutFirstLine(file, root)).toEqual({ kind: 'read', line: '{"type":"session_meta"}' });
    const link = path.join(root, 'link.jsonl');
    await fs.symlink(file, link);
    expect(await readRolloutFirstLine(link, root)).toEqual({ kind: 'refused' });
    expect(await readRolloutFirstLine(path.join(root, 'absent.jsonl'), root)).toEqual({ kind: 'absent' });
  });

  it('gives the last line without its newline, and a null line for an empty rollout', async () => {
    const root = path.join(os.homedir(), '.codex', 'sessions');
    expect(await readRolloutFirstLine(await rolloutIn(root, '{"type":"session_meta"}'))).toEqual({ kind: 'read', line: '{"type":"session_meta"}' });
    expect(await readRolloutFirstLine(await rolloutIn(root, ''))).toEqual({ kind: 'read', line: null });
  });
});
