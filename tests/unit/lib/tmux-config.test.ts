import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';


// #202 r2 (1): the reads take an empty list as no answer, because the server ends with its last session. With exit-empty
// off and no sessions, every read would stay unknown, and no boot would create a session.
describe('the shipped tmux.conf', () => {
  it('ends the server with its last session (exit-empty on), and nothing turns it off', () => {
    const conf = fs.readFileSync(path.resolve(__dirname, '../../../src/config/tmux.conf'), 'utf8');
    const lines = conf.split('\n').map((line) => line.trim()).filter((line) => /\bexit-empty\b/.test(line) && !line.startsWith('#'));
    expect(lines).toEqual(['set -g exit-empty on']);
  });
});
