import fs from 'node:fs';
import path from 'node:path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { describe, expect, it } from 'vitest';

// The proxy leaves every route under api/cli/ to its own check (tests/unit/api/static-matcher.test.ts). So each handler
// there must refuse a call that carries no token and no session cookie: a new route with no check fails here.
//
// A refusal is 401 or 403. A method that the handler does not take may answer 405, and an input that it does not take
// may answer 400 before the check; both end the call. Any other answer means that the call got past the check. From each
// address, at least one call must reach the check and be refused. If a handler refuses every input below with 400, add the
// field that it needs to one of the INPUTS.
const CLI = path.resolve(__dirname, '../../../src/pages/api/cli');
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
// The same host as the server, and another one: a handler that trusts the same host still needs a token.
const ADDRESSES = ['127.0.0.1', '192.0.2.1'];
// A handler can take two forms of input, and a field can choose the form (codex/launch-args): each call is made with both.
const WORKSPACE = { workspace: 'ws-x', workspaceId: 'ws-x' };
const INPUTS = {
  workspace: WORKSPACE,
  launch: { ...WORKSPACE, tabId: 'x', sessionName: 'x', generation: 'x', launcherPid: 2, childPid: 3 },
};

const FILES = fs.readdirSync(CLI, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map((entry) => path.relative(CLI, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
  .sort();

/** `x` in each dynamic part of the file's route, as Next gives it in the query. */
const routeQuery = (file: string): Record<string, string | string[]> =>
  Object.fromEntries([...file.matchAll(/\[(\.\.\.)?([^\]]+)\]/g)].map(([, rest, name]) => [name, rest ? ['x'] : 'x']));

type THandler = (req: NextApiRequest, res: NextApiResponse) => unknown;

/** The status that the handler answers, or `no answer` when it ends without one. */
const answerOf = async (
  handler: THandler,
  file: string,
  method: string,
  remoteAddress: string,
  input: Record<string, unknown>,
): Promise<number | 'no answer'> => {
  let statusCode = 200;
  let ended = false;
  const res = {
    get statusCode() { return statusCode; },
    set statusCode(code: number) { statusCode = code; },
    status(code: number) { statusCode = code; return res; },
    json() { ended = true; return res; },
    send() { ended = true; return res; },
    end() { ended = true; return res; },
    write() { return true; },
    writeHead(code: number) { statusCode = code; return res; },
    setHeader() { return res; },
    getHeader() { return undefined; },
    removeHeader() { return res; },
    flushHeaders() { return undefined; },
    on() { return res; },
    once() { return res; },
    headersSent: false,
  } as unknown as NextApiResponse;
  const req = {
    method,
    url: `/api/cli/${file}`,
    headers: { host: 'localhost' },
    cookies: {},
    query: { ...input, ...routeQuery(file) },
    body: { ...input },
    socket: { remoteAddress },
    on() { return req; },
    once() { return req; },
  } as unknown as NextApiRequest;
  await handler(req, res);
  return ended ? statusCode : 'no answer';
};

describe('every handler under api/cli', () => {
  it('is found', () => {
    expect(FILES.length).toBeGreaterThan(100);
    expect(FILES).toEqual(expect.arrayContaining(['leases/check.ts', 'tabs/[tabId]/send.ts', 'codex/launch-confirm.ts']));
  });

  it.each(FILES)('%s refuses a call with no token', async (file) => {
    const { default: handler } = await import(`@/pages/api/cli/${file.replace(/\.tsx?$/, '')}`) as { default: THandler };
    const answers: Record<string, number | 'no answer'> = {};
    for (const [form, input] of Object.entries(INPUTS)) {
      for (const remoteAddress of ADDRESSES) {
        for (const method of METHODS) {
          answers[`${method} ${form} from ${remoteAddress}`] = await answerOf(handler, file, method, remoteAddress, input);
        }
      }
    }
    const passed = Object.entries(answers).filter(([, answer]) => ![400, 401, 403, 405].includes(answer as number));
    expect(passed, JSON.stringify(answers)).toEqual([]);
    for (const remoteAddress of ADDRESSES) {
      const refused = Object.entries(answers).filter(([call, answer]) => call.endsWith(` from ${remoteAddress}`) && (answer === 401 || answer === 403));
      expect(refused.length, `${remoteAddress}: ${JSON.stringify(answers)}`).toBeGreaterThan(0);
    }
  });
});
