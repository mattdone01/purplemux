import type { NextApiRequest, NextApiResponse } from 'next';
import { execFile as execFileCb } from '@/lib/child-process';
import { promisify } from 'util';
import { getSessionCwd, hasSession } from '@/lib/tmux';
import { createLogger } from '@/lib/logger';
import { PLAIN_DIFF, readDiffScope, repoFiltersOff, withRun } from '@/lib/diff-scope-read';

const execFile = promisify(execFileCb);
const log = createLogger('commit-diff');
const CMD_TIMEOUT = 10000;
const MAX_BUFFER = 10 * 1024 * 1024;

const FIELD = '\x1f';
const HASH_RE = /^[0-9a-f]{4,40}$/i;

interface ICommitMeta {
  hash: string;
  shortHash: string;
  subject: string;
  body: string;
  author: string;
  email: string;
  timestamp: number;
  parents: string[];
}

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const session = req.query.session as string | undefined;
  const hash = req.query.hash as string | undefined;

  if (!session || !hash) {
    return res.status(400).json({ error: 'session and hash parameters required' });
  }
  if (!HASH_RE.test(hash)) {
    return res.status(400).json({ error: 'Invalid hash format' });
  }

  const exists = await hasSession(session);
  if (!exists) {
    return res.status(404).json({ error: 'Session not found' });
  }

  const cwd = await getSessionCwd(session);
  if (!cwd) {
    return res.status(500).json({ error: 'Failed to get CWD' });
  }

  try {
    const metaFormat = `%H${FIELD}%P${FIELD}%an${FIELD}%ae${FIELD}%at${FIELD}%s${FIELD}%b`;
    const { stdout: metaOut } = await execFile(
      'git',
      ['-C', cwd, 'log', '-1', `--format=${metaFormat}`, hash],
      { timeout: CMD_TIMEOUT },
    );

    const parts = metaOut.replace(/\n$/, '').split(FIELD);
    if (parts.length < 7) {
      return res.status(404).json({ error: 'Commit not found' });
    }
    const [fullHash, parentsStr, author, email, ts, subject, ...bodyParts] = parts;
    const parents = parentsStr.trim() ? parentsStr.trim().split(/\s+/) : [];

    const meta: ICommitMeta = {
      hash: fullHash,
      shortHash: fullHash.slice(0, 7),
      subject,
      body: bodyParts.join(FIELD).trim(),
      author,
      email,
      timestamp: parseInt(ts, 10) * 1000,
      parents,
    };

    // later_diff_denied_folders: the file view's read rule on the history too: a commit's files in a denied folder are
    // left out, and a repo the rule cannot read is refused, never read.
    const { top, scope } = await readDiffScope(cwd);
    if ('refused' in scope) return res.status(200).json({ commit: meta, diff: '', refused: scope.refused });
    // #226 r2: the repo's own filter drivers are off on every diff (a failure to read them is the read's failure).
    const off = await repoFiltersOff(top);

    // `--full-index`: the index line names each side's whole blob id, which the file view reads by (later_diff_blob_ids).
    const diffArgs = parents.length === 0
      ? ['-C', cwd, ...off, 'show', '--format=', ...PLAIN_DIFF, '--full-index', fullHash]
      : ['-C', cwd, ...off, 'diff', ...PLAIN_DIFF, '--full-index', `${fullHash}^..${fullHash}`];

    const outputs = await Promise.all(scope.runs.map((run) => execFile('git', withRun(diffArgs, run), {
      timeout: CMD_TIMEOUT,
      maxBuffer: MAX_BUFFER,
    })));
    const diff = outputs.map(({ stdout }) => stdout).join('');

    // #226 r1 (6): the line says files were left out only when this commit touched a left-out path: one name listing of
    // the left-out paths for the same commit.
    const namesArgs = parents.length === 0
      ? ['-C', cwd, ...off, 'show', '--format=', '--name-only', ...PLAIN_DIFF, fullHash]
      : ['-C', cwd, ...off, 'diff', '--name-only', ...PLAIN_DIFF, `${fullHash}^..${fullHash}`];
    const withheld = scope.hidden.length > 0
      && (await execFile('git', withRun(namesArgs, scope.hidden), { timeout: CMD_TIMEOUT, maxBuffer: MAX_BUFFER })).stdout.trim() !== '';

    return res.status(200).json({ commit: meta, diff, withheld });
  } catch (err) {
    log.error(`commit-diff failed: ${err instanceof Error ? err.message : err}`);
    return res.status(500).json({ error: 'Failed to get commit diff' });
  }
};

export default handler;
