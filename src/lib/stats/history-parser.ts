import path from 'path';
import dayjs from 'dayjs';
import type { IHistoryResponse, TPeriod } from '@/types/stats';
import { isWithinPeriod } from './period-filter';
import { parseCodexHistory } from './jsonl-parser-codex';
import { agentHome } from '@/lib/homes';
import { agentFileSource } from '@/lib/path-validation';
import { readTranscript, settleTranscriptReads, transcriptLines } from '@/lib/transcript-source';

/** The agents' prompt history: not a transcript, so it is read under its own exact-file rule (S5b2-2c). */
const historyPath = (): string => path.join(agentHome(), '.claude', 'history.jsonl');

interface IRawHistoryEntry {
  display: string;
  timestamp: number;
  project: string;
  sessionId: string;
}

const LENGTH_BUCKETS = [
  { label: '≤50', max: 50 },
  { label: '51–200', max: 200 },
  { label: '201–500', max: 500 },
  { label: '501–1000', max: 1000 },
  { label: '1000+', max: Infinity },
];

const extractCommand = (display: string): string | null => {
  const trimmed = display.trim();
  if (trimmed.startsWith('/')) {
    const cmd = trimmed.split(/\s/)[0];
    return cmd;
  }
  return null;
};

export const parseHistory = async (period: TPeriod, limit: number = 10): Promise<IHistoryResponse> => {
  const commandCounts = new Map<string, number>();
  const lengthCounts = new Map<string, number>();
  const hourCounts: Record<string, number> = {};
  let totalEntries = 0;

  for (const bucket of LENGTH_BUCKETS) {
    lengthCounts.set(bucket.label, 0);
  }

  const addEntry = (display: string, timestamp: number) => {
    totalEntries++;

    const command = extractCommand(display);
    if (command) {
      commandCounts.set(command, (commandCounts.get(command) ?? 0) + 1);
    }

    const len = display.length;
    for (const bucket of LENGTH_BUCKETS) {
      if (len <= bucket.max) {
        lengthCounts.set(bucket.label, (lengthCounts.get(bucket.label) ?? 0) + 1);
        break;
      }
    }

    const hour = String(dayjs(timestamp).hour());
    hourCounts[hour] = (hourCounts[hour] ?? 0) + 1;
  };

  // An absent history file is no history; an unreadable one rejects (S5b2-2c consult ruling), never an empty history.
  settleTranscriptReads([await readTranscript(agentFileSource(historyPath(), { home: true }), async (source) => {
    for await (const line of transcriptLines(source)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Partial<IRawHistoryEntry>;
        const timestamp = Number(entry.timestamp ?? 0);
        if (!timestamp) continue;

        if (!isWithinPeriod(new Date(timestamp), period)) continue;

        const display = String(entry.display ?? '');
        addEntry(display, timestamp);
      } catch {
        // skip malformed lines
      }
    }
  })]);

  const codexHistory = await parseCodexHistory(period);
  for (const entry of codexHistory) {
    addEntry(entry.text, entry.timestamp);
  }

  const topCommands = Array.from(commandCounts.entries())
    .map(([command, count]) => ({ command, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);

  const inputLengthDistribution = LENGTH_BUCKETS.map((bucket) => ({
    bucket: bucket.label,
    count: lengthCounts.get(bucket.label) ?? 0,
  }));

  return {
    topCommands,
    inputLengthDistribution,
    hourlyPattern: hourCounts,
    totalEntries,
  };
};
