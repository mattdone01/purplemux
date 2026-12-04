import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

// later_codex_nested_exec, the pin of (c): purplemux hands codex its hooks only as `-c hooks.<event>=...` flags on the
// root launch. Nothing writes them, or the hook script's path, into a config file that another codex reads, so a
// `codex exec` that the agent starts sends no hook on the default path. A new writer is a decision: it changes this table.

const ROOT = path.resolve(__dirname, '../../..');

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [full] : [];
  });

/** Every source file without its comment lines, by its path in the repository. */
const sources = (): [string, string][] =>
  [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'bin')), path.join(ROOT, 'server.ts')].map((file) => [
    path.relative(ROOT, file),
    fs.readFileSync(file, 'utf-8').split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n'),
  ]);

const namesBy = (pattern: RegExp): Record<string, number> =>
  Object.fromEntries(sources().map(([rel, code]) => [rel, (code.match(pattern) ?? []).length] as const).filter(([, n]) => n > 0));

describe('the codex hook reaches codex only as flags on the root launch (later_codex_nested_exec)', () => {
  it('the hook script is named only where it is written to its own folder, listed, and put in the flags', () => {
    expect(namesBy(/codex-hook\.sh|\bCODEX_HOOK_SCRIPT(_PATH)?\b/g)).toEqual({
      // writes the script into the server's hook folder, and exports its path
      'src/lib/hook-settings.ts': 5,
      // the script's text, and the list of scripts the runner installs
      'src/lib/hook-scripts.ts': 1,
      // the flag's command (ourEntry), and its import
      'src/lib/providers/codex/hook-config.ts': 2,
    });
  });

  it('the hook flags are built in hook-config.ts and used only as the root launch\'s arguments', () => {
    expect(namesBy(/\bbuildCodexHookFlags(String)?\b/g)).toEqual({
      'src/lib/providers/codex/hook-config.ts': 3,
      'src/lib/providers/codex/index.ts': 2,
    });
    const launch = sources().find(([rel]) => rel === 'src/lib/providers/codex/index.ts')![1];
    expect(launch).toMatch(/const \{ args: hookArgs \} = await buildCodexHookFlags\(\);/);
    expect(launch).toMatch(/parts\.push\(\.\.\.hookArgs\);/);
  });

  it('the one module that names the codex config file only reads it', () => {
    const named = sources().filter(([, code]) => /\.codex['"`]?\s*,\s*['"`]config\.toml|\.codex\/config\.toml/.test(code)).map(([rel]) => rel);
    expect(named.sort()).toEqual(['src/lib/codex-notifications.ts', 'src/lib/providers/codex/hook-config.ts']);
    for (const rel of named) {
      const code = sources().find(([file]) => file === rel)![1];
      expect(code, rel).not.toMatch(/\.(write|writeFile|appendFile|rename|copyFile|writeFileSync|appendFileSync)\s*\(|writeScriptAtomic/);
    }
  });
});
