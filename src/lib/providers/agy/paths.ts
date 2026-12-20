import path from 'path';
import { agentHome } from '@/lib/homes';

export const GEMINI_DIR = path.join(agentHome(), '.gemini');
export const AGY_APP_DATA_DIR = path.join(GEMINI_DIR, 'antigravity-cli');
export const AGY_GLOBAL_CONFIG_DIR = path.join(GEMINI_DIR, 'config');
export const AGY_HOOKS_CONFIG_PATH = path.join(AGY_GLOBAL_CONFIG_DIR, 'hooks.json');

/** agy 1.6 writes the unified token; earlier releases wrote the legacy name. */
export const AGY_UNIFIED_AUTH_TOKEN_PATH = path.join(AGY_APP_DATA_DIR, 'antigravity-oauth-token-unified');
export const AGY_LEGACY_AUTH_TOKEN_PATH = path.join(AGY_APP_DATA_DIR, 'antigravity-oauth-token');
export const AGY_AUTH_TOKEN_PATHS = [AGY_UNIFIED_AUTH_TOKEN_PATH, AGY_LEGACY_AUTH_TOKEN_PATH] as const;
export const AGY_SUMMARIES_DB_PATH = path.join(AGY_APP_DATA_DIR, 'conversation_summaries.db');
export const AGY_BRAIN_DIR = path.join(AGY_APP_DATA_DIR, 'brain');
export const AGY_PRESENCE_DIR = path.join(AGY_APP_DATA_DIR, 'presence');

export const AGY_LOCAL_BIN_DIR = path.join(agentHome(), '.local', 'bin');
export const AGY_LOCAL_BIN_PATH = path.join(AGY_LOCAL_BIN_DIR, 'agy');

export const AGY_TRANSCRIPT_FILENAME = 'transcript.jsonl';
export const AGY_FULL_TRANSCRIPT_FILENAME = 'transcript_full.jsonl';

export const AGY_HOOK_SCRIPT_PATH = path.join(agentHome(), '.purplemux', 'agy-hook.sh');

export const agyTranscriptPath = (sessionId: string, brainDir: string = AGY_BRAIN_DIR): string =>
  path.join(brainDir, sessionId, '.system_generated', 'logs', AGY_TRANSCRIPT_FILENAME);

/** Sibling `transcript_full.jsonl` for a compact `transcript.jsonl` path, or null for any other path. */
export const agyFullTranscriptPathFor = (jsonlPath: string | null | undefined): string | null => {
  if (!jsonlPath) return null;
  const normalized = path.normalize(jsonlPath);
  if (path.basename(normalized) !== AGY_TRANSCRIPT_FILENAME) return null;
  return path.join(path.dirname(normalized), AGY_FULL_TRANSCRIPT_FILENAME);
};

/** Extract `<uuid>` from `.../brain/<uuid>/.system_generated/logs/transcript[_full].jsonl`. */
export const agySessionIdFromJsonlPath = (jsonlPath: string | null | undefined): string | null => {
  if (!jsonlPath) return null;
  const normalized = path.normalize(jsonlPath);
  const parts = normalized.split(path.sep);
  const logsIdx = parts.lastIndexOf('logs');
  if (logsIdx >= 2 && parts[logsIdx - 1] === '.system_generated') {
    const candidate = parts[logsIdx - 2];
    return candidate || null;
  }
  return null;
};
