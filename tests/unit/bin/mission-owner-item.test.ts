import path from 'path';
import { createRequire } from 'module';
import { describe, expect, it } from 'vitest';
import { OWNER_ACT_KINDS as SERVER_ACT_KINDS } from '@/lib/mission-owner-gate';

// The `mc ask` owner-item flags (rule 5), in the CLI's sibling module: it only builds the draft's ownerItem.
const { OWNER_ACT_KINDS, ownerItemOf } = createRequire(import.meta.url)(path.resolve('bin/mission-owner-item.js')) as {
  OWNER_ACT_KINDS: string[];
  ownerItemOf: (flags: Record<string, string | null | undefined>) => { ownerItem?: unknown; error?: string };
};

describe('the owner-item flags of mc ask', () => {
  it('the CLI knows the server\'s act kinds', () => {
    expect(OWNER_ACT_KINDS).toEqual([...SERVER_ACT_KINDS]);
  });

  it('builds an act, a question, and nothing when no flag is given', () => {
    expect(ownerItemOf({})).toEqual({ ownerItem: null });
    expect(ownerItemOf({ act: 'press', proof: 'ticket #1' })).toEqual({ ownerItem: { kind: 'act', act: 'press', proof: 'ticket #1' } });
    expect(ownerItemOf({ record: '/srv/party/p.md', party: 'Bank' })).toEqual({ ownerItem: { kind: 'question', record: '/srv/party/p.md', party: 'Bank' } });
  });

  it.each([
    [{ act: 'press', proof: 'p', record: '/r.md' }, 'not both'],
    [{ act: 'press' }, 'an act needs both --act KIND and --proof TEXT'],
    [{ proof: 'p' }, 'an act needs both --act KIND and --proof TEXT'],
    [{ act: 'approve', proof: 'p' }, '--act must be one of sign-in, credential, press, send-to-party, money-release, irreversible, got "approve"'],
    [{ party: 'Bank' }, '--party names the outside party'],
  ])('refuses %j', (flags, message) => {
    expect(ownerItemOf(flags).error).toContain(message);
  });
});
