import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

// The ENOTEMPTY teardown flake (#150 and #151 CI): a status manager test removed its temporary HOME while a store write
// it had not awaited was still landing in it. Two rules hold it closed: a test awaits the manager's `shutdown()`, which
// settles once the hook floors and the turn-error holds are saved; and a temporary HOME is removed with retries
// (`removeTempHome`), which waits out a write that `shutdown()` does not own (a layout or binding-store save).

const LIB_TESTS = path.resolve(__dirname);

const testFiles = (filter: (name: string) => boolean): Array<{ name: string; text: string }> =>
  fs.readdirSync(LIB_TESTS)
    .filter((name) => name.endsWith('.test.ts') && name !== path.basename(__filename) && filter(name))
    .map((name) => ({ name, text: fs.readFileSync(path.join(LIB_TESTS, name), 'utf-8') }));

/** Each line in `text` that calls `shutdown()` with no await before it. */
const unawaitedShutdowns = (text: string): string[] =>
  text.split('\n').filter((line) => /\.shutdown\(\)/.test(line) && !/await\s[^;]*\.shutdown\(\)/.test(line) && !/^\s*(\/\/|\*)/.test(line));

/** Each recursive `fs.rm` in `text` with no `maxRetries`. */
const recursiveRemovesWithoutRetry = (text: string): string[] =>
  [...text.matchAll(/fs\.rm\([^;]*?\{[^}]*recursive:\s*true[^}]*\}\)/g)].map((match) => match[0]).filter((call) => !/maxRetries/.test(call));

describe('status manager test teardowns (ENOTEMPTY)', () => {
  it('every lib test awaits a status manager shutdown', () => {
    const found = testFiles(() => true).flatMap(({ name, text }) => unawaitedShutdowns(text).map((line) => `${name}: ${line.trim()}`));
    expect(found).toEqual([]);
  });

  it('every status manager test removes a temporary directory with retries', () => {
    const found = testFiles((name) => name.startsWith('status-manager-'))
      .flatMap(({ name, text }) => recursiveRemovesWithoutRetry(text).map((call) => `${name}: ${call}`));
    expect(found).toEqual([]);
  });

  it('removeTempHome itself removes with retries', () => {
    const helper = fs.readFileSync(path.join(LIB_TESTS, 'temp-home.ts'), 'utf-8');
    expect(helper).toMatch(/fs\.rm\([^;]*recursive:\s*true/);
    expect(recursiveRemovesWithoutRetry(helper)).toEqual([]);
  });

  it('the scans see what they look for', () => {
    expect(unawaitedShutdowns('    manager.shutdown();\n    await manager.shutdown();\n    // manager.shutdown();')).toEqual(['    manager.shutdown();']);
    expect(unawaitedShutdowns('  await g.__ptStatusManager?.shutdown();')).toEqual([]);
    expect(recursiveRemovesWithoutRetry("await fs.rm(dir, { recursive: true, force: true });")).toHaveLength(1);
    expect(recursiveRemovesWithoutRetry("await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });")).toEqual([]);
    expect(recursiveRemovesWithoutRetry("await fs.rm(file, { force: true });")).toEqual([]);
  });
});
