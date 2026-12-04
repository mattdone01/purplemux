import { afterEach, describe, expect, it, vi } from 'vitest';

// S2 r1 F2: the startup snapshot keeps no credential name, and the copy this process passes on is always written from
// the cleaned snapshot, even when the copy it inherited carried one. Every value is invented.

const saved = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

const load = async () => {
  vi.resetModules();
  return (await import('@/lib/pristine-env')).PRISTINE_ENV;
};

describe('the startup snapshot and its inherited copy', () => {
  it('an inherited copy with credential names is rewritten clean, and loading it again changes nothing', async () => {
    process.env.__PMUX_PRISTINE_ENV = JSON.stringify({
      HOME: '/home/invented', SHELL: '/bin/sh', NEXTAUTH_SECRET: 'invented-a', AUTH_PASSWORD: 'invented-b', INIT_PASSWORD: 'invented-c',
      PMUX_TOKEN: 'invented-d', PMUX_TAB_TOKEN: 'invented-e', PMUX_TAB_ID: 'tab-invented',
    });
    const pristine = await load();
    expect(pristine).toEqual({ HOME: '/home/invented', SHELL: '/bin/sh' });
    const written = process.env.__PMUX_PRISTINE_ENV!;
    expect(JSON.parse(written)).toEqual({ HOME: '/home/invented', SHELL: '/bin/sh' });
    for (const value of ['invented-a', 'invented-b', 'invented-c', 'invented-d', 'invented-e']) expect(written).not.toContain(value);
    await load();
    expect(process.env.__PMUX_PRISTINE_ENV).toBe(written);
  });

  it('with no inherited copy, the snapshot is this environment without the credential names', async () => {
    delete process.env.__PMUX_PRISTINE_ENV;
    process.env.NEXTAUTH_SECRET = 'invented-f';
    process.env.S2_INVENTED_KEEP = 'kept';
    const pristine = await load();
    expect(pristine).not.toHaveProperty('NEXTAUTH_SECRET');
    expect(pristine.S2_INVENTED_KEEP).toBe('kept');
    expect(process.env.__PMUX_PRISTINE_ENV).not.toContain('invented-f');
  });
});
