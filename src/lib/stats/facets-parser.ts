import path from 'path';
import type { IFacetEntry, TPeriod } from '@/types/stats';
import { isWithinPeriod } from './period-filter';
import { agentHome } from '@/lib/homes';
import { agentDirEntries, agentFileSource, agentStat } from '@/lib/path-validation';
import { readTranscript, settleTranscriptReads, transcriptText, type TTranscriptRead } from '@/lib/transcript-source';

const FACETS_DIR = path.join(agentHome(), '.claude', 'usage-data', 'facets');

const parseSingleFacet = (raw: Record<string, unknown>, sessionId: string): IFacetEntry => ({
  sessionId,
  outcome: String(raw.outcome ?? ''),
  sessionType: String(raw.session_type ?? ''),
  goalCategories: typeof raw.goal_categories === 'object' && raw.goal_categories !== null
    ? Object.fromEntries(
        Object.entries(raw.goal_categories as Record<string, unknown>).map(([k, v]) => [k, Number(v ?? 0)]),
      )
    : {},
  satisfaction: typeof raw.user_satisfaction_counts === 'object' && raw.user_satisfaction_counts !== null
    ? Object.fromEntries(
        Object.entries(raw.user_satisfaction_counts as Record<string, unknown>).map(([k, v]) => [k, Number(v ?? 0)]),
      )
    : {},
  helpfulness: String(raw.claude_helpfulness ?? ''),
  summary: String(raw.brief_summary ?? ''),
});

const runWithConcurrency = async <T>(
  tasks: (() => Promise<T>)[],
  limit: number,
): Promise<T[]> => {
  const results: T[] = [];
  let index = 0;

  const run = async () => {
    while (index < tasks.length) {
      const i = index++;
      results[i] = await tasks[i]();
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => run()));
  return results;
};

/**
 * One facet file, read through the agent side (S5b2-2d): absent when it went after the listing; unreadable when the side
 * cannot stat or read it. A file that does not parse as a facet is skipped, as before: that is its content, not a read.
 */
const readFacet = async (file: string, period: TPeriod): Promise<TTranscriptRead<IFacetEntry | null>> => {
  const filePath = path.join(FACETS_DIR, file);
  let stat: Awaited<ReturnType<typeof agentStat>>;
  try {
    stat = await agentStat(filePath);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return { kind: 'unreadable', code: typeof code === 'string' && code !== '' ? code : 'unreadable' };
  }
  if (stat === null) return { kind: 'absent' };
  // A folder (or another non-file) named *.json is no facet: skipped, as the fs read skipped it (#177 r1).
  if (stat.kind !== 'file') return { kind: 'read', value: null };
  if (!isWithinPeriod(new Date(stat.mtimeMs), period)) return { kind: 'read', value: null };

  const read = await readTranscript(agentFileSource(filePath, { home: true }), transcriptText);
  if (read.kind !== 'read') return read;
  try {
    const raw = JSON.parse(read.value) as Record<string, unknown>;
    return { kind: 'read', value: parseSingleFacet(raw, String(raw.session_id ?? file.replace('.json', ''))) };
  } catch {
    return { kind: 'read', value: null };
  }
};

/**
 * The facets of `period`, listed and read by the agent side (S5b2-2d). An absent facets folder has none. A listing, a
 * stat or a read the side cannot make rejects (a TranscriptsUnreadableError, or the listing's own error): the route
 * never shows a part of the facets, or none, as the whole.
 */
export const parseAllFacets = async (period: TPeriod): Promise<IFacetEntry[]> => {
  const files = (await agentDirEntries(FACETS_DIR)).map((entry) => entry.name).filter((name) => name.endsWith('.json'));
  const reads = await runWithConcurrency(files.map((file) => () => readFacet(file, period)), 20);
  return settleTranscriptReads(reads).filter((entry): entry is IFacetEntry => entry !== null);
};

export const aggregateFacets = (facets: IFacetEntry[]): {
  categoryDistribution: Record<string, number>;
  outcomeDistribution: Record<string, number>;
} => {
  const categoryDistribution: Record<string, number> = {};
  const outcomeDistribution: Record<string, number> = {};

  for (const facet of facets) {
    for (const [category, count] of Object.entries(facet.goalCategories)) {
      categoryDistribution[category] = (categoryDistribution[category] ?? 0) + count;
    }

    if (facet.outcome) {
      outcomeDistribution[facet.outcome] = (outcomeDistribution[facet.outcome] ?? 0) + 1;
    }
  }

  return { categoryDistribution, outcomeDistribution };
};
