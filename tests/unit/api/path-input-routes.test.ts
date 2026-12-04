import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

// S10 review r1 F9: no API route builds a file path from request input outside the confinement helpers. A route file
// that reads the request (query, body or headers) AND uses fs or path itself must be listed here with the helper that
// confines it; a listed file that no longer matches fails too, so the list stays exact. A route that hands the input to
// a lib function is judged by that function's own tests (tests/unit/lib/path-confinement-sites.test.ts).

const API_ROOT = path.join(__dirname, '..', '..', '..', 'src', 'pages', 'api');

const ALLOWED: Record<string, string> = {
  'cli/tabs/index.ts': 'cwd: checkCwd (any directory, by design); handoff: handoffRefusal (handoff-path.ts)',
  'cli/workspaces.ts': 'directories: absolute by design, the owner picks any directory (PR Decision 6)',
  'layout/file-content.ts': 'oldPath/newPath: sanitizeRepoPath, then agentFileSource within the repo top the agent side names (the session cwd when the top is the agents\' home or /), or for a link the agent side\'s realpath of its folder',
  'status/statusline.ts': 'project_dir: readProjectStatusLineCommand (each settings file read with a workspace directory as its rule root)',
};

const REQUEST_INPUT = /\breq\.(query|body|headers)\b/;
const FS_OR_PATH_IMPORT = /from '(fs|fs\/promises|path)'/;
// The agent side's reads of a path (path-validation.ts) count as file calls: a request's path reaches them too.
const PATH_OR_FILE_CALL = /\b(path\.(join|resolve)|join|resolve|readFile|readFileSync|createReadStream|open|stat|lstat|readdir|writeFile|mkdir|rm|unlink|access|existsSync|agentStat|agentPresence|agentDirEntries|agentFileSource)\s*\(/;
/** A path built straight from the request, in one expression: never allowed, listed or not. */
const DIRECT_BUILD = /\b(?:path\.)?(?:join|resolve)\([^)]*\breq\.(?:query|body|headers)\b/;

const routeFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });

describe('API routes that build a path from request input', () => {
  const files = routeFiles(API_ROOT).map((file) => ({ rel: path.relative(API_ROOT, file), text: fs.readFileSync(file, 'utf-8') }));

  it('reads the route tree', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('every route that reads the request and uses fs or path is listed with its confinement helper', () => {
    const matching = files
      .filter(({ text }) => REQUEST_INPUT.test(text) && FS_OR_PATH_IMPORT.test(text) && PATH_OR_FILE_CALL.test(text))
      .map(({ rel }) => rel)
      .sort();
    expect(matching).toEqual(Object.keys(ALLOWED).sort());
  });

  it('no route joins or resolves a path straight from the request', () => {
    expect(files.filter(({ text }) => DIRECT_BUILD.test(text)).map(({ rel }) => rel)).toEqual([]);
  });
});
