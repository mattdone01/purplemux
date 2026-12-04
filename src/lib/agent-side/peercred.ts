import path from 'path';

// The kernel's credentials of a unix-socket peer (service-user mode, S5c; design §R3c-3). The in-repo addon
// native/peercred (scripts/build-peercred.cjs builds it) calls getsockopt(SO_PEERCRED) on the accepted descriptor. If
// it cannot load, the runner server does not listen: no path accepts a peer without a kernel uid.

export interface IPeerCred {
  pid: number;
  uid: number;
  gid: number;
}

export type TPeerCredFn = (fd: number) => IPeerCred;

/** Where the build puts the addon, below the app's folder (the release in service-user mode). */
export const defaultPeercredFile = (appDir: string = process.env.__PMUX_APP_DIR || process.cwd()): string =>
  path.join(appDir, 'native', 'peercred', 'build', 'Release', 'peercred.node');

/**
 * The addon's peercred function from `file`, or null when it does not load or has no such function. The addon is
 * loaded with process.dlopen, so no bundler follows it.
 */
export const loadPeercred = (file: string = defaultPeercredFile()): TPeerCredFn | null => {
  const addon = { exports: {} as { peercred?: unknown } };
  try {
    process.dlopen(addon, file);
  } catch {
    return null;
  }
  const fn = addon.exports.peercred;
  return typeof fn === 'function' ? (fn as TPeerCredFn) : null;
};
