import path from 'path';
import { agentSide } from '@/lib/agent-side';
import type { IAgentExecError } from '@/lib/agent-side/types';
import { agentHome } from '@/lib/homes';
import { getShellPath } from '@/lib/preflight';

// The daily report's codex summary call: an agent-side module. daily-report-builder.ts keeps the server's report cache;
// this module runs codex and handles its output file through the agent side only (#170 r1 finding 2).

/** The bound on the codex summary file the server reads back. */
const CODEX_OUTPUT_MAX_BYTES = 1024 * 1024;

/**
 * One summary from `codex exec`. Codex writes its `-o` file as the agents' user, so the file lives in the agent home,
 * and the server makes its folder, reads it and removes it only through the agent side (#170 r1 finding 2): never with
 * its own fs, and never under its own os.tmpdir(), which in service-user mode the agents' user does not share.
 */
export const callCodexCli = async (input: string, systemPrompt: string): Promise<string> => {
  const resolvedPath = await getShellPath();
  const prompt = `${systemPrompt}\n\n${input}`;
  const outputDir = path.join(agentHome(), '.purplemux', 'daily-report');
  const outputPath = path.join(outputDir, `codex-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  const files = agentSide().files;
  await files.mkdir(outputDir, { recursive: true, mode: 0o700 });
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
    const output = await files.read(outputPath, { maxBytes: CODEX_OUTPUT_MAX_BYTES }).catch(() => String(stdout));
    return output.trim();
  } catch (error) {
    const stderr = String((error as IAgentExecError).stderr ?? '').trim();
    throw new Error(`codex exec failed: ${(error as Error).message}${stderr ? `: ${stderr}` : ''}`);
  } finally {
    await files.rm(outputPath, { force: true }).catch(() => {});
  }
};
