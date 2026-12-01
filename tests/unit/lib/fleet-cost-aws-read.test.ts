import { describe, expect, it, vi } from 'vitest';
import { parseFleetCostConfig } from '@/lib/fleet-cost/config';
import {
  awsFailure, deniedRole, parseDescribeInstances, parseStoppedAt, readBilled, readPoolBoxes, type TAwsRunner,
} from '@/lib/fleet-cost/aws-read';

const config = parseFleetCostConfig({ values: {}, versions: {}, history: [] });
const NOW = Date.parse('2026-12-01T23:00:00Z');

const CE_DENIED = 'An error occurred (AccessDeniedException) when calling the GetCostAndUsage operation: User: '
  + 'arn:aws:sts::449591255807:assumed-role/agent-run-dev/6e90aa8e is not authorized to perform: ce:GetCostAndUsage on resource';

const instance = (id: string, state: string, tags: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  InstanceId: id, InstanceType: 'm7i.8xlarge', State: { Name: state }, LaunchTime: '2026-12-01T21:02:24+00:00',
  Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })), ...extra,
});

describe('describe-instances parsing', () => {
  it('reads id, type, state, tier, role, name, launch time and drain', () => {
    const boxes = parseDescribeInstances(JSON.stringify({ Reservations: [{ Instances: [
      instance('i-1', 'running', { tier: 'elastic', role: 'dense', Name: 'v2-ci-ec2-01', drain: '1' }),
      instance('i-2', 'stopped', { tier: 'floor', role: 'queue' }, { StateTransitionReason: 'User initiated (2026-11-30 06:21:15 GMT)' }),
    ] }] }));
    expect(boxes).toEqual([
      { id: 'i-1', name: 'v2-ci-ec2-01', type: 'm7i.8xlarge', state: 'running', tier: 'elastic', role: 'dense', launchedAt: Date.parse('2026-12-01T21:02:24Z'), stoppedAt: null, drain: true },
      { id: 'i-2', name: null, type: 'm7i.8xlarge', state: 'stopped', tier: 'floor', role: 'queue', launchedAt: Date.parse('2026-12-01T21:02:24Z'), stoppedAt: Date.parse('2026-11-30T06:21:15Z'), drain: false },
    ]);
  });

  it('keeps a box with no tags or launch time, with those fields null', () => {
    const [box] = parseDescribeInstances(JSON.stringify({ Reservations: [{ Instances: [{ InstanceId: 'i-3', State: { Name: 'pending' } }] }] }));
    expect(box).toMatchObject({ id: 'i-3', type: '(no type)', tier: null, role: null, launchedAt: null });
  });

  it('refuses a body without Reservations', () => {
    expect(() => parseDescribeInstances('{}')).toThrow('Reservations');
  });

  it('reads a stop time only from the GMT stamp', () => {
    expect(parseStoppedAt('User initiated (2026-11-30 06:21:15 GMT)')).toBe(Date.parse('2026-11-30T06:21:15Z'));
    expect(parseStoppedAt('')).toBeNull();
    expect(parseStoppedAt(undefined)).toBeNull();
  });
});

describe('AWS failures', () => {
  it('reads a denial as a refusal that names the action and the role', () => {
    expect(deniedRole(CE_DENIED)).toBe('agent-run-dev');
    expect(awsFailure({ ok: false, stderr: CE_DENIED }, 'ce:GetCostAndUsage', NOW))
      .toEqual({ state: 'refused', reason: 'ce:GetCostAndUsage denied for agent-run-dev', readAt: NOW });
  });

  it('reads an EC2 UnauthorizedOperation as a refusal', () => {
    expect(awsFailure({ ok: false, stderr: 'An error occurred (UnauthorizedOperation) when calling DescribeInstances' }, 'ec2:DescribeInstances', NOW).state).toBe('refused');
  });

  it('reads any other error, a missing CLI and a timeout as failures with the reason', () => {
    expect(awsFailure({ ok: false, stderr: 'Could not connect to the endpoint URL\nmore' }, 'ec2:DescribeInstances', NOW))
      .toEqual({ state: 'failed', reason: 'ec2:DescribeInstances failed: Could not connect to the endpoint URL', readAt: NOW });
    expect(awsFailure({ ok: false, stderr: '', missing: true }, 'x', NOW).reason).toBe('the aws CLI is not installed on this host');
    expect(awsFailure({ ok: false, stderr: '', timedOut: true }, 'x', NOW).reason).toBe('x did not answer in 30 s');
  });
});

describe('pool and billed reads', () => {
  it('reads the pool by its tag with the configured profile and region', async () => {
    const run = vi.fn<TAwsRunner>(async () => ({ ok: true, stdout: JSON.stringify({ Reservations: [] }) }));
    expect(await readPoolBoxes(config, run, () => NOW)).toEqual({ ok: true, boxes: [] });
    expect(run).toHaveBeenCalledWith(['ec2', 'describe-instances', '--profile', 'mdone-aws-nomupay-dev', '--region', 'ap-southeast-1',
      '--output', 'json', '--filters', 'Name=tag:purpose,Values=gh-runner-pool']);
  });

  it('reads an unreadable body as a failure, never as no boxes', async () => {
    const read = await readPoolBoxes(config, async () => ({ ok: true, stdout: 'not json' }), () => NOW);
    expect(read).toMatchObject({ ok: false, failure: { state: 'failed' } });
  });

  it('reads the Cost Explorer denial as the refusal the face shows', async () => {
    expect(await readBilled(config, async () => ({ ok: false, stderr: CE_DENIED }), NOW))
      .toEqual({ state: 'refused', reason: 'ce:GetCostAndUsage denied for agent-run-dev', readAt: NOW });
  });

  it('reads a month-to-date amount when Cost Explorer answers', async () => {
    const run = vi.fn<TAwsRunner>(async () => ({ ok: true, stdout: JSON.stringify({ ResultsByTime: [{ Total: { UnblendedCost: { Amount: '1234.567' } } }] }) }));
    expect(await readBilled(config, run, NOW)).toEqual({ state: 'read', usdMonthToDate: 1234.57, readAt: NOW });
    expect(run.mock.calls[0][0]).toEqual(expect.arrayContaining(['--time-period', 'Start=2026-12-01,End=2026-12-02', '--region', 'us-east-1']));
  });

  it('reads a Cost Explorer answer with no amount as a failure', async () => {
    expect((await readBilled(config, async () => ({ ok: true, stdout: '{"ResultsByTime":[]}' }), NOW)).state).toBe('failed');
  });
});
