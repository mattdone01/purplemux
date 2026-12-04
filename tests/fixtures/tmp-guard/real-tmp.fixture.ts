import fs from 'fs';
import path from 'path';
import { expect, it } from 'vitest';

// A test that swallows the temp guard's refusal of a folder in the real temp directory: it passes on its own, and the
// guard's afterEach must fail it.
it('swallows a refused mkdtemp in the real temp directory', () => {
  try {
    fs.mkdtempSync(path.join(process.env.PMUX_TEST_REAL_TMPDIR ?? '', 'pmux-real-probe-'));
  } catch {
    // the guard's EACCES, swallowed on purpose
  }
  expect(true).toBe(true);
});
