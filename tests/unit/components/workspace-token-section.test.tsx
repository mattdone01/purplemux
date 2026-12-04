import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import workspace from '../../../messages/en/workspace.json';
import common from '../../../messages/en/common.json';
// The confirm step renders in a portal; render it inline, and only while open, so the markup shows what it says.
vi.mock('@/components/ui/alert-dialog', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    AlertDialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) => (open ? <div data-confirm>{children}</div> : null),
    AlertDialogContent: Pass, AlertDialogHeader: Pass, AlertDialogFooter: Pass, AlertDialogTitle: Pass,
    AlertDialogDescription: Pass, AlertDialogCancel: Pass, AlertDialogAction: Pass,
  };
});

import WorkspaceTokenSection, { requestWorkspaceTokenRotation } from '@/components/features/workspace/workspace-token-section';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ workspace, common }}>{node}</NextIntlClientProvider>,
);

const response = (status: number) => ({ ok: status < 400, status, json: async () => ({}) }) as Response;

describe('the workspace token section', () => {
  it('offers the rotation with what it does', () => {
    const html = render(<WorkspaceTokenSection workspaceId="ws-a" workspaceName="Payments" />);
    expect(html).toContain('Workspace token');
    expect(html).toContain('Rotate token');
    expect(html).not.toContain('data-confirm');
  });

  it('names the workspace in the confirm step', () => {
    const html = render(<WorkspaceTokenSection workspaceId="ws-a" workspaceName="Payments" initialConfirmOpen />);
    expect(html).toContain('data-confirm');
    expect(html).toContain('Rotate the workspace token?');
    expect(html).toContain('Rotate the token of &quot;Payments&quot;?');
    expect(html).toContain('relaunched');
  });

  it('posts to the workspace route, and treats a refusal or a network error as failed', async () => {
    const fetchImpl = vi.fn(async () => response(200));
    expect(await requestWorkspaceTokenRotation('ws a/b', fetchImpl as unknown as typeof fetch)).toBe('rotated');
    expect(fetchImpl).toHaveBeenCalledWith('/api/workspace/ws%20a%2Fb/token/rotate', { method: 'POST' });
    expect(await requestWorkspaceTokenRotation('ws-a', vi.fn(async () => response(401)) as unknown as typeof fetch)).toBe('failed');
    expect(await requestWorkspaceTokenRotation('ws-a', vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBe('failed');
  });

  it('has every token string in every locale, and the event label', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const root = path.resolve(__dirname, '../../../messages');
    const keys = Object.keys(workspace).filter((key) => key.startsWith('token'));
    expect(keys).toHaveLength(7);
    for (const locale of fs.readdirSync(root)) {
      const strings = JSON.parse(fs.readFileSync(path.join(root, locale, 'workspace.json'), 'utf8')) as Record<string, string>;
      for (const key of keys) expect(strings[key], `${locale}.${key}`).toBeTruthy();
      const settings = JSON.parse(fs.readFileSync(path.join(root, locale, 'settings.json'), 'utf8'));
      expect(settings.auth.eventWorkspaceTokenRotated, locale).toBeTruthy();
    }
  });
});
