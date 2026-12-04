import fs from 'fs';
import { afterAll, expect, it } from 'vitest';

// A refused call outside any test: this file's afterAll runs before the guard's, so only the guard's afterAll can fail
// the file for it.
afterAll(() => {
  try {
    fs.readdirSync(process.env.PMUX_TEST_REAL_HOME ?? '');
  } catch {
    // the guard's EACCES, swallowed on purpose
  }
});

it('passes on its own', () => {
  expect(1).toBe(1);
});
