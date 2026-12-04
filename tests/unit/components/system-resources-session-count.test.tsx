import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// The S5d r1 gate: a session count the server could not read shows as a dash, never as 0.

const fx = vi.hoisted(() => ({ count: null as number | null }));
vi.mock('@/hooks/use-system-resources', () => ({
  default: () => ({ cpu: 1, memory: { used: 1024 * 1024, total: 2 * 1024 * 1024 }, tmuxSessions: fx.count }),
}));
vi.mock('@/hooks/use-config-store', () => ({ default: (select: (s: { systemResourcesEnabled: boolean }) => unknown) => select({ systemResourcesEnabled: true }) }));

describe('the status bar session count', () => {
  it('shows the count, 0 for a known empty list, or a dash when it is unknown', async () => {
    const { default: SystemResources } = await import('@/components/layout/system-resources');
    fx.count = 3;
    expect(renderToStaticMarkup(createElement(SystemResources))).toContain('TMUX 3');
    fx.count = 0;
    expect(renderToStaticMarkup(createElement(SystemResources))).toContain('TMUX 0');
    fx.count = null;
    expect(renderToStaticMarkup(createElement(SystemResources))).toContain('TMUX —');
  });
});
