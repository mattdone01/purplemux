import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { SERVICE_NAME_RE, SERVICE_ROUTE_IDS, WORKSPACE_BOUND_ROUTES, type TServiceRouteId } from '@/lib/service-token';

// The example service-token manifest (token scoping): its row has the five columns a deployment's own manifest uses,
// a valid name, catalogue routes, and the token file the consumer reads.

const MANIFEST = path.join(__dirname, '..', '..', '..', 'scripts', 'service-user', 'service-tokens.example.tsv');

const rows = (): string[][] => fs.readFileSync(MANIFEST, 'utf-8').split('\n')
  .filter((line) => line.trim() && !line.startsWith('#'))
  .map((line) => line.split('\t'));

describe('scripts/service-user/service-tokens.example.tsv', () => {
  it('holds one example row of five tab-separated columns', () => {
    const all = rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toHaveLength(5);
    expect(all[0].every((cell) => cell.trim())).toBe(true);
  });

  it('names the token by the service-name rule, and its file svc-<name>.token under ~/.config/purplemux', () => {
    const [[name, , , file]] = rows();
    expect(SERVICE_NAME_RE.test(name)).toBe(true);
    expect(file).toBe(`~/.config/purplemux/svc-${name}.token`);
  });

  it('lists only catalogue routes, each once, and names workspaces only with a bound route', () => {
    const [[, routes, workspaces]] = rows();
    const ids = routes.split(',');
    expect(ids.filter((id) => !(SERVICE_ROUTE_IDS as readonly string[]).includes(id))).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(workspaces === '-').toBe(!ids.some((id) => WORKSPACE_BOUND_ROUTES.has(id as TServiceRouteId)));
  });
});
