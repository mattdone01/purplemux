import { isAgyJsonlPath } from '@/lib/path-validation';
import {
  agyHookEvent,
  agyPromptText,
  translateAgyHookEvent,
  type IAgyHookPayload,
} from '@/lib/providers/agy/hook-payload';
import { recordAgyStopFullyIdle } from '@/lib/providers/agy/session-store';
import type { IAgentHookTranslation } from '@/lib/providers/types';
import type { TCliState } from '@/types/timeline';

const SUMMARY_LIMIT = 80;

export interface IHandleAgyHookResult {
  ok: boolean;
  reason?: 'unknown-event';
}

export const processAgyHookPayload = (
  payload: IAgyHookPayload,
): { result: IHandleAgyHookResult; translation: IAgentHookTranslation } => {
  const jsonlPath = typeof payload.transcriptPath === 'string' && isAgyJsonlPath(payload.transcriptPath)
    ? payload.transcriptPath
    : null;

  const meta: NonNullable<IAgentHookTranslation['meta']> = {
    sessionId: payload.conversationId ?? null,
    ...(jsonlPath ? { jsonlPath } : {}),
  };

  const event = agyHookEvent(payload.hookEventName);
  if (event === 'stop' && typeof payload.fullyIdle === 'boolean') {
    recordAgyStopFullyIdle(payload.conversationId, payload.fullyIdle);
  } else if (event === 'pre_invocation' || event === 'session_start') {
    recordAgyStopFullyIdle(payload.conversationId, null);
  }
  const prompt = event === 'pre_invocation' && (payload.invocationNum ?? 0) === 0
    ? agyPromptText(payload)
    : null;
  if (prompt) {
    meta.lastUserMessage = prompt;
    meta.agentSummary = prompt.slice(0, SUMMARY_LIMIT);
  }

  const translation: IAgentHookTranslation = { meta };

  if (event === 'session_start' || (event === 'pre_invocation' && (payload.invocationNum ?? 0) === 0)) {
    translation.sessionInfo = {
      status: 'running',
      sessionId: payload.conversationId ?? null,
      jsonlPath,
      pid: null,
      startedAt: null,
      cwd: payload.cwd ?? payload.workspacePaths?.[0] ?? null,
    };
  }

  const workEvent = translateAgyHookEvent(payload);
  translation.event = workEvent;
  if (!workEvent) return { result: { ok: false, reason: 'unknown-event' }, translation };

  return { result: { ok: true }, translation };
};

export const shouldEmitAgyHookEvent = (
  payload: IAgyHookPayload,
  _cliState: TCliState,
): boolean => Boolean(translateAgyHookEvent(payload));
