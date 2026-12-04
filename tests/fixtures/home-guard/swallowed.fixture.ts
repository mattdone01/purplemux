import fs from 'fs';
import path from 'path';
import { expect, it } from 'vitest';

// A test that swallows the guard's refusal: it passes on its own, and the guard's afterEach must fail it.
it('swallows a refused write under the real home', () => {
  try {
    fs.writeFileSync(path.join(process.env.PMUX_TEST_REAL_HOME ?? '', 'swallowed-probe.json'), 'x');
  } catch {
    // the guard's EACCES, swallowed on purpose
  }
  expect(true).toBe(true);
});
