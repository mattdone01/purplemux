import fs from 'fs/promises';

/**
 * Removes a test's temporary HOME. A store write the test did not await (a coalesced save, a layout write) can land
 * in it while the recursive remove runs, which fails with ENOTEMPTY under the full parallel suite. Node's `fs.rm`
 * retries ENOTEMPTY (and EBUSY, EPERM) with `maxRetries`: the remove waits for the late write, then removes it too.
 */
export const removeTempHome = (dir: string): Promise<void> =>
  fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
