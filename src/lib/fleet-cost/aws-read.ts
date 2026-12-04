import { execFile } from '@/lib/child-process';
import type { IFleetCostConfig } from '@/lib/fleet-cost/config';
import type { IFleetFailure, IFleetRefusal, IRunnerBox } from '@/types/fleet-cost';

// The runner pool's AWS reads (MC-2). Read only: `ec2 describe-instances` on the pool's tag, and at most once a day
// one `ce get-cost-and-usage` to learn whether billed cost is readable. Nothing here changes an AWS resource.

export const AWS_TIMEOUT_MS = 30_000;
export const POOL_TAG = 'gh-runner-pool';

export type TAwsResult = { ok: true; stdout: string } | { ok: false; stderr: string; missing?: boolean; timedOut?: boolean };
export type TAwsRunner = (args: string[]) => Promise<TAwsResult>;

export const runAws: TAwsRunner = (args) => new Promise((resolve) => {
  execFile('aws', args, { timeout: AWS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, AWS_PAGER: '' } }, (err, stdout, stderr) => {
    if (!err) return resolve({ ok: true, stdout: String(stdout) });
    const e = err as NodeJS.ErrnoException & { killed?: boolean };
    resolve({ ok: false, stderr: String(stderr || err.message), missing: e.code === 'ENOENT', timedOut: Boolean(e.killed) });
  });
});

const DENIED = /UnauthorizedOperation|AccessDenied|is not authorized to perform/i;

/** The IAM role in a denial (`assumed-role/<role>/<session>`), else null. */
export const deniedRole = (stderr: string): string | null => /assumed-role\/([^/\s]+)\//.exec(stderr)?.[1] ?? null;

const firstLine = (text: string): string => text.trim().split('\n').find((line) => line.trim())?.trim().slice(0, 300) ?? 'no message';

/** A failed AWS read as the face shows it: a denial is a refusal that names the action and the role. */
export const awsFailure = (result: Extract<TAwsResult, { ok: false }>, action: string, now: number): IFleetRefusal | IFleetFailure => {
  if (result.missing) return { state: 'failed', reason: 'the aws CLI is not installed on this host', readAt: now };
  if (result.timedOut) return { state: 'failed', reason: `${action} did not answer in ${AWS_TIMEOUT_MS / 1000} s`, readAt: now };
  if (DENIED.test(result.stderr)) {
    const role = deniedRole(result.stderr);
    return { state: 'refused', reason: `${action} denied${role ? ` for ${role}` : ''}`, readAt: now };
  }
  return { state: 'failed', reason: `${action} failed: ${firstLine(result.stderr)}`, readAt: now };
};

const STOPPED_AT = /\((\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) GMT\)/;

/** `User initiated (2026-11-30 06:21:15 GMT)` → epoch ms; null when the reason names no time. */
export const parseStoppedAt = (reason: unknown): number | null => {
  const match = typeof reason === 'string' ? STOPPED_AT.exec(reason) : null;
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T${match[2]}Z`);
  return Number.isFinite(ms) ? ms : null;
};

interface IEc2Instance {
  InstanceId?: unknown;
  InstanceType?: unknown;
  State?: { Name?: unknown };
  LaunchTime?: unknown;
  StateTransitionReason?: unknown;
  Tags?: Array<{ Key?: unknown; Value?: unknown }>;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** `describe-instances --output json` → one box per instance. Throws on a body that is not that shape. */
export const parseDescribeInstances = (stdout: string): IRunnerBox[] => {
  const body = JSON.parse(stdout) as { Reservations?: Array<{ Instances?: IEc2Instance[] }> };
  if (!body || !Array.isArray(body.Reservations)) throw new Error('describe-instances answered without Reservations');
  return body.Reservations.flatMap((reservation) => reservation.Instances ?? []).map((instance): IRunnerBox => {
    const tags = new Map((instance.Tags ?? []).flatMap((tag) => (typeof tag.Key === 'string' ? [[tag.Key, text(tag.Value)] as const] : [])));
    const launched = text(instance.LaunchTime);
    const launchedAt = launched ? Date.parse(launched) : NaN;
    return {
      id: text(instance.InstanceId) ?? '(no id)',
      name: tags.get('Name') ?? null,
      type: text(instance.InstanceType) ?? '(no type)',
      state: text(instance.State?.Name) ?? 'unknown',
      tier: tags.get('tier') ?? null,
      role: tags.get('role') ?? null,
      launchedAt: Number.isFinite(launchedAt) ? launchedAt : null,
      stoppedAt: parseStoppedAt(instance.StateTransitionReason),
      drain: tags.get('drain') === '1',
    };
  }).sort((a, b) => a.state.localeCompare(b.state) || (a.launchedAt ?? 0) - (b.launchedAt ?? 0) || a.id.localeCompare(b.id));
};

const baseArgs = (config: IFleetCostConfig): string[] => ['--profile', config.awsProfile, '--region', config.awsRegion, '--output', 'json'];

export type TBoxesRead = { ok: true; boxes: IRunnerBox[] } | { ok: false; failure: IFleetRefusal | IFleetFailure };

export const readPoolBoxes = async (config: IFleetCostConfig, run: TAwsRunner, now: () => number): Promise<TBoxesRead> => {
  const result = await run(['ec2', 'describe-instances', ...baseArgs(config), '--filters', `Name=tag:purpose,Values=${POOL_TAG}`]);
  if (!result.ok) return { ok: false, failure: awsFailure(result, 'ec2:DescribeInstances', now()) };
  try {
    return { ok: true, boxes: parseDescribeInstances(result.stdout) };
  } catch (err) {
    return { ok: false, failure: { state: 'failed', reason: `ec2:DescribeInstances answered a body this view cannot read: ${(err as Error).message}`, readAt: now() } };
  }
};

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The Dev account's month-to-date unblended cost, all services. Cost Explorer bills each call, so the service calls
 * this at most once a day (BILLED_READ_INTERVAL_MS).
 */
export const readBilled = async (config: IFleetCostConfig, run: TAwsRunner, now: number)
  : Promise<IFleetRefusal | IFleetFailure | { state: 'read'; usdMonthToDate: number; readAt: number }> => {
  const today = new Date(now);
  const monthStart = utcDay(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const end = utcDay(now + 86_400_000);
  // Cost Explorer has one endpoint, in us-east-1, whatever the pool's region.
  const result = await run(['ce', 'get-cost-and-usage', '--profile', config.awsProfile, '--region', 'us-east-1', '--output', 'json',
    '--time-period', `Start=${monthStart},End=${end}`, '--granularity', 'MONTHLY', '--metrics', 'UnblendedCost']);
  if (!result.ok) return awsFailure(result, 'ce:GetCostAndUsage', now);
  try {
    const body = JSON.parse(result.stdout) as { ResultsByTime?: Array<{ Total?: { UnblendedCost?: { Amount?: string } } }> };
    const amounts = (body.ResultsByTime ?? []).map((row) => Number(row.Total?.UnblendedCost?.Amount));
    if (!amounts.length || amounts.some((n) => !Number.isFinite(n))) throw new Error('no UnblendedCost amount');
    return { state: 'read', usdMonthToDate: Math.round(amounts.reduce((a, b) => a + b, 0) * 100) / 100, readAt: now };
  } catch (err) {
    return { state: 'failed', reason: `ce:GetCostAndUsage answered a body this view cannot read: ${(err as Error).message}`, readAt: now };
  }
};
