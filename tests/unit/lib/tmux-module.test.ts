import { describe, expect, it } from 'vitest';
import { isTmuxModule, resolveSpecifier } from './tmux-module';

describe('isTmuxModule: a specifier resolved against the importing file (#163 r1 N2)', () => {
  it('the alias, from anywhere', () => {
    expect(isTmuxModule('src/lib/layout-store.ts', '@/lib/tmux')).toBe(true);
    expect(isTmuxModule('src/pages/api/tmux/info.ts', '@/lib/tmux')).toBe(true);
    expect(isTmuxModule('src/x.ts', '@/lib/tmux.ts')).toBe(true);
  });

  it('a relative path, only where it reaches src/lib/tmux.ts', () => {
    expect(isTmuxModule('src/lib/terminal-server.ts', './tmux')).toBe(true);
    expect(isTmuxModule('src/pages/index.ts', '../lib/tmux')).toBe(true);
    expect(isTmuxModule('src/pages/api/tmux/info.ts', '../../../lib/tmux')).toBe(true);
    expect(isTmuxModule('src/lib/providers/codex/x.ts', '../../tmux')).toBe(true);
    expect(isTmuxModule('src/lib/x.ts', './tmux.js')).toBe(true);
  });

  it('a path that names another file is not tmux', () => {
    expect(isTmuxModule('src/pages/index.ts', './tmux')).toBe(false);
    expect(isTmuxModule('src/lib/providers/x.ts', './tmux')).toBe(false);
    expect(isTmuxModule('src/pages/api/tmux/info.ts', '../lib/tmux')).toBe(false);
    expect(isTmuxModule('src/lib/x.ts', './tmux-config')).toBe(false);
    expect(isTmuxModule('src/lib/x.ts', '@/lib/tmux/index')).toBe(false);
    expect(isTmuxModule('src/x.ts', '@/lib/tmux-session')).toBe(false);
  });

  it('a package name is never a path', () => {
    expect(resolveSpecifier('src/lib/x.ts', 'tmux')).toBeNull();
    expect(isTmuxModule('src/lib/x.ts', 'tmux')).toBe(false);
    expect(isTmuxModule('src/lib/x.ts', 'lib/tmux')).toBe(false);
  });
});
