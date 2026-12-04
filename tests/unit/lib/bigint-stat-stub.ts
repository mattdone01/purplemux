import type { BigIntStats } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import { vi } from 'vitest';

/**
 * Runs `body` while every bigint stat of an opened file (FileHandle.stat({ bigint: true })) gives the facts `change`
 * returns: a file this host cannot make, such as a sparse file of 10 PiB or an inode number at 2^63. A plain stat is
 * unchanged. The stub ends when `body` settles.
 */
export const withBigintStat = async <T>(
  change: (st: BigIntStats) => Partial<Pick<BigIntStats, 'size' | 'dev' | 'ino' | 'birthtimeNs' | 'ctimeNs'>>,
  body: () => Promise<T>,
): Promise<T> => {
  const probe = await fs.open(os.tmpdir());
  const proto = Object.getPrototypeOf(probe) as { stat: (options?: { bigint?: boolean }) => Promise<unknown> };
  await probe.close();
  const original = proto.stat;
  const spy = vi.spyOn(proto, 'stat').mockImplementation(async function stub(this: unknown, options?: { bigint?: boolean }) {
    const st = await original.call(this, options);
    return options?.bigint ? Object.assign(st as BigIntStats, change(st as BigIntStats)) : st;
  });
  try {
    return await body();
  } finally {
    spy.mockRestore();
  }
};
