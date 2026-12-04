import { describe, expect, it } from 'vitest';
import { computePulse, type IPulseDeps } from '@/lib/pulse-service';

// Review probe: the owner board asks readPulse for every workspace at once (Promise.all). Is the scope read once?
describe('review: scope inputs under the board fan-out', () => {
  it('reads each leased epic once for 20 workspaces asked at once', async () => {
    (globalThis as unknown as { __ptPulseScopeInputs?: { value: unknown } }).__ptPulseScopeInputs = { value: null };
    let epicInfoCalls = 0;
    let hasV2Calls = 0;
    const workspaces = Array.from({ length: 20 }, (_, i) => ({ id: `ws${i}`, name: `ws${i}`, directories: [`/nowhere/ws${i}`] }));
    const deps: IPulseDeps = {
      workspaces: async () => workspaces,
      epicLeases: async () => [{ slug: 'e1', workspaceId: 'ws0' }],
      epicInfo: async (slug) => { epicInfoCalls += 1; await new Promise((r) => setTimeout(r, 20)); return { slug, outputDir: null, repos: [], v2Dirs: [], libraryGateDirs: [], libraryReviewDirs: [] } as never; },
      hasV2: async () => { hasV2Calls += 1; return false; },
      ledger: async () => { throw new Error('x'); },
      openItems: async () => [],
      answerTimes: async () => [],
      agentTabs: async () => [],
      finder: async () => { throw new Error('x'); },
    };
    const now = Date.now();
    await Promise.all(workspaces.map((ws) => computePulse(ws.id, now, deps, { shareScope: true })));
    console.log('epicInfo calls', epicInfoCalls, 'hasV2 calls', hasV2Calls);
    expect(epicInfoCalls).toBe(1);
  });

  it('a scope read that failed is kept by no one: the next ask reads again (#204 r1 (3))', async () => {
    (globalThis as unknown as { __ptPulseScopeInputs?: { value: unknown } }).__ptPulseScopeInputs = { value: null };
    let reads = 0;
    const deps: IPulseDeps = {
      workspaces: async () => { reads += 1; if (reads === 1) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return [{ id: 'ws0', name: 'ws0', directories: [] }]; },
      epicLeases: async () => [],
      epicInfo: async () => { throw new Error('unused'); },
      hasV2: async () => false,
      ledger: async () => { throw new Error('x'); },
      openItems: async () => [],
      answerTimes: async () => [],
      agentTabs: async () => [],
      finder: async () => { throw new Error('x'); },
    };
    const now = Date.now();
    await computePulse('ws0', now, deps, { shareScope: true });
    await computePulse('ws0', now, deps, { shareScope: true });
    expect(reads).toBe(2);
  });
});
