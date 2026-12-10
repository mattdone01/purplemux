import path from 'path';
import { agentHome } from '@/lib/homes';
import { PRISTINE_ENV } from '@/lib/pristine-env';
import { serviceUserMode } from '@/lib/service-user-mode';

const INHERITED_KEYS = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'TERM',
  'COLORTERM',
  'LANG',
  'TMPDIR',
  'SSH_AUTH_SOCK',
  'SSH_CONNECTION',
  'SSH_TTY',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'TZ',
]);

const INHERITED_PREFIXES = ['LC_'];

const isInherited = (key: string): boolean =>
  INHERITED_KEYS.has(key) || INHERITED_PREFIXES.some((p) => key.startsWith(p));

const FORCED_OVERRIDES: Record<string, string> = {
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
};

// 로그인 셸은 자기 rc 체인으로 PATH를 처음부터 빌드한다. resolved PATH(앱이 도구를
// 찾으려고 미리 합성한 값)를 주입하면, asdf/uv 등의 idempotent PATH 가드가 "이미 있네"
// 하고 재배치를 건너뛰어 실제 터미널과 순서가 어긋난다(shim이 standalone보다 앞섬).
// 따라서 펜 셸에는 최소 floor만 주고 셸이 직접 쌓게 한다. macOS는 path_helper가, Linux는
// /etc/profile이 이 위에 base를 보정한다.
export const LOGIN_SHELL_BASE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/**
 * A sh prefix that sets `s` to the running user's login shell: its $SHELL, else its passwd entry. Run on the agent
 * side in service-user mode, so it names the agents' shell, never the server's (install-server.ts, preflight.ts).
 */
export const LOGIN_SHELL_PICK = 's="${SHELL:-}"; [ -n "$s" ] || s="$(getent passwd "$(id -u)" | cut -d: -f7)"; ';

const collectShellEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(PRISTINE_ENV)) {
    if (value !== undefined && isInherited(key)) {
      env[key] = value;
    }
  }
  return { ...env, ...FORCED_OVERRIDES };
};

/**
 * Node's compile cache for a pane (later_tab_node_compile_cache): every Node CLI a tab starts writes one, and without
 * NODE_COMPILE_CACHE it goes to the tmp folder, which on a tmpfs host holds hundreds of thousands of inodes. The pane
 * gets `<the agents' home>/.cache/node-compile-cache`: on disk, one per user (Node makes the folder, and a subfolder per
 * Node version and uid). In single-user mode a value the server already has is kept; in service-user mode no value of
 * the server's env reaches a pane, so the agents' home decides. A login rc that sets its own runs after, and wins. A home
 * that cannot be read costs the variable, never the pane.
 */
const nodeCompileCacheEnv = (inherit: boolean): Record<string, string> => {
  const own = PRISTINE_ENV.NODE_COMPILE_CACHE;
  if (inherit && own) return { NODE_COMPILE_CACHE: own };
  try {
    return { NODE_COMPILE_CACHE: path.join(agentHome(), '.cache', 'node-compile-cache') };
  } catch {
    return {};
  }
};

/**
 * The AWS keys a pane takes from the server's own environment: on a host where the panes run
 * as the person's own Unix user, that user's AWS config can hold the person's SSO profile as `[default]`, so a pane
 * that names no profile would reach the person's sign-in. The operator sets these three on the server (a systemd
 * user environment.d file), naming an agent-only config file; each pane then resolves only the profiles it names, and
 * a call that names none gets no credentials. Only a key the server sets is passed, so a server that sets none starts
 * byte-for-byte the panes it did before. `AWS_PROFILE` and every other AWS key stay out: a profile is the step's choice.
 * The values are this host's paths; a remote pane gets them too, which is right only where the remote account keeps the
 * file at the same path (the operator's fact, not checked here). A service-user pane takes none: no value of the
 * server's env reaches it, and the agents' own user is not the person, so its own AWS config is the agents'.
 * The keys are merged after the tab's own env, so a tab request cannot point a pane back at another config.
 */
const AGENT_AWS_KEYS = ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_EC2_METADATA_DISABLED'] as const;

const agentAwsEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const key of AGENT_AWS_KEYS) {
    const value = PRISTINE_ENV[key];
    if (value) env[key] = value;
  }
  return env;
};

export const buildShellEnv = (): NodeJS.ProcessEnv => collectShellEnv() as NodeJS.ProcessEnv;

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** What a local pane prints when its one-time env file is missing: it has no tab token, so restart the tab. */
export const LOCAL_ENV_FILE_MISSING_LINE = 'purplemux: this pane started without its tab identity file, so it has no tab token; restart the tab';

// S2 hardening: the pane's credentials come from a one-time file (local-tab-env.ts), read once and then removed, as a
// remote pane's do. The command names only the file, so no credential is in argv or `pane_start_command`.
// A pane whose file is missing says so in one line (S2 r1 F5), then starts its shell without the tab's tokens.
const LOCAL_LOADER = `if [ -f "$1" ]; then set -a; . "$1"; set +a; rm -f "$1"; else echo ${shQuote(LOCAL_ENV_FILE_MISSING_LINE)} >&2; fi; exec "$2" -l`;

/** The account keys a pane takes from the side that runs its tmux, expanded there: a remote pane's, and a service-user pane's. */
const REMOTE_INHERITED_KEYS = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'XDG_RUNTIME_DIR'];

/** The tmux side's login shell, expanded by the sh that tmux runs a pane command with. */
const TMUX_SIDE_SHELL = '"${SHELL:-/bin/sh}"';

/**
 * A word that sh, bash, zsh, fish and csh read alike: single quotes, with each `'` written `'"'"'` and each backslash
 * written outside the quotes as `'\\'` (fish reads `\'` and `\\` inside single quotes as escapes; an unquoted `\\` is
 * one backslash in every one of them). A newline has no such form: it is refused (#170 r2).
 */
const plainQuote = (s: string): string => {
  if (s.includes('\n')) throw new Error('a pane command value holds a newline, which no quoting reads alike in every shell');
  return `'${s.replace(/['\\]/g, (c) => (c === "'" ? `'"'"'` : `'\\\\'`))}'`;
};

/**
 * A local pane's command in service-user mode (later_S8a4_notes item 2, consult-S8a4-2-pane-env.md ruling (a)
 * amended). The agents' tmux runs it as the agents' user, so no value of the server's own env reaches it: the account
 * keys and the shell expand on the tmux side, as a remote pane's do (ADR-0022). PATH is the floor, TERM and COLORTERM
 * are forced, and the env file is a literal path (the runner writes it in the agent home, read from passwd).
 *
 * tmux runs the command through its default shell, the agents' login shell, which may be fish or csh (#170 r1 finding
 * 1). So the command is one `/bin/sh -c '<command>'` word: its first words parse alike in every shell, and /bin/sh
 * reads the `${SHELL:-/bin/sh}` form. Both quoting layers use `plainQuote`: no backslash anywhere.
 */
const buildAgentUserLaunchCommand = (extraEnv: Record<string, string>, envFile?: string): string => {
  const inherited = REMOTE_INHERITED_KEYS.map((k) => `${k}="$${k}"`).join(' ');
  const fixed = { PATH: LOGIN_SHELL_BASE_PATH, ...FORCED_OVERRIDES, ...nodeCompileCacheEnv(false), ...extraEnv };
  const envArgs = Object.entries(fixed).map(([k, v]) => `${k}=${plainQuote(v)}`).join(' ');
  const head = `env -i TMUX="$TMUX" TMUX_PANE="$TMUX_PANE" ${inherited} ${envArgs}`;
  const command = envFile
    ? `${head} sh -c ${plainQuote(LOCAL_LOADER)} pmux-tab ${plainQuote(envFile)} ${TMUX_SIDE_SHELL}`
    : `${head} ${TMUX_SIDE_SHELL} -l`;
  return `/bin/sh -c ${plainQuote(command)}`;
};

export const defaultShell = (): string =>
  PRISTINE_ENV.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');

// 사용자 펜 셸을 띄우는 유일한 경로(tmux.ts createSession). env -i로 tmux 서버가 캐시한
// 환경을 전부 지우므로 펜 셸 env는 여기서만 결정된다. PATH는 resolved 값 대신 floor를 줘서
// 셸이 실제 터미널과 동일하게 rebuild하도록 한다. 새 펜 생성 경로를 추가할 때도 반드시 이
// 함수를 거쳐야 한다 — split-window 등을 env -i 없이 직접 호출하면 서버 env(resolved PATH)를
// 상속해 순서 문제가 재발한다.
export const buildShellLaunchCommand = (extraEnv: Record<string, string> = {}, envFile?: string): string => {
  if (serviceUserMode()) return buildAgentUserLaunchCommand(extraEnv, envFile);
  const env = { ...collectShellEnv(), PATH: LOGIN_SHELL_BASE_PATH, ...nodeCompileCacheEnv(true), ...extraEnv, ...agentAwsEnv() };
  const envArgs = Object.entries(env)
    .map(([k, v]) => `${k}=${shQuote(v)}`)
    .join(' ');
  // TMUX/TMUX_PANE은 tmux가 pane 생성 시 환경변수로 주입한다. env -i가 이걸 지우지
  // 않도록 sh가 "$TMUX"를 expand하게 따옴표를 그대로 둔다 (Node가 아닌 sh에서 치환).
  const tmuxVars = 'TMUX="$TMUX" TMUX_PANE="$TMUX_PANE"';
  if (!envFile) return `env -i ${tmuxVars} ${envArgs} ${shQuote(defaultShell())} -l`;
  return `env -i ${tmuxVars} ${envArgs} sh -c ${shQuote(LOCAL_LOADER)} pmux-tab ${shQuote(envFile)} ${shQuote(defaultShell())}`;
};

/**
 * One command in the shell a remote pane gets (harness-flow-loop-2 story 12): the same `env -i` floor and the remote
 * account's `$SHELL`, interactive and login, as the pane's own shell is. `sh -s` reads no profile, so it can find no
 * `node` that the pane finds (measured on host-a: only `-ilc` finds nvm's node). Its stdin is `/dev/null`: in a
 * create script, stdin is the rest of the script. Its stderr is the caller's to redirect.
 */
export const buildRemoteLoginShellCommand = (command: string): string => {
  const inherited = REMOTE_INHERITED_KEYS.map((k) => `${k}="$${k}"`).join(' ');
  const aws = Object.entries(agentAwsEnv()).map(([k, v]) => ` ${k}=${shQuote(v)}`).join('');
  return `env -i ${inherited} PATH=${shQuote(LOGIN_SHELL_BASE_PATH)}${aws} "\${SHELL:-/bin/sh}" -ilc ${shQuote(command)} </dev/null`;
};

/**
 * The pane shell of a remote tab (ADR-0022). Like `buildShellLaunchCommand`,
 * but the account values are the REMOTE host's: the sh that tmux runs the
 * command with expands them there. Only `extraEnv` comes from this host.
 */
export const buildRemoteShellLaunchCommand = (extraEnv: Record<string, string> = {}, envFile?: string): string => {
  const inherited = REMOTE_INHERITED_KEYS.map((k) => `${k}="$${k}"`).join(' ');
  const fixed = { PATH: LOGIN_SHELL_BASE_PATH, ...FORCED_OVERRIDES, ...extraEnv, ...agentAwsEnv() };
  const envArgs = Object.entries(fixed).map(([k, v]) => `${k}=${shQuote(v)}`).join(' ');
  const head = `env -i TMUX="$TMUX" TMUX_PANE="$TMUX_PANE" ${inherited} ${envArgs}`;
  if (!envFile) return `${head} "\${SHELL:-/bin/sh}" -l`;
  // `envFile` is a double-quoted path the pane's sh expands; the file is read once, then removed.
  const loader = 'set -a; [ -f "$1" ] && . "$1"; set +a; rm -f "$1"; exec "${SHELL:-/bin/sh}" -l';
  return `${head} sh -c ${shQuote(loader)} pmux-tab ${envFile}`;
};
