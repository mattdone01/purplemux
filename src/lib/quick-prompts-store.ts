import fs from 'fs/promises';
import path from 'path';
import { serverHome } from '@/lib/homes';

interface IQuickPrompt {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
}

interface IQuickPromptsFile {
  custom: IQuickPrompt[];
  disabledBuiltinIds: string[];
  order: string[];
}

interface IQuickPromptsData {
  builtins: IQuickPrompt[];
  custom: IQuickPrompt[];
  order: string[];
}

const BASE_DIR = path.join(serverHome(), '.purplemux');
const FILE_PATH = path.join(BASE_DIR, 'quick-prompts.json');

const BUILTIN_PROMPTS: IQuickPrompt[] = [
  { id: 'builtin-commit', name: 'Commit', prompt: '/commit-commands:commit', enabled: true },
  { id: 'builtin-simplify', name: 'Simplify', prompt: '/simplify', enabled: true },
];

const migrateFromFlatArray = (arr: IQuickPrompt[]): IQuickPromptsFile => {
  const builtinIds = new Set(BUILTIN_PROMPTS.map((b) => b.id));
  const disabledBuiltinIds = arr
    .filter((p) => builtinIds.has(p.id) && !p.enabled)
    .map((p) => p.id);
  const custom = arr.filter((p) => !builtinIds.has(p.id));
  return { custom, disabledBuiltinIds, order: [] };
};

const readQuickPrompts = async (): Promise<IQuickPromptsData> => {
  try {
    const raw = await fs.readFile(FILE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);

    // Migrate from legacy flat array format
    if (Array.isArray(parsed)) {
      const migrated = migrateFromFlatArray(parsed);
      await writeQuickPrompts(migrated);
      return buildData(migrated);
    }

    return buildData(parsed as IQuickPromptsFile);
  } catch {
    return buildData({ custom: [], disabledBuiltinIds: [], order: [] });
  }
};

const buildData = (file: IQuickPromptsFile): IQuickPromptsData => {
  const disabledSet = new Set(file.disabledBuiltinIds ?? []);
  const builtins = BUILTIN_PROMPTS.map((b) => ({
    ...b,
    enabled: !disabledSet.has(b.id),
  }));
  const custom = (file.custom ?? []).map((c) => ({ ...c }));
  const order = file.order ?? [];
  return { builtins, custom, order };
};

const writeQuickPrompts = async (data: IQuickPromptsFile): Promise<void> => {
  await fs.mkdir(BASE_DIR, { recursive: true });
  await fs.writeFile(FILE_PATH, JSON.stringify(data, null, 2), { mode: 0o600 });
};

/** One saved prompt as `readSavedQuickPrompt` finds it: absent, unreadable (with why), or its raw entry. */
type TSavedQuickPromptRead =
  | { kind: 'absent' }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'found'; entry: Record<string, unknown> };

/**
 * One saved (custom) prompt by name, read strictly (token scoping, S6c: the status push's read). Unlike
 * `readQuickPrompts` it never reads a damaged file as empty and never rewrites the file: no file or no such name is
 * absent; a file that does not read or parse, or that holds no list of saved prompts (a legacy flat array included,
 * which only the web view migrates), is unreadable.
 */
const readSavedQuickPrompt = async (name: string): Promise<TSavedQuickPromptRead> => {
  let saved: unknown;
  try {
    saved = JSON.parse(await fs.readFile(FILE_PATH, 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'unreadable', reason: `the quick prompts do not read (${(err as Error).name})` };
  }
  const custom = saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as { custom?: unknown }).custom : undefined;
  if (!Array.isArray(custom)) return { kind: 'unreadable', reason: 'the quick prompts file holds no list of saved prompts' };
  const entry = custom.find((c): c is Record<string, unknown> => !!c && typeof c === 'object' && (c as { name?: unknown }).name === name);
  return entry ? { kind: 'found', entry } : { kind: 'absent' };
};

export { readQuickPrompts, readSavedQuickPrompt, writeQuickPrompts, BUILTIN_PROMPTS };
export type { IQuickPrompt, IQuickPromptsFile, IQuickPromptsData, TSavedQuickPromptRead };
