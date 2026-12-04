import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { agentSide } from '@/lib/agent-side';
import type { IAgentExecError } from '@/lib/agent-side/types';
import { getShellPath } from '@/lib/preflight';
import { getConfig, type TNoteSummaryProvider } from '@/lib/config-store';
import { collectJsonlFiles } from './stats-cache';
import type { IDailyReportDay } from '@/types/stats';
import { agentHome, serverHome } from '@/lib/homes';
import { agentDirEntries, agentStat, transcriptSource } from '@/lib/path-validation';
import {
  readTranscript, settleTranscriptReads, transcriptLines, type ITranscriptSource, type TTranscriptRead,
} from '@/lib/transcript-source';

export const CACHE_DIR = path.join(serverHome(), '.purplemux', 'stats', 'daily-reports');
/** The Codex sessions folder, from the agent home as it is now. */
const codexSessionsRoot = (): string => path.join(agentHome(), '.codex', 'sessions');

// --- Cache read/write ---

export const readAllCachedReports = async (): Promise<Record<string, IDailyReportDay>> => {
  const result: Record<string, IDailyReportDay> = {};
  try {
    const files = await fs.readdir(CACHE_DIR);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const content = await fs.readFile(path.join(CACHE_DIR, file), 'utf-8');
        const data = JSON.parse(content) as IDailyReportDay;
        if (data.date && data.brief) {
          result[data.date] = data;
        }
      } catch {
        // skip malformed files
      }
    }
  } catch {
    // directory doesn't exist yet
  }
  return result;
};

const writeCachedReport = async (report: IDailyReportDay): Promise<void> => {
  await fs.mkdir(CACHE_DIR, { recursive: true });
  await fs.writeFile(
    path.join(CACHE_DIR, `${report.date}.json`),
    JSON.stringify(report, null, 2),
    'utf-8',
  );
};

// --- Session data extraction ---

interface ISessionData {
  provider: TNoteSummaryProvider;
  project: string;
  start: string;
  msgCount: number;
  toolCount: number;
  firstMessage: string;
}

export const shortenCwd = (cwd: string): string => {
  const home = agentHome();
  const rel = cwd.startsWith(home) ? cwd.slice(home.length + 1) : cwd;
  return rel
    .replace(/^Workspace\/github\.com\//g, '')
    .replace(/^Workspace\/gitlab\.kolonfnc\.com\//g, 'gitlab/')
    .replace(/^Documents\//g, 'docs/')
    .replace(/^Downloads/g, 'Downloads');
};

/**
 * Each transcript's session for `targetDate`, every file read in full through its source (S5b2-2c consult ruling): a
 * file gone after the listing drops out; an unreadable file rejects, so no report is built or cached from a part.
 */
const sessionsOf = async (
  files: string[], read: (source: ITranscriptSource) => Promise<ISessionData | null>,
): Promise<ISessionData[]> => {
  const reads: TTranscriptRead<ISessionData | null>[] = [];
  for (const filePath of files) reads.push(await readTranscript(transcriptSource(filePath), read));
  return settleTranscriptReads(reads).filter((session): session is ISessionData => session !== null);
};

const extractSessionsForDate = async (targetDate: string): Promise<ISessionData[]> => {
  const sessions = await sessionsOf(await collectJsonlFiles(), (source) => claudeSessionOf(source, targetDate));
  sessions.sort((a, b) => Number(a.start) - Number(b.start));
  return sessions;
};

const claudeSessionOf = async (source: ITranscriptSource, targetDate: string): Promise<ISessionData | null> => {
  const filePath = source.path;
  const userMessages: { time: string; text: string }[] = [];
  const timestamps: string[] = [];
  let toolCount = 0;
  let cwd = '';

  for await (const line of transcriptLines(source)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const ts = String(entry.timestamp ?? '');
      if (!ts.startsWith(targetDate)) continue;

      timestamps.push(ts);
      const type = String(entry.type ?? '');

      if (!cwd && typeof entry.cwd === 'string') {
        cwd = entry.cwd;
      }

      if (type === 'user') {
        const message = entry.message as Record<string, unknown> | undefined;
        if (!message) continue;
        const content = message.content;
        let text = '';

        if (typeof content === 'string') {
          text = content.slice(0, 300);
        } else if (Array.isArray(content)) {
          const texts: string[] = [];
          for (const c of content) {
            if (typeof c === 'object' && c !== null && (c as Record<string, unknown>).type === 'text') {
              texts.push(String((c as Record<string, unknown>).text ?? '').slice(0, 300));
            }
          }
          text = texts.join(' | ');
        }

        if (text.includes('<command-message>')) {
          const match = text.match(/<command-name>\/([^<]+)<\/command-name>/);
          text = `[Command: ${match ? match[1] : 'unknown'}]`;
        }
        if (text.includes('<local-command-caveat>') || text.includes('<task-notification>')) {
          continue;
        }
        if (text.trim()) {
          userMessages.push({ time: ts.slice(11, 16), text: text.slice(0, 200) });
        }
      }

      if (type === 'assistant') {
        const message = entry.message as Record<string, unknown> | undefined;
        if (!message) continue;
        const content = message.content as unknown[];
        if (Array.isArray(content)) {
          toolCount += content.filter(
            (c) => typeof c === 'object' && c !== null && (c as Record<string, unknown>).type === 'tool_use',
          ).length;
        }
      }
    } catch {
      // skip malformed lines
    }
  }

  if (timestamps.length > 0 && userMessages.length > 0) {
    const project = cwd ? shortenCwd(cwd) : path.basename(path.dirname(filePath));
    return {
      provider: 'claude',
      project,
      start: Math.min(...timestamps.map((t) => new Date(t).getTime())).toString(),
      msgCount: userMessages.length,
      toolCount,
      firstMessage: userMessages[0].text,
    };
  }
  return null;
};

/**
 * Every Codex transcript, listed by the agent side: an absent folder has none; any other listing failure rejects. A
 * link counts as what it leads to.
 */
const collectCodexJsonlFiles = async (dir = codexSessionsRoot()): Promise<string[]> => {
  const files: string[] = [];
  for (const entry of await agentDirEntries(dir)) {
    const entryPath = path.join(dir, entry.name);
    const kind = entry.kind === 'symlink' ? (await agentStat(entryPath))?.kind : entry.kind;
    if (kind === 'dir') {
      files.push(...await collectCodexJsonlFiles(entryPath));
    } else if (kind === 'file' && entry.name.endsWith('.jsonl')) {
      files.push(entryPath);
    }
  }
  return files;
};

const extractCodexSessionsForDate = async (targetDate: string): Promise<ISessionData[]> =>
  sessionsOf(await collectCodexJsonlFiles(), (source) => codexSessionOf(source, targetDate));

const codexSessionOf = async (source: ITranscriptSource, targetDate: string): Promise<ISessionData | null> => {
  const filePath = source.path;
  const userMessages: { time: string; text: string }[] = [];
  const timestamps: string[] = [];
  let toolCount = 0;
  let cwd = '';

  for await (const line of transcriptLines(source)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as {
        timestamp?: string;
        type?: string;
        payload?: {
          type?: string;
          cwd?: string;
          message?: string;
        };
      };
      const ts = String(entry.timestamp ?? '');
      if (!ts.startsWith(targetDate)) continue;
      timestamps.push(ts);

      if (entry.type === 'session_meta' && typeof entry.payload?.cwd === 'string') {
        cwd = entry.payload.cwd;
        continue;
      }

      if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
        const text = String(entry.payload.message ?? '').trim();
        if (text && !text.startsWith('<') && !text.startsWith('# AGENTS.md')) {
          userMessages.push({ time: ts.slice(11, 16), text: text.slice(0, 200) });
        }
        continue;
      }

      if (entry.type === 'response_item') {
        const itemType = entry.payload?.type;
        if (itemType === 'function_call' || itemType === 'custom_tool_call') {
          toolCount++;
        }
      }
    } catch {
      // skip malformed lines
    }
  }

  if (timestamps.length > 0 && userMessages.length > 0) {
    return {
      provider: 'codex',
      project: cwd ? shortenCwd(cwd) : path.basename(path.dirname(filePath)),
      start: Math.min(...timestamps.map((t) => new Date(t).getTime())).toString(),
      msgCount: userMessages.length,
      toolCount,
      firstMessage: userMessages[0].text,
    };
  }
  return null;
};

const extractAllSessionsForDate = async (targetDate: string): Promise<ISessionData[]> => {
  const [claudeSessions, codexSessions] = await Promise.all([
    extractSessionsForDate(targetDate),
    extractCodexSessionsForDate(targetDate),
  ]);
  return [...claudeSessions, ...codexSessions]
    .sort((a, b) => Number(a.start) - Number(b.start));
};

// --- CLI summary generation ---

const buildPromptData = (sessions: ISessionData[]): string => {
  return sessions
    .map((s) => {
      const time = new Date(Number(s.start)).toTimeString().slice(0, 5);
      return `[${time}] [${s.provider}] [${s.project}] msgs=${s.msgCount}, tools=${s.toolCount} | ${s.firstMessage}`;
    })
    .join('\n');
};

const callClaudeCli = async (input: string, systemPrompt: string): Promise<string> => {
  const resolvedPath = await getShellPath();
  try {
    const { stdout } = await agentSide().exec({
      file: 'claude',
      args: ['-p'],
      input: `${systemPrompt}\n\n${input}`,
      timeoutMs: 120_000,
      maxBuffer: 1024 * 1024,
      env: { PATH: resolvedPath },
    });
    return String(stdout).trim();
  } catch (error) {
    throw new Error(`claude -p failed: ${(error as Error).message}`);
  }
};

const callCodexCli = async (input: string, systemPrompt: string): Promise<string> => {
  const resolvedPath = await getShellPath();
  const prompt = `${systemPrompt}\n\n${input}`;
  const outputPath = path.join(
    os.tmpdir(),
    `purplemux-daily-report-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
  );
  try {
    const { stdout } = await agentSide().exec({
      file: 'codex',
      args: [
        'exec',
        '--skip-git-repo-check',
        '--ephemeral',
        '--sandbox',
        'read-only',
        '-c',
        'approval_policy="never"',
        '-o',
        outputPath,
        prompt,
      ],
      timeoutMs: 120_000,
      maxBuffer: 1024 * 1024,
      env: { PATH: resolvedPath },
    });
    const output = await fs.readFile(outputPath, 'utf-8').catch(() => String(stdout));
    return output.trim();
  } catch (error) {
    const stderr = String((error as IAgentExecError).stderr ?? '').trim();
    throw new Error(`codex exec failed: ${(error as Error).message}${stderr ? `: ${stderr}` : ''}`);
  } finally {
    await fs.unlink(outputPath).catch(() => {});
  }
};

const callSummaryCli = (
  provider: TNoteSummaryProvider,
  input: string,
  systemPrompt: string,
): Promise<string> =>
  provider === 'codex'
    ? callCodexCli(input, systemPrompt)
    : callClaudeCli(input, systemPrompt);

const LOCALE_LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  ko: 'Korean (한국어)',
  ja: 'Japanese (日本語)',
  'zh-CN': 'Simplified Chinese (简体中文)',
  'zh-TW': 'Traditional Chinese (繁體中文)',
  de: 'German (Deutsch)',
  es: 'Spanish (Español)',
  fr: 'French (Français)',
  'pt-BR': 'Brazilian Portuguese (Português do Brasil)',
  ru: 'Russian (Русский)',
  tr: 'Turkish (Türkçe)',
};

const resolveLanguageName = (locale: string): string =>
  LOCALE_LANGUAGE_NAMES[locale] ?? LOCALE_LANGUAGE_NAMES.en;

const SUMMARY_PROMPT = (date: string, locale: string) => {
  const languageName = resolveLanguageName(locale);
  return `Summarize the Claude and Codex session history for ${date}.

Output format (use exactly this structure):

[BRIEF]
A 2-3 line summary of the entire day. Use terse noun-form phrases. Plain text only. No markdown headings (#) or separators (---).

[DETAIL]
## Project Name
### Major Feature / Area
- One-line task summary
- One-line task summary
### Another Feature / Area
- One-line task summary

Rules:
- The [BRIEF] and [DETAIL] tags must each appear exactly once, at the start of a line.
- Do not insert meta text outside the tags (separators, numbering, explanations).
- Always include the "## Project Name" heading, even when there is only one project.
- Each item is a single line — no filenames, no code snippets.
- Use terse noun-form phrases (e.g. "Fix login logic", "Improve mobile layout"). Avoid finished-sentence / past-tense forms.
- Focus on WHAT, not HOW.
- Skip trivial chatter (greetings, one-off questions, commit commands).
- IMPORTANT: Write ALL brief and detail content in ${languageName}. Keep the [BRIEF] / [DETAIL] tags and markdown syntax (##, ###, -) as-is in English.

Data:`;
};

const stripTrailingMarkdownNoise = (text: string): string =>
  text.replace(/[\s#\-]*$/, '').trim();

const parseSummaryResponse = (response: string): { brief: string; detail: string } => {
  const briefMatch = response.match(/\[BRIEF\]\s*\n([\s\S]*?)(?=\[DETAIL\])/);
  const detailMatch = response.match(/\[DETAIL\]\s*\n([\s\S]*?)$/);

  return {
    brief: briefMatch ? stripTrailingMarkdownNoise(briefMatch[1]) : response.slice(0, 500),
    detail: detailMatch ? detailMatch[1].trim() : '',
  };
};

// --- Public API ---

export const generateDailyReport = async (
  date: string,
  force = false,
  locale = 'en',
  provider?: TNoteSummaryProvider,
): Promise<IDailyReportDay> => {
  const config = await getConfig();
  const summaryProvider = provider ?? (config.noteSummaryProvider === 'codex' ? 'codex' : 'claude');

  if (!force) {
    const existing = await readCachedReport(date);
    if (existing && existing.locale === locale && (existing.provider ?? 'claude') === summaryProvider) return existing;
  }

  const sessions = await extractAllSessionsForDate(date);
  if (sessions.length === 0) {
    const empty: IDailyReportDay = {
      date,
      brief: 'No activity recorded.',
      detail: '',
      generatedAt: new Date().toISOString(),
      locale,
      provider: summaryProvider,
    };
    await writeCachedReport(empty);
    return empty;
  }

  const promptData = buildPromptData(sessions);
  const response = await callSummaryCli(summaryProvider, promptData, SUMMARY_PROMPT(date, locale));
  const { brief, detail } = parseSummaryResponse(response);

  const report: IDailyReportDay = {
    date,
    brief,
    detail,
    generatedAt: new Date().toISOString(),
    locale,
    provider: summaryProvider,
  };

  await writeCachedReport(report);
  return report;
};

export const readCachedReport = async (date: string): Promise<IDailyReportDay | null> => {
  try {
    const content = await fs.readFile(path.join(CACHE_DIR, `${date}.json`), 'utf-8');
    const data = JSON.parse(content) as IDailyReportDay;
    return data.date && data.brief ? data : null;
  } catch {
    return null;
  }
};
