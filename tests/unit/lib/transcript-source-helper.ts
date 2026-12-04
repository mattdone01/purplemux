import path from 'path';
import { LOCAL_AGENT_FILES } from '@/lib/agent-side/local-files';
import type { IAgentFilePin } from '@/lib/agent-side/types';
import { transcriptSourceWith, type ITranscriptSource } from '@/lib/transcript-source';

/**
 * A transcript source on a test's own file (S5b2-2a): the local agent side's tail, under a rule whose root is the
 * file's folder, so the readers under test read through the same tail the server uses.
 */
export const sourceOf = (file: string, pin: IAgentFilePin | null = null): ITranscriptSource => {
  const resolved = path.resolve(file);
  return transcriptSourceWith(resolved, { root: path.dirname(resolved) }, () => LOCAL_AGENT_FILES, pin);
};
