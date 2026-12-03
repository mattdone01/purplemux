import { readFleetConfig, valueOf } from '@/lib/fleet-config-store';
import { createLogger } from '@/lib/logger';
import { DEFAULT_RECEIPT_MODE, RECEIPT_MODE_KEY, parseReceiptMode, type TReceiptMode } from '@/lib/mission-receipts';

// `mission.receipt.mode` (mc-receipts §2): off | warn | block, admin token only (`mission.*`). Unset, invalid or
// unreadable reads as warn: an ack with no receipt passes and is logged, never refused by a config fault.

const log = createLogger('mission-receipts');

const g = globalThis as unknown as { __ptReceiptModeLogged?: string };

const logOnce = (line: string): void => {
  if (g.__ptReceiptModeLogged === line) return;
  g.__ptReceiptModeLogged = line;
  log.warn(line);
};

export const readReceiptMode = async (): Promise<TReceiptMode> => {
  try {
    const { mode, problem } = parseReceiptMode(valueOf(await readFleetConfig(), RECEIPT_MODE_KEY)?.value ?? null);
    if (problem) logOnce(problem);
    return mode;
  } catch (err) {
    logOnce(`${RECEIPT_MODE_KEY} could not be read (${err instanceof Error ? err.message : String(err)}); receipts run at ${DEFAULT_RECEIPT_MODE}`);
    return DEFAULT_RECEIPT_MODE;
  }
};
