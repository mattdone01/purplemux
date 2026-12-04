import nodeFs from 'fs';
import path from 'path';
import ts from 'typescript';

// The one member scanner of the site guards (S5b1 review r1 F2, S5b2 review r1 (1)): every way a module can reach a
// member of a tracked value. A tracked value is a module (fs, process, the agent side) or a root its spec names (the
// `process` global, `globalThis.process`, an `agentSide()` call). A value is the module itself (import default or
// `* as`, `require`, `import()`), a root, an inner member of a value (`fs.promises`, `x.default`), or a name bound to
// one of those (an alias, a destructured binding, a `const { promises: p } = ...`). A use of member `m` is a member
// access on a value (`fs.m`, `fs['m']`, `fs.promises.m.call(...)`), a name bound to `m`, a computed member (`fs[name]`,
// the safe side), or the value itself where it leaves the places the scanner tracks (an argument, an object, a return).
// The agent-files guard judges fs writes with it, the agent-watch guard fs watches and process kills, the one-side
// rule `agentSide().files`, and the agent-proc guard (S5b2-2b) the /proc paths and the fs reads of them.

export const FS_MODULES = new Set(['fs', 'fs/promises', 'node:fs', 'node:fs/promises']);

export const WRITE_CALLS = new Set([
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'write', 'writeSync', 'writev', 'writevSync',
  'mkdir', 'mkdirSync', 'mkdtemp', 'mkdtempSync', 'symlink', 'symlinkSync', 'link', 'linkSync',
  'rename', 'renameSync', 'rm', 'rmSync', 'unlink', 'unlinkSync', 'rmdir', 'rmdirSync',
  'chmod', 'chmodSync', 'lchmod', 'lchmodSync', 'fchmod', 'fchmodSync', 'chown', 'chownSync', 'lchown', 'lchownSync',
  'fchown', 'fchownSync', 'utimes', 'utimesSync', 'lutimes', 'lutimesSync', 'futimes', 'futimesSync',
  'truncate', 'truncateSync', 'ftruncate', 'ftruncateSync', 'copyFile', 'copyFileSync', 'cp', 'cpSync',
  'createWriteStream', 'WriteStream', 'FileWriteStream', 'Utf8Stream', 'mkdtempDisposable', 'mkdtempDisposableSync',
]);

/** Calls that write only with a write flag: judged on the flag argument (none: a read). */
export const OPEN_CALLS = new Set(['open', 'openSync']);

/** The fs calls that watch a path (S5b2): only the agent side watches. */
export const WATCH_CALLS = new Set(['watch', 'watchFile', 'unwatchFile']);

const WRITE_FLAG = /O_(WRONLY|RDWR|CREAT|APPEND|TRUNC)/;

const WRAPPERS = (node: ts.Node): boolean =>
  ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node)
  || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node);

const strip = (node: ts.Expression): ts.Expression => {
  let current = node;
  while (WRAPPERS(current)) current = (current as ts.ParenthesizedExpression).expression;
  return current;
};

const literalText = (node: ts.Node): string | null =>
  ts.isStringLiteralLike(node) ? node.text : null;

/** Whether a module specifier loads the tracked module (the whole-tree scan adds a local module that re-exports it). */
export type TIsFs = (specifier: string) => boolean;

/** What makes a value one of the tracked kind. */
export interface IValueSpec {
  /** The name in a finding: `a computed fs member`. */
  label: string;
  /** A specifier that loads the module (import, require, import()). */
  isModule: TIsFs;
  /** Members of a value that are the value again (`fs.promises`, `x.default`). */
  inner: ReadonlySet<string>;
  /** Other roots: a global (`process`, `globalThis.process`), or a call (`agentSide()`). */
  isRoot?: (node: ts.Expression, b: IBindings) => boolean;
  /** A value that holds a tracked value under `member` (`globalThis.process`): a destructure of it is followed. */
  holder?: { is: (node: ts.Expression) => boolean; member: string };
}

export interface IBindings {
  spec: IValueSpec;
  /** Names that hold a value. */
  namespaces: Set<string>;
  /** Names that hold a member of a value: local name to member name. */
  named: Map<string, string>;
  /** The specifiers of the module that the file loads. */
  modules: string[];
}

/** A `require(<module>)` or `import(<module>)` call. */
const isLoad = (node: ts.Expression, isModule: TIsFs): boolean =>
  ts.isCallExpression(node) && node.arguments.length >= 1 && literalText(node.arguments[0]) !== null
  && isModule(literalText(node.arguments[0]) as string)
  && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'));

const memberName = (node: ts.Expression): string | null => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return literalText(node.argumentExpression);
  return null;
};

const isMemberAccess = (node: ts.Node): node is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
  ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

/** Whether `node` is a tracked value. */
export const isValue = (node: ts.Expression, b: IBindings): boolean => {
  const value = strip(node);
  if (ts.isIdentifier(value) && b.namespaces.has(value.text)) return true;
  if (isLoad(value, b.spec.isModule)) return true;
  if (b.spec.isRoot?.(value, b)) return true;
  if (isMemberAccess(value) && b.spec.inner.has(memberName(value) ?? '')) return isValue(value.expression, b);
  return false;
};

/** Whether `node` names a member of a value: `<value>.m`, or a name bound to `m`. */
const memberOf = (node: ts.Expression, b: IBindings): string | null => {
  const value = strip(node);
  if (isMemberAccess(value) && isValue(value.expression, b)) return memberName(value);
  if (ts.isIdentifier(value)) return b.named.get(value.text) ?? null;
  return null;
};

const isInlineFunction = (node: ts.Node | undefined): node is ts.ArrowFunction | ts.FunctionExpression =>
  !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

/** The inline callback of `<value>.then(callback)` at `node`, or null. */
const thenCallback = (node: ts.Node, b: IBindings): ts.ArrowFunction | ts.FunctionExpression | null => {
  if (!ts.isCallExpression(node) || !isMemberAccess(node.expression) || memberName(node.expression) !== 'then') return null;
  if (!isValue(node.expression.expression, b)) return null;
  return isInlineFunction(node.arguments[0]) ? node.arguments[0] : null;
};

/** The elements of `Promise.all([...])` at `node`, or null. */
const allElements = (node: ts.Expression): readonly ts.Expression[] | null => {
  const call = strip(node);
  if (!ts.isCallExpression(call) || call.expression.getText() !== 'Promise.all') return null;
  const list = call.arguments[0] && strip(call.arguments[0]);
  return list && ts.isArrayLiteralExpression(list) && !list.elements.some(ts.isSpreadElement) ? list.elements : null;
};

/** The name or pattern that `[...] = await Promise.all([...])` binds its element `at` to, or null. */
const boundInAll = (name: ts.BindingName, at: number): ts.BindingName | null => {
  const element = ts.isArrayBindingPattern(name) ? name.elements[at] : undefined;
  return element && !ts.isOmittedExpression(element) && !element.dotDotDotToken ? element.name : null;
};

const bindName = (b: IBindings, member: string, local: string): boolean => {
  if (b.spec.inner.has(member)) {
    if (b.namespaces.has(local)) return false;
    b.namespaces.add(local);
    return true;
  }
  if (b.named.get(local) === member) return false;
  b.named.set(local, member);
  return true;
};

/** The bindings of the values that `spec` tracks in `sf`, to a fixed point (an alias of an alias). */
export const bindings = (sf: ts.SourceFile, spec: IValueSpec): IBindings => {
  const b: IBindings = { spec, namespaces: new Set(), named: new Map(), modules: [] };
  /** `name` holds a value: a name, or a destructure of its members. */
  const bindValue = (name: ts.BindingName): boolean => {
    let changed = false;
    if (ts.isIdentifier(name)) {
      if (!b.namespaces.has(name.text)) { b.namespaces.add(name.text); changed = true; }
    } else if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        const member = el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName))
          ? el.propertyName.text : (ts.isIdentifier(el.name) ? el.name.text : '');
        if (ts.isIdentifier(el.name) && member) changed = bindName(b, member, el.name.text) || changed;
        // A nested destructure of an inner member (`{ promises: { rm } } = fs`) holds the value again.
        else if (spec.inner.has(member)) changed = bindValue(el.name) || changed;
      }
    }
    return changed;
  };
  /** `{ process: <name or pattern> } = globalThis`: the element under the holder's member holds the value (r3 nit). */
  const bindHeld = (name: ts.BindingName): boolean => {
    let changed = false;
    if (!ts.isObjectBindingPattern(name)) return false;
    for (const el of name.elements) {
      const key = el.propertyName ?? el.name;
      if (!el.dotDotDotToken && (ts.isIdentifier(key) || ts.isStringLiteral(key)) && key.text === spec.holder?.member) {
        changed = bindValue(el.name) || changed;
      }
    }
    return changed;
  };
  const declare = (name: ts.BindingName, init: ts.Expression): boolean => {
    let changed = false;
    if (isValue(init, b)) return bindValue(name);
    if (spec.holder?.is(init)) return bindHeld(name);
    // `const [{ readFile }, b] = await Promise.all([import('fs/promises'), ...])` (#194 r1): each name by its place.
    for (const [at, element] of (allElements(init) ?? []).entries()) {
      const bound = isValue(element, b) ? boundInAll(name, at) : null;
      if (bound) changed = bindValue(bound) || changed;
    }
    const member = memberOf(init, b);
    if (member !== null && ts.isIdentifier(name)) changed = bindName(b, member, name.text) || changed;
    return changed;
  };
  let changed = true;
  for (let round = 0; changed && round < 8; round += 1) {
    changed = false;
    const visit = (node: ts.Node) => {
      if (round === 0 && ts.isImportDeclaration(node) && literalText(node.moduleSpecifier) !== null
        && spec.isModule(literalText(node.moduleSpecifier) as string)) {
        b.modules.push(literalText(node.moduleSpecifier) as string);
        const clause = node.importClause;
        if (clause?.name) b.namespaces.add(clause.name.text);
        const named = clause?.namedBindings;
        if (named && ts.isNamespaceImport(named)) b.namespaces.add(named.name.text);
        if (named && ts.isNamedImports(named)) {
          for (const el of named.elements) bindName(b, (el.propertyName ?? el.name).text, el.name.text);
        }
        changed = true;
      }
      if (round === 0 && ts.isCallExpression(node) && isLoad(node, spec.isModule)) b.modules.push(literalText(node.arguments[0]) as string);
      if (ts.isVariableDeclaration(node) && node.initializer) changed = declare(node.name, node.initializer) || changed;
      // `import('fs').then((m) => m.watch(...))`: the callback's parameter holds the value (r2 A3).
      const callback = thenCallback(node, b);
      if (callback?.parameters[0]) changed = bindValue(callback.parameters[0].name) || changed;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
        changed = declare(node.left, node.right) || changed;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return b;
};

export const isDeclarationName = (node: ts.Identifier): boolean => {
  const parent = node.parent;
  return (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)
    || (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node))
    || (ts.isVariableDeclaration(parent) && parent.name === node)
    || (ts.isParameter(parent) && parent.name === node)
    || ((ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isMethodDeclaration(parent)
      || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent) || ts.isMethodSignature(parent)) && parent.name === node)
    || (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
    || (ts.isPropertyAccessExpression(parent) && parent.name === node)
    || (ts.isPropertyAssignment(parent) && parent.name === node)
    || (ts.isQualifiedName(parent) && parent.right === node)
    || (ts.isJsxAttribute(parent) && parent.name === node));
};

/** Whether `node` sits in a type (`typeof fsOpen` in `ReturnType<...>`): a type is no call. */
const inTypePosition = (node: ts.Node): boolean => {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isTypeQueryNode(current) || ts.isTypeReferenceNode(current) || ts.isTypeNode(current)) return true;
    if (ts.isStatement(current) || ts.isExpressionStatement(current)) return false;
  }
  return false;
};

/**
 * Whether the value `node` leaves the places the scanner tracks (review r2 (1)): a value may only be read through a
 * member (`fs.x`), bound to a name (`const p = fs`, `p = fs`, a destructure), or exported (`reexportsFs` judges that).
 * Passed as an argument, put in an object or array, returned, or assigned to a property, its members are lost.
 */
const escapes = (node: ts.Expression): boolean => {
  let child: ts.Node = node;
  let up = node.parent;
  while (up && WRAPPERS(up)) { child = up; up = up.parent; }
  if (!up) return false;
  if (isMemberAccess(up) && up.expression === child) return false;
  if (ts.isVariableDeclaration(up) && up.initializer === child) return false;
  if (ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsToken && up.right === child
    && ts.isIdentifier(up.left)) return false;
  if (ts.isExportSpecifier(up) || ts.isExportAssignment(up) || ts.isTypeOfExpression(up)) return false;
  if (ts.isArrayLiteralExpression(up)) {
    // An element of `Promise.all([...])` that the declaration binds by its place stays tracked.
    let outer: ts.Node = up.parent;
    while (WRAPPERS(outer) || (ts.isCallExpression(outer) && allElements(outer) === up.elements)) outer = outer.parent;
    return !(ts.isVariableDeclaration(outer) && outer.initializer && allElements(outer.initializer) === up.elements
      && boundInAll(outer.name, up.elements.indexOf(child as ts.Expression)) !== null);
  }
  return true;
};

/** The call whose callee is `use` (through wrappers), or null. */
export const calleeCall = (use: ts.Node): ts.CallExpression | null => {
  let child: ts.Node = use;
  let up = use.parent;
  while (up && WRAPPERS(up)) { child = up; up = up.parent; }
  return up && ts.isCallExpression(up) && up.expression === child ? up : null;
};

/** A use of member `member` at `use`: a suffix for its finding (`''` for none), or null when the use is allowed. */
export type TJudge = (use: ts.Node, member: string) => string | null;

/**
 * Each use in `sf` of a member in `members` of a tracked value, as `<file>:<line> <what>`: a member access, a name
 * bound to the member, a computed member, and a value that leaves a member access. `judge` may allow a use.
 */
export const memberUses = (
  sf: ts.SourceFile, b: IBindings, members: ReadonlySet<string>, judge: TJudge = () => '',
): string[] => {
  const found: string[] = [];
  const at = (node: ts.Node, what: string) =>
    found.push(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} ${what}`);
  const label = b.spec.label;
  const visit = (node: ts.Node) => {
    const reference = !(ts.isIdentifier(node) && (isDeclarationName(node) || inTypePosition(node)));
    if (isMemberAccess(node) && isValue(node.expression, b)) {
      const member = memberName(node);
      if (member === null) at(node, `a computed ${label} member`);
      else if (member === 'then' && calleeCall(node) && !isInlineFunction(calleeCall(node)?.arguments[0])) {
        at(node, `a ${label} value passed on through then`);
      } else if (members.has(member)) {
        const suffix = judge(node, member);
        if (suffix !== null) at(node, `${member}${suffix}`);
      }
    }
    if (ts.isExpression(node) && reference && isValue(node, b) && escapes(node)) {
      at(node, `a ${label} value that leaves a member access`);
    }
    if (ts.isIdentifier(node) && reference) {
      const member = b.named.get(node.text);
      if (member !== undefined && members.has(member)) {
        const suffix = judge(node, member);
        if (suffix !== null) at(node, `${node.text === member ? member : `${node.text} (${member})`}${suffix}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

// ---- fs ----

/** Whether a module specifier is fs itself. */
const isFsModule: TIsFs = (specifier) => FS_MODULES.has(specifier);

const fsSpec = (isFs: TIsFs): IValueSpec => ({ label: 'fs', isModule: isFs, inner: new Set(['promises', 'default']) });

export interface IFsBindings extends IBindings {
  isFs: TIsFs;
}

/** The fs bindings of `sf`. */
export const fsBindings = (sf: ts.SourceFile, isFs: TIsFs = isFsModule): IFsBindings =>
  ({ ...bindings(sf, fsSpec(isFs)), isFs });

/** Whether the `open` at `callee` can write: its call's flag argument (none: a read; unknown: a write). */
const openWrites = (callee: ts.Node): boolean => {
  const call = calleeCall(callee);
  if (!call) return true;
  const flag = call.arguments[1];
  if (!flag) return false;
  const text = literalText(flag);
  if (text !== null) return /[wa+]/.test(text);
  const source = flag.getText();
  if (WRITE_FLAG.test(source)) return true;
  return !/O_RDONLY/.test(source);
};

const WRITES_AND_OPENS = new Set([...WRITE_CALLS, ...OPEN_CALLS]);

/** Each fs write in `sf`, as `<file>:<line> <what>`: a write call, or an `open` whose flag can write. */
export const fsWrites = (sf: ts.SourceFile, b: IBindings = fsBindings(sf)): string[] =>
  memberUses(sf, b, WRITES_AND_OPENS, (use, member) => {
    if (!OPEN_CALLS.has(member)) return '';
    return openWrites(use) ? ' with a write flag' : null;
  });

/** Each fs watch in `sf` (S5b2), as `<file>:<line> <what>`. */
export const fsWatches = (sf: ts.SourceFile, b: IBindings = fsBindings(sf)): string[] => memberUses(sf, b, WATCH_CALLS);

/**
 * The fs calls that read (S5b2-2d, #194 r1): a file's bytes, its facts, a folder, or a link. `open` is one at any flag.
 * With the write and watch calls and FS_NEUTRAL they are every member of fs: a test fails on a member that is on none.
 */
export const READ_CALLS: ReadonlySet<string> = new Set([
  'readFile', 'readFileSync', 'createReadStream', 'ReadStream', 'FileReadStream', 'openAsBlob',
  'open', 'openSync', 'read', 'readSync', 'readv', 'readvSync',
  'stat', 'statSync', 'lstat', 'lstatSync', 'fstat', 'fstatSync', 'statfs', 'statfsSync', 'access', 'accessSync', 'exists', 'existsSync',
  'readdir', 'readdirSync', 'opendir', 'opendirSync', 'glob', 'globSync',
  'realpath', 'realpathSync', 'readlink', 'readlinkSync',
]);

/** The fs members that reach no path: a descriptor's close and sync, the result classes, the constants. */
export const FS_NEUTRAL: ReadonlySet<string> = new Set([
  'close', 'closeSync', 'fsync', 'fsyncSync', 'fdatasync', 'fdatasyncSync', 'Stats', 'Dirent', 'Dir', 'constants', 'promises', 'default',
  '_toUnixTimestamp', 'F_OK', 'R_OK', 'W_OK', 'X_OK',
]);

/** The call or `new` whose callee is `use` (through wrappers), or null. */
const invocationOf = (use: ts.Node): ts.CallExpression | ts.NewExpression | null => {
  let child: ts.Node = use;
  let up = use.parent;
  while (up && WRAPPERS(up)) { child = up; up = up.parent; }
  return up && (ts.isCallExpression(up) || ts.isNewExpression(up)) && up.expression === child ? up : null;
};

/**
 * The site at `use`, as a list entry names it: the member and the arguments at `paths`, as source text with no comment
 * and one space for each break (`stat(path.join(dir, name))`). A member that is not called is `<member> as a value`.
 */
export const siteText = (sf: ts.SourceFile, use: ts.Node, member: string, paths: readonly number[] = [0]): string => {
  const call = invocationOf(use);
  if (!call) return `${member} as a value`;
  const args = paths.flatMap((at) => (call.arguments?.[at] ? [call.arguments[at].getText(sf).replace(/\/\*[\s\S]*?\*\/\s*/g, '').replace(/\s+/g, ' ').trim()] : []));
  return `${member}(${args.join(', ')})`;
};

/** Each use in `sf` of a member in `members`, as `siteText`; a value that leaves a member access is a site of its own. */
export const memberSites = (
  sf: ts.SourceFile, b: IBindings, members: ReadonlySet<string>, text: (use: ts.Node, member: string) => string | null,
): string[] => {
  const sites: string[] = [];
  const uses = memberUses(sf, b, members, (use, member) => {
    const site = text(use, member);
    if (site !== null) sites.push(site);
    return null;
  });
  return [...sites, ...uses.map((use) => use.slice(use.indexOf(' ') + 1))];
};

/** Each fs read in `sf`, as `siteText`. */
export const fsReadSites = (sf: ts.SourceFile, b: IBindings = fsBindings(sf)): string[] =>
  memberSites(sf, b, READ_CALLS, (use, member) => siteText(sf, use, member));

/** The fs writes that take two paths: the site shows both. */
const TWO_PATH_WRITES = new Set(['rename', 'renameSync', 'copyFile', 'copyFileSync', 'cp', 'cpSync', 'link', 'linkSync', 'symlink', 'symlinkSync']);

/**
 * The arguments a write call writes (later_write_sites): a rename both (it removes the first), a copy and a link the
 * second (the first is read, or stored as the link's target), any other write its first.
 */
export const writtenPaths = (member: string): ReadonlySet<number> => {
  if (member.startsWith('rename')) return new Set([0, 1]);
  return TWO_PATH_WRITES.has(member) ? new Set([1]) : new Set([0]);
};

/** The text of one write site: `siteText` with both paths of a two-path write, and an open with a write flag marked so. */
const writeSiteText = (sf: ts.SourceFile, use: ts.Node, member: string): string | null => {
  if (OPEN_CALLS.has(member)) return openWrites(use) ? `${siteText(sf, use, member)} with a write flag` : null;
  return siteText(sf, use, member, TWO_PATH_WRITES.has(member) ? [0, 1] : [0]);
};

/**
 * Each fs write in `sf` (later_write_sites), as `siteText` with its paths: `writeFile(p)`, `rename(a, b)`, `open(p) with
 * a write flag`. A value that leaves a member access is a site of its own, as for the reads.
 */
export const fsWriteSites = (sf: ts.SourceFile, b: IBindings = fsBindings(sf)): string[] =>
  memberSites(sf, b, WRITES_AND_OPENS, (use, member) => writeSiteText(sf, use, member));

/** Each fs write call of `sf`, with its site text and the arguments it writes (`writtenPaths`): the derivation's input. */
export const fsWriteCalls = (sf: ts.SourceFile, b: IBindings = fsBindings(sf)): Map<ts.CallExpression, { site: string; paths: ReadonlySet<number> }> => {
  const calls = new Map<ts.CallExpression, { site: string; paths: ReadonlySet<number> }>();
  memberUses(sf, b, WRITES_AND_OPENS, (use, member) => {
    const call = calleeCall(use);
    const site = writeSiteText(sf, use, member);
    if (call && site !== null) calls.set(call, { site, paths: writtenPaths(member) });
    return null;
  });
  return calls;
};

const SQLITE_MODULES = new Set(['better-sqlite3', 'node:sqlite', 'sqlite']);

/**
 * Each sqlite open in `sf`, as `new Database(<path>)`: the sqlite module opens the file, not fs. Any other use of the
 * module's value (passed on, kept in an object) is a site of its own: it can open a file too.
 */
export const sqliteOpens = (sf: ts.SourceFile): string[] => {
  if (!sf.text.includes('sqlite')) return [];
  const b = bindings(sf, { label: 'sqlite', isModule: (specifier) => SQLITE_MODULES.has(specifier), inner: new Set(['default']) });
  if (b.modules.length === 0) return [];
  const sites: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && (isValue(node.expression, b) || memberOf(node.expression, b) !== null)) {
      sites.push(siteText(sf, node.expression, 'new Database'));
      node.arguments?.forEach(visit);
      return;
    }
    if (ts.isIdentifier(node) && (b.namespaces.has(node.text) || b.named.has(node.text)) && !isDeclarationName(node) && !inTypePosition(node)) {
      sites.push(`${node.text} as a value`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return sites;
};

/** Every member of fs and fs/promises that does something: all but the inner values and the constants. */
const ALL_FS_MEMBERS: ReadonlySet<string> = new Set(
  [...Object.keys(nodeFs), ...Object.keys(nodeFs.promises)].filter((name) => name !== 'promises' && name !== 'constants'),
);

/**
 * Each fs use in `sf` that is not a call on one of `paths` (S5b2-2c), as `<file>:<line> <what>`: the judgement of a
 * module that reads transcripts through its source and keeps fs only for files of its own. A call passes when its
 * first argument is, as source text, one of `paths`; any other call, a member passed as a value, a computed member or
 * an fs value that leaves a member access is a finding.
 */
export const fsUsesOutside = (sf: ts.SourceFile, paths: ReadonlySet<string>, b: IBindings = fsBindings(sf)): string[] =>
  memberUses(sf, b, ALL_FS_MEMBERS, (use) => {
    const first = calleeCall(use)?.arguments[0];
    return first && paths.has(first.getText(sf)) ? null : ' on a path that is not the module\'s own';
  });

/**
 * Whether `sf` hands fs on to other modules (review r1 M1, the local re-export form): `export ... from 'fs'`, `export
 * default fs`, `export { fs }`, or an exported binding that holds an fs value or an fs member.
 */
export const reexportsFs = (sf: ts.SourceFile, b: IFsBindings): boolean => {
  const bound = (name: string) => b.namespaces.has(name) || b.named.has(name);
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier && literalText(node.moduleSpecifier);
      if (spec && b.isFs(spec)) found = true;
      if (!node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
        if (node.exportClause.elements.some((el) => bound((el.propertyName ?? el.name).text))) found = true;
      }
    }
    if (ts.isExportAssignment(node) && (isValue(node.expression, b) || (ts.isIdentifier(strip(node.expression)) && bound((strip(node.expression) as ts.Identifier).text)))) found = true;
    if (ts.isVariableStatement(node) && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && bound(decl.name.text)) found = true;
        if (ts.isObjectBindingPattern(decl.name) && decl.name.elements.some((el) => ts.isIdentifier(el.name) && bound(el.name.text))) found = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

// ---- process ----

const PROCESS_MODULES = new Set(['process', 'node:process']);

/** The node in `name` that binds `text`: a VariableDeclaration, a BindingElement or a Parameter; null when none. */
const binderIn = (name: ts.BindingName, text: string): ts.Node | null => {
  if (ts.isIdentifier(name)) return name.text === text ? name.parent : null;
  for (const el of name.elements) {
    const found = ts.isOmittedExpression(el) ? null : binderIn(el.name, text);
    if (found) return found;
  }
  return null;
};

const statementBinder = (statement: ts.Statement, name: string): ts.Node | null => {
  if (ts.isVariableStatement(statement)) {
    for (const decl of statement.declarationList.declarations) {
      const found = binderIn(decl.name, name);
      if (found) return found;
    }
    return null;
  }
  if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement))
    && statement.name?.text === name) return statement;
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    const named = clause?.namedBindings;
    const binds = clause?.name?.text === name || (!!named && ts.isNamespaceImport(named) && named.name.text === name)
      || (!!named && ts.isNamedImports(named) && named.elements.some((el) => el.name.text === name));
    return binds ? statement : null;
  }
  return null;
};

/** The node by which `scope` itself binds `name`: a parameter, a `for` or `catch` binding, or a statement of its block. */
const scopeBinder = (scope: ts.Node, name: string): ts.Node | null => {
  if (ts.isFunctionLike(scope)) {
    for (const param of scope.parameters) {
      const found = binderIn(param.name, name);
      if (found) return found;
    }
    return null;
  }
  if ((ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope))
    && scope.initializer && ts.isVariableDeclarationList(scope.initializer)) {
    for (const decl of scope.initializer.declarations) {
      const found = binderIn(decl.name, name);
      if (found) return found;
    }
    return null;
  }
  if (ts.isCatchClause(scope) && scope.variableDeclaration) return binderIn(scope.variableDeclaration.name, name);
  if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)) {
    for (const statement of scope.statements) {
      const found = statementBinder(statement, name);
      if (found) return found;
    }
  }
  return null;
};

/** The binder the scope walk resolves the identifier `node` to, or null for a global (no enclosing scope binds it). */
const binderOf = (node: ts.Identifier): ts.Node | null => {
  for (let scope = node.parent; scope; scope = scope.parent) {
    const found = scopeBinder(scope, node.text);
    if (found) return found;
  }
  return null;
};

/** The global holders: `globalThis.process` and `global['process']` are process. */
const GLOBAL_HOLDERS = new Set(['globalThis', 'global']);

/** Whether the identifier `node` is the global of its name: a reference that no enclosing scope binds. */
const isGlobalName = (node: ts.Identifier): boolean => !isDeclarationName(node) && !inTypePosition(node) && binderOf(node) === null;

/** Whether `binder` is part of a `const` declaration. */
const isConst = (binder: ts.Node): boolean => {
  let current: ts.Node = binder;
  while (ts.isBindingElement(current) || ts.isObjectBindingPattern(current) || ts.isArrayBindingPattern(current)
    || ts.isVariableDeclaration(current)) current = current.parent;
  return ts.isVariableDeclarationList(current) && (current.flags & ts.NodeFlags.Const) !== 0;
};

/** The `const` declaration (or the element of a `const` destructure) the identifier `node` resolves to, or null. */
const constBinder = (node: ts.Identifier): ts.VariableDeclaration | ts.BindingElement | null => {
  const binder = binderOf(node);
  return binder && (ts.isVariableDeclaration(binder) || ts.isBindingElement(binder)) && isConst(binder) ? binder : null;
};

/** The member a `const` destructure element takes (`pid` in `{ pid: me }`), with its pattern's value; else null. */
const destructured = (binder: ts.BindingElement): { member: string; from: ts.Expression } | null => {
  const key = binder.propertyName ?? binder.name;
  const pattern = binder.parent;
  if (binder.dotDotDotToken || !(ts.isIdentifier(key) || ts.isStringLiteral(key)) || !ts.isObjectBindingPattern(pattern)
    || !ts.isVariableDeclaration(pattern.parent) || !pattern.parent.initializer) return null;
  return { member: key.text, from: pattern.parent.initializer };
};

/** `globalThis` or `global` itself, or a `const` that the scope walk resolves to one (`const g = globalThis as X`). */
const isHolder = (node: ts.Expression, depth = 0): boolean => {
  const value = strip(node);
  if (!ts.isIdentifier(value) || depth > 8) return false;
  if (GLOBAL_HOLDERS.has(value.text) && isGlobalName(value)) return true;
  const binder = constBinder(value);
  return !!binder && ts.isVariableDeclaration(binder) && !!binder.initializer && isHolder(binder.initializer, depth + 1);
};

/**
 * `process` as the global (a local of the name, such as a prop or a parameter, is not), `<holder>.process`, or a
 * `const` that destructures `process` from a holder (`const { process: p } = globalThis`) (r2 A2).
 */
const isProcessRoot = (node: ts.Expression): boolean => {
  if (isMemberAccess(node)) return memberName(node) === 'process' && isHolder(node.expression);
  if (!ts.isIdentifier(node)) return false;
  if (node.text === 'process' && isGlobalName(node)) return true;
  const binder = isDeclarationName(node) ? null : constBinder(node);
  const taken = binder && ts.isBindingElement(binder) ? destructured(binder) : null;
  return !!taken && taken.member === 'process' && isHolder(taken.from);
};

const PROCESS_SPEC: IValueSpec = {
  label: 'process',
  isModule: (specifier) => PROCESS_MODULES.has(specifier),
  inner: new Set(['default']),
  isRoot: isProcessRoot,
  holder: { is: (node) => isHolder(node), member: 'process' },
};

/** The process bindings of `sf`. */
export const processBindings = (sf: ts.SourceFile): IBindings => bindings(sf, PROCESS_SPEC);

const isZero = (node: ts.Expression | undefined): boolean => !!node && ts.isNumericLiteral(strip(node)) && (strip(node) as ts.NumericLiteral).text === '0';

/**
 * Whether `node` is process, resolved by the scope walk and never by a name (r3 nit): a process root, its `default`,
 * a load of the process module, a default or namespace import of it, or a `const` that holds one of those.
 */
const isProcessByScope = (node: ts.Expression, depth = 0): boolean => {
  const value = strip(node);
  if (depth > 8) return false;
  if (isProcessRoot(value) || isLoad(value, PROCESS_SPEC.isModule)) return true;
  if (isMemberAccess(value)) return memberName(value) === 'default' && isProcessByScope(value.expression, depth + 1);
  if (!ts.isIdentifier(value) || isDeclarationName(value)) return false;
  const binder = binderOf(value);
  if (binder && ts.isImportDeclaration(binder)) {
    const clause = binder.importClause;
    const named = clause?.namedBindings;
    return PROCESS_SPEC.isModule(literalText(binder.moduleSpecifier) ?? '')
      && (clause?.name?.text === value.text || (!!named && ts.isNamespaceImport(named) && named.name.text === value.text));
  }
  return !!binder && ts.isVariableDeclaration(binder) && isConst(binder) && !!binder.initializer
    && isProcessByScope(binder.initializer, depth + 1);
};

/**
 * Whether `node` is the server's own pid (r2 A1): `<process>.pid` itself (process resolved by scope), or a name the scope walk resolves to a
 * `const` that holds it (`const { pid } = process`, `const me = process.pid`). A name match elsewhere in the file is not.
 */
export const isOwnPid = (node: ts.Expression, depth = 0): boolean => {
  const value = strip(node);
  if (isMemberAccess(value)) return memberName(value) === 'pid' && isProcessByScope(value.expression);
  if (!ts.isIdentifier(value) || depth > 8) return false;
  const binder = constBinder(value);
  if (!binder) return false;
  if (ts.isVariableDeclaration(binder)) return !!binder.initializer && isOwnPid(binder.initializer, depth + 1);
  const taken = destructured(binder);
  return !!taken && taken.member === 'pid' && isProcessByScope(taken.from);
};

/**
 * Each `kill` of a process value that sends a real signal to another process in `sf` (S5b2). Allowed: a liveness probe
 * (`kill(pid, 0)`) and a signal to the server's own process (`kill(process.pid, ...)`, a re-raised signal).
 */
export const processKills = (sf: ts.SourceFile, b: IBindings = processBindings(sf)): string[] =>
  memberUses(sf, b, new Set(['kill']), (use) => {
    const call = calleeCall(use);
    if (call && (isZero(call.arguments[1]) || (call.arguments[0] && isOwnPid(call.arguments[0])))) return null;
    return ' with a signal';
  });

// ---- the agent side ----

/** `agentSide()`: a call of the agent-side module's `agentSide`, bound or through the module. */
const isAgentSideCall = (node: ts.Expression, b: IBindings): boolean =>
  ts.isCallExpression(node) && memberOf(node.expression, b) === 'agentSide';

const AGENT_SIDE_SPEC: IValueSpec = {
  label: 'agent side', isModule: (specifier) => /(^|\/)agent-side$/.test(specifier), inner: new Set(), isRoot: isAgentSideCall,
};

/** Each use of the agent side's `files` in `sf`, as `<file>:<line> <what>`: the one-side rule of the server stores. */
export const agentSideFiles = (sf: ts.SourceFile): string[] =>
  memberUses(sf, bindings(sf, AGENT_SIDE_SPEC), new Set(['files']));

// ---- /proc paths (S5b2-2b) ----

/** The fs calls that read a path (S5b2-2b): each is judged on its first argument, a /proc path or not. */
export const PROC_READ_CALLS = new Set([
  'readFile', 'readFileSync', 'readlink', 'readlinkSync', 'stat', 'statSync', 'lstat', 'lstatSync', 'access', 'accessSync',
  'exists', 'existsSync', 'readdir', 'readdirSync', 'opendir', 'opendirSync', 'realpath', 'realpathSync', 'open', 'openSync',
  'createReadStream',
]);

/** The host-wide /proc files the server reads itself: no process's file. */
export const PROC_HOST_FILES = new Set(['/proc/uptime', '/proc/mounts', '/proc/meminfo', '/proc/loadavg', '/proc/sys/kernel/random/boot_id']);

const PROC_HEAD = /^\/proc(\/|$)/;

/** One part of a path expression: static text, or an expression whose value the scan does not know. */
type TPathPart = { text: string } | { expr: ts.Expression };

const isPlus = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** A `path.join(...)` or `path.resolve(...)` call. */
const isPathJoin = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
  && node.expression.expression.text === 'path' && ['join', 'resolve'].includes(node.expression.name.text);

/** The parts of a literal, a template, a `+` chain or a path join, in order; null for any other expression. */
const pathParts = (node: ts.Expression): TPathPart[] | null => {
  const value = strip(node);
  if (ts.isStringLiteralLike(value)) return [{ text: value.text }];
  if (ts.isTemplateExpression(value)) {
    return [{ text: value.head.text }, ...value.templateSpans.flatMap((span): TPathPart[] => [{ expr: span.expression }, { text: span.literal.text }])];
  }
  if (isPlus(value)) {
    const part = (side: ts.Expression): TPathPart[] => pathParts(side) ?? [{ expr: side }];
    return [...part(value.left), ...part(value.right)];
  }
  if (isPathJoin(value) && value.arguments.length > 0) {
    const parts: TPathPart[] = [];
    value.arguments.forEach((arg, index) => {
      if (index > 0) parts.push({ text: '/' });
      parts.push(...(pathParts(arg) ?? [{ expr: arg }]));
    });
    return parts;
  }
  return null;
};

/**
 * Whether the parts name a /proc path the server may not read itself: their leading static text matches ^/proc(/|$).
 * Allowed: the server's own process (`/proc/self` or a literal head `/proc/self/`, never `/proc/selfX` or a
 * substitution after `/proc/self`; a substitution right after `/proc/` that `isOwnPid` resolves by scope), and the
 * exact host files of PROC_HOST_FILES.
 */
const isProcPath = (parts: readonly TPathPart[]): boolean => {
  let raw = '';
  let at = 0;
  for (; at < parts.length && 'text' in parts[at]; at += 1) raw += (parts[at] as { text: string }).text;
  // The path as the kernel reads it (#155 review r1 (2)): `//proc` (a join from '/') is /proc, and a static `..` is
  // resolved, so `/proc/self/../1` is /proc/1.
  const prefix = raw === '' ? '' : path.posix.normalize(raw);
  if (!PROC_HEAD.test(prefix)) return false;
  if (prefix.startsWith('/proc/self/')) return !isOwnSelfPath(prefix.slice('/proc/self/'.length), at === parts.length);
  if (at === parts.length) return prefix !== '/proc/self' && !PROC_HOST_FILES.has(prefix);
  const next = parts[at + 1];
  const ownPid = prefix === '/proc/' && isOwnPid((parts[at] as { expr: ts.Expression }).expr)
    && (next === undefined || ('text' in next && (next.text === '' || next.text.startsWith('/'))));
  return !ownPid;
};

/** The entries of /proc/self that lead out of the server's own process: links to other trees. */
const SELF_WAYS_OUT = new Set(['root', 'cwd', '..']);

/**
 * Whether `rest`, the static text after `/proc/self/`, stays in the server's own process: its first entry is whole
 * (a `/` follows it, or the path ends there) and is not a way out (`root`, `cwd`, `..`). A substitution where that
 * entry stands could name either, so it is not the server's own.
 */
const isOwnSelfPath = (rest: string, ends: boolean): boolean => {
  const slash = rest.indexOf('/');
  const first = slash === -1 ? rest : rest.slice(0, slash);
  const whole = slash !== -1 || ends;
  return whole && first !== '' && !SELF_WAYS_OUT.has(first);
};

/** Whether `node` sits inside a larger path expression (a `+` chain, or a path join after its first argument). */
const insidePath = (node: ts.Node): boolean => {
  let up = node.parent;
  while (up && ts.isParenthesizedExpression(up)) up = up.parent;
  return !!up && (isPlus(up) || isPathJoin(up));
};

/**
 * R1: each /proc path in `sf` that is not the server's own, as `<file>:<line> a /proc path`. A path is a string literal,
 * a template, a `+` chain or a path join, judged as a whole by its leading static text. The syntax tree has no
 * comments, and a shell script whose text does not start with /proc is no path.
 */
export const procPaths = (sf: ts.SourceFile): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isExpression(node) && (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || isPlus(node) || isPathJoin(node))
      && !insidePath(node)) {
      const parts = pathParts(node);
      if (parts && isProcPath(parts)) found.push(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} a /proc path`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

/** Whether `node` is a /proc path, through `const` names to depth 8 (`const f = '/proc/' + p; ...(f)`). */
const holdsProcPath = (node: ts.Expression, depth = 0): boolean => {
  const value = strip(node);
  if (ts.isIdentifier(value)) {
    if (depth >= 8) return false;
    const binder = constBinder(value);
    return !!binder && ts.isVariableDeclaration(binder) && !!binder.initializer && holdsProcPath(binder.initializer, depth + 1);
  }
  const parts = pathParts(value);
  return !!parts && isProcPath(parts);
};

/** R2: each fs read in `sf` whose first argument is a /proc path, as `<file>:<line> <call> of a /proc path`. */
export const fsProcReads = (sf: ts.SourceFile, b: IBindings = fsBindings(sf)): string[] =>
  memberUses(sf, b, PROC_READ_CALLS, (use) => {
    const call = calleeCall(use);
    const first = call?.arguments[0];
    return first && holdsProcPath(first) ? ' of a /proc path' : null;
  });
