import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { expect, it } from 'vitest';

// A test that leaves what it made in os.tmpdir(), as many suite tests do: a folder, a file in it, and a folder that a
// child process made with mktemp. The run removes them all with its run folder.
it('leaves a folder, a file and a child mktemp folder in os.tmpdir()', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-left-'));
  fs.writeFileSync(path.join(dir, 'x'), 'x');
  const child = execFileSync('mktemp', ['-d'], { encoding: 'utf-8' }).trim();
  expect(path.dirname(dir)).toBe(process.env.PMUX_TEST_RUN_TMPDIR);
  expect(path.dirname(child)).toBe(process.env.PMUX_TEST_RUN_TMPDIR);
});
