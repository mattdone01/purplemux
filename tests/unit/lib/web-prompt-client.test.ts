import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendWebPrompt } from '@/lib/web-prompt-client';

// The body of each kind of send by name. An Enter only (#203 r1 (1)) is not the attachment-only submit, which is a turn.

const TARGET = { workspaceId: 'ws-1', tabId: 'tab-a', sessionName: 'pt-a' };

const bodyOf = async (content: string, options?: Parameters<typeof sendWebPrompt>[2]) => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({ ok: true }));
  vi.stubGlobal('fetch', fetchMock);
  await sendWebPrompt(TARGET, content, options);
  expect(fetchMock.mock.calls[0][0]).toBe('/api/tabs/tab-a/send?workspaceId=ws-1');
  return JSON.parse(fetchMock.mock.calls[0][1].body as string) as Record<string, unknown>;
};

afterEach(() => { vi.unstubAllGlobals(); });

describe('sendWebPrompt', () => {
  it.each([
    ['a prompt', 'hi', undefined, { content: 'hi', submit: true, expectedSessionName: 'pt-a' }],
    ['an attachment-only submit', '', undefined, { content: '', submit: true, expectedSessionName: 'pt-a', submitOnly: true }],
    ['an Enter only', '', { enterOnly: true }, { content: '', submit: true, expectedSessionName: 'pt-a', enterOnly: true }],
    ['a paste with no Enter', '/up/a.png', { submit: false, literalPaste: true }, { content: '/up/a.png', submit: false, expectedSessionName: 'pt-a', literalPaste: true }],
  ] as const)('%s', async (_name, content, options, body) => {
    expect(await bodyOf(content, options)).toEqual(body);
  });

  it('refuses a target with no session, and fails on an answer that is not ok', async () => {
    await expect(sendWebPrompt({ ...TARGET, sessionName: undefined }, '')).rejects.toThrow('Prompt target is unavailable');
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 409 }));
    await expect(sendWebPrompt(TARGET, '', { enterOnly: true })).rejects.toThrow('(409)');
  });
});
