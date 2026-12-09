import fs from 'fs/promises';
import path from 'path';
import { createLogger } from '@/lib/logger';
import { AGY_HOOKS_CONFIG_PATH } from '@/lib/providers/agy/paths';

const log = createLogger('agy-hooks');

export const AGY_HOOK_NAMESPACE = 'purplemux';
const OBSERVE_TIMEOUT_SEC = 3;

export const AGY_TOOL_MATCHER =
  'run_command|write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|create_file|delete_file|bash|edit|write';

export interface IAgyHookCommand {
  type: 'command';
  command: string;
  timeout: number;
}

export interface IAgyHookMatcherGroup {
  matcher: string;
  hooks: IAgyHookCommand[];
}

export interface IAgyHookSpec {
  SessionStart: IAgyHookCommand[];
  PreInvocation: IAgyHookCommand[];
  PostToolUse: IAgyHookMatcherGroup[];
  Stop: IAgyHookCommand[];
}

const command = (scriptPath: string): IAgyHookCommand => ({
  type: 'command',
  command: `sh "${scriptPath}"`,
  timeout: OBSERVE_TIMEOUT_SEC,
});

/**
 * Antigravity's `~/.gemini/config/hooks.json` groups named hook suites at the top level.
 * `SessionStart`, `PreInvocation` and `Stop` take flat command arrays; `PostToolUse` takes
 * `{ matcher, hooks }` groups (`agy-customizations/docs/hooks.md`).
 */
export const buildAgyHookSpec = (scriptPath: string): IAgyHookSpec => {
  const cmd = command(scriptPath);
  return {
    SessionStart: [cmd],
    PreInvocation: [cmd],
    PostToolUse: [{ matcher: AGY_TOOL_MATCHER, hooks: [cmd] }],
    Stop: [cmd],
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const ensureAgyHookFile = async (
  scriptPath: string,
  configPath: string = AGY_HOOKS_CONFIG_PATH,
): Promise<boolean> => {
  const dir = path.dirname(configPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const raw = await fs.readFile(configPath, 'utf-8').catch(() => null);
  let base: Record<string, unknown> = {};
  if (raw !== null && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed)) base = { ...parsed };
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : err, configPath }, 'existing agy hooks.json unreadable, replacing');
    }
  }

  base[AGY_HOOK_NAMESPACE] = buildAgyHookSpec(scriptPath);
  const content = `${JSON.stringify(base, null, 2)}\n`;
  if (raw === content) return false;

  const tmp = path.join(dir, `.hooks.json.${process.pid}.tmp`);
  try {
    await fs.writeFile(tmp, content, { mode: 0o600 });
    await fs.rename(tmp, configPath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return true;
};
