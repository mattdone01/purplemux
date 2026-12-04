import { readFleetConfig, valueOf } from '@/lib/fleet-config-store';
import { createLogger } from '@/lib/logger';

// The receipt watchdog's two switches (mc-receipts §3; R2b additions). Fleet keys, admin token only (`mission.*`):
//   mission.watchdog                 on | off (unset: on). Off types nothing and pushes nothing; the faces still read red.
//   mission.watchdog.phone-fallback  on | off (unset: on). On, each 5-minute alarm also goes out as an
//                                    `attention-opened` push that the installed phone build already shows.
// An unset, invalid or unreadable value reads as `on`, logged once: a config fault never silences the alarm.

export const WATCHDOG_KEY = 'mission.watchdog';
export const PHONE_FALLBACK_KEY = 'mission.watchdog.phone-fallback';
const SWITCH_VALUES = ['on', 'off'] as const;

const log = createLogger('mission-receipt-watchdog');

/** `on` or `off`; anything else (and unset) is `on`, with the problem named. */
export const parseSwitch = (key: string, raw: string | null): { on: boolean; problem: string | null } => {
  if (raw === null) return { on: true, problem: null };
  const text = raw.trim();
  if (text === 'on' || text === 'off') return { on: text === 'on', problem: null };
  return { on: true, problem: `${key} is ${JSON.stringify(raw)}, not on or off; it runs as on` };
};

/** The fleet-config write check for the two keys: null when the value is `on` or `off`, or the key is another. */
export const watchdogValueRefusal = (key: string, value: string): string | null =>
  ((key === WATCHDOG_KEY || key === PHONE_FALLBACK_KEY) && !(SWITCH_VALUES as readonly string[]).includes(value.trim())
    ? `${key} must be ${SWITCH_VALUES.join(' or ')}, got ${JSON.stringify(value)}`
    : null);

export interface IWatchdogSwitches {
  enabled: boolean;
  phoneFallback: boolean;
}

const g = globalThis as unknown as { __ptWatchdogConfigLogged?: string };

const logOnce = (line: string): void => {
  if (g.__ptWatchdogConfigLogged === line) return;
  g.__ptWatchdogConfigLogged = line;
  log.warn(line);
};

export const readWatchdogSwitches = async (): Promise<IWatchdogSwitches> => {
  try {
    const config = await readFleetConfig();
    const enabled = parseSwitch(WATCHDOG_KEY, valueOf(config, WATCHDOG_KEY)?.value ?? null);
    const phoneFallback = parseSwitch(PHONE_FALLBACK_KEY, valueOf(config, PHONE_FALLBACK_KEY)?.value ?? null);
    for (const problem of [enabled.problem, phoneFallback.problem]) if (problem) logOnce(problem);
    return { enabled: enabled.on, phoneFallback: phoneFallback.on };
  } catch (err) {
    logOnce(`the fleet config could not be read (${err instanceof Error ? err.message : String(err)}); the watchdog runs with both switches on`);
    return { enabled: true, phoneFallback: true };
  }
};
