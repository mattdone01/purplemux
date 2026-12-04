import { afterEach, describe, expect, it, vi } from 'vitest';

// later_reap_protected_set: the descendant walk answers null when a list of children could not be read. A part of the
// tree is never the tree: a reap would take a process it missed for none, and the protected set would miss one.

const children = vi.hoisted(() => ({ of: new Map<number, number[] | null>() }));

vi.mock('@/lib/process-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/process-utils')>()),
  readChildPids: vi.fn(async (pid: number) => (children.of.has(pid) ? children.of.get(pid)! : [])),
}));

const { getDescendantPids, getListeningPorts } = await import('@/lib/tmux');

afterEach(() => { children.of.clear(); });

describe('getDescendantPids', () => {
  it('walks every level: children, grandchildren and below', async () => {
    children.of = new Map([[500, [501, 502]], [501, [503]], [503, [504]]]);
    expect((await getDescendantPids(500))?.sort()).toEqual([501, 502, 503, 504]);
  });

  it('a process with no children has none: an empty list, not null', async () => {
    expect(await getDescendantPids(500)).toEqual([]);
  });

  it.each([500, 501, 503])('a list of children that could not be read (of %i) makes the whole walk null', async (unread) => {
    children.of = new Map<number, number[] | null>([[500, [501, 502]], [501, [503]], [503, []]]);
    children.of.set(unread, null);
    expect(await getDescendantPids(500)).toBeNull();
  });

  it('a pid named twice is walked once', async () => {
    children.of = new Map([[500, [501]], [501, [500, 502]]]);
    expect((await getDescendantPids(500))?.sort()).toEqual([501, 502]);
  });
});

describe('getListeningPorts', () => {
  it('a walk that could not be read shows no ports: the terminal status is a display, and the next poll reads again', async () => {
    children.of = new Map([[500, null]]);
    expect(await getListeningPorts(500)).toEqual([]);
  });
});
