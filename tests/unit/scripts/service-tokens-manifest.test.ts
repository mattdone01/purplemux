import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { SERVICE_NAME_RE, SERVICE_ROUTE_IDS } from '@/lib/service-token';

// The service-token manifest the installer issues from (token scoping, S6): every row a valid name, routes from the
// catalogue, and the token file the consumer reads.

const MANIFEST = path.join(__dirname, '..', '..', '..', 'scripts', 'service-user', 'service-tokens.tsv');

const rows = (): string[][] => fs.readFileSync(MANIFEST, 'utf-8').split('\n')
  .filter((line) => line.trim() && !line.startsWith('#'))
  .map((line) => line.split('\t'));

describe('scripts/service-user/service-tokens.tsv', () => {
  it('has four tab-separated columns in every row, and one row per name', () => {
    const all = rows();
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((r) => r.length !== 4 || r.some((cell) => !cell.trim()))).toEqual([]);
    const names = all.map((r) => r[0]);
    expect(new Set(names).size).toBe(names.length);
  });

  it('names each token by the service-name rule, and its file svc-<name>.token under ~/.config/purplemux', () => {
    for (const [name, , file] of rows()) {
      expect({ name, ok: SERVICE_NAME_RE.test(name) }).toEqual({ name, ok: true });
      expect(file).toBe(`~/.config/purplemux/svc-${name}.token`);
    }
  });

  it('lists only catalogue routes, each once, and at least one', () => {
    for (const [name, routes] of rows()) {
      const ids = routes.split(',');
      expect({ name, unknown: ids.filter((id) => !(SERVICE_ROUTE_IDS as readonly string[]).includes(id)) }).toEqual({ name, unknown: [] });
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it('gives the standup write and the note send only to the rows that make them', () => {
    const writers = (id: string) => rows().filter(([, routes]) => routes.split(',').includes(id)).map(([name]) => name).sort();
    expect(writers('standup-report')).toEqual(['status-push']);
    expect(writers('note-send')).toEqual(['host-alerts', 'runner-alarms']);
  });
});
