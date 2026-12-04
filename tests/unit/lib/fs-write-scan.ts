import ts from 'typescript';

// The fs-write scanner of the S5b1 guard (review r1 F2): every way a module can reach an fs call that writes. A value is
// an fs value when it is the module itself (import default or `* as`, `require`, `import()`), its `promises`, or a name
// bound to one of those (an alias, a destructured binding, a `const { promises: p } = ...`). A write is a reference to a
// write member of an fs value (`fs.writeFile`, `fs['rm']`, `fs.promises.mkdir.call(...)`), a name bound to one, a
// computed member (`fs[name]`, the safe side), or an `open` whose flag can write.

export const FS_MODULES = new Set(['fs', 'fs/promises', 'node:fs', 'node:fs/promises']);

export const WRITE_CALLS = new Set([
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'write', 'writeSync', 'writev', 'writevSync',
  'mkdir', 'mkdirSync', 'mkdtemp', 'mkdtempSync', 'symlink', 'symlinkSync', 'link', 'linkSync',
  'rename', 'renameSync', 'rm', 'rmSync', 'unlink', 'unlinkSync', 'rmdir', 'rmdirSync',
  'chmod', 'chmodSync', 'lchmod', 'lchmodSync', 'fchmod', 'fchmodSync', 'chown', 'chownSync', 'lchown', 'lchownSync',
  'fchown', 'fchownSync', 'utimes', 'utimesSync', 'lutimes', 'lutimesSync', 'futimes', 'futimesSync',
  'truncate', 'truncateSync', 'ftruncate', 'ftruncateSync', 'copyFile', 'copyFileSync', 'cp', 'cpSync',
  'createWriteStream',
]);

/** Calls that write only with a write flag: judged on the flag argument (none: a read). */
export const OPEN_CALLS = new Set(['open', 'openSync']);

const WRITE_FLAG = /O_(WRONLY|RDWR|CREAT|APPEND|TRUNC)/;

const strip = (node: ts.Expression): ts.Expression => {
  let current = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current) || ts.isAsExpression(current)
      || ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression(current)) {
      current = current.expression;
    } else {
      return current;
    }
  }
};

const literalText = (node: ts.Node): string | null =>
  ts.isStringLiteralLike(node) ? node.text : null;

/** Whether a module specifier loads fs: one of `FS_MODULES`, or (whole-tree scan) a local module that re-exports fs. */
export type TIsFs = (specifier: string) => boolean;

const isFsModule: TIsFs = (specifier) => FS_MODULES.has(specifier);

/** A `require('fs')` or `import('fs')` call. */
const isFsLoad = (node: ts.Expression, isFs: TIsFs): boolean =>
  ts.isCallExpression(node) && node.arguments.length >= 1 && literalText(node.arguments[0]) !== null
  && isFs(literalText(node.arguments[0]) as string)
  && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'));

interface IBindings {
  isFs: TIsFs;
  namespaces: Set<string>;
  writes: Set<string>;
  opens: Set<string>;
  modules: string[];
}

const memberName = (node: ts.Expression): string | null => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return literalText(node.argumentExpression);
  return null;
};

const isFsValue = (node: ts.Expression, b: IBindings): boolean => {
  const value = strip(node);
  if (ts.isIdentifier(value)) return b.namespaces.has(value.text);
  if (isFsLoad(value, b.isFs)) return true;
  if ((ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))
    && ['promises', 'default'].includes(memberName(value) ?? '')) return isFsValue(value.expression, b);
  return false;
};

const bindName = (b: IBindings, member: string, local: string): boolean => {
  const before = b.namespaces.size + b.writes.size + b.opens.size;
  if (member === 'promises' || member === 'default') b.namespaces.add(local);
  else if (WRITE_CALLS.has(member)) b.writes.add(local);
  else if (OPEN_CALLS.has(member)) b.opens.add(local);
  return b.namespaces.size + b.writes.size + b.opens.size !== before;
};

/** The fs bindings of `sf`, to a fixed point (an alias of an alias). */
export const fsBindings = (sf: ts.SourceFile, isFs: TIsFs = isFsModule): IBindings => {
  const b: IBindings = { isFs, namespaces: new Set(), writes: new Set(), opens: new Set(), modules: [] };
  const declare = (name: ts.BindingName, init: ts.Expression): boolean => {
    let changed = false;
    if (isFsValue(init, b)) {
      if (ts.isIdentifier(name)) {
        if (!b.namespaces.has(name.text)) { b.namespaces.add(name.text); changed = true; }
      } else if (ts.isObjectBindingPattern(name)) {
        for (const el of name.elements) {
          const member = el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName))
            ? el.propertyName.text : (ts.isIdentifier(el.name) ? el.name.text : '');
          if (ts.isIdentifier(el.name)) changed = bindName(b, member, el.name.text) || changed;
        }
      }
      return changed;
    }
    const value = strip(init);
    const member = memberName(value);
    if (member && (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))
      && isFsValue(value.expression, b) && ts.isIdentifier(name)) {
      changed = bindName(b, member, name.text) || changed;
    }
    return changed;
  };
  let changed = true;
  for (let round = 0; changed && round < 8; round += 1) {
    changed = false;
    const visit = (node: ts.Node) => {
      if (round === 0 && ts.isImportDeclaration(node) && literalText(node.moduleSpecifier) !== null
        && isFs(literalText(node.moduleSpecifier) as string)) {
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
      if (round === 0 && ts.isCallExpression(node) && isFsLoad(node, isFs)) b.modules.push(literalText(node.arguments[0]) as string);
      if (ts.isVariableDeclaration(node) && node.initializer) changed = declare(node.name, node.initializer) || changed;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
        changed = declare(node.left, node.right) || changed;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return b;
};

/** Whether the `open` at `callee` can write: its call's flag argument (none: a read; unknown: a write). */
const openWrites = (callee: ts.Node): boolean => {
  const call = callee.parent;
  if (!ts.isCallExpression(call) || call.expression !== callee) return true;
  const flag = call.arguments[1];
  if (!flag) return false;
  const text = literalText(flag);
  if (text !== null) return /[wa+]/.test(text);
  const source = flag.getText();
  if (WRITE_FLAG.test(source)) return true;
  return !/O_RDONLY/.test(source);
};

const isDeclarationName = (node: ts.Identifier): boolean => {
  const parent = node.parent;
  return (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)
    || (ts.isBindingElement(parent) && parent.name === node) || (ts.isVariableDeclaration(parent) && parent.name === node)
    || (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
    || (ts.isPropertyAccessExpression(parent) && parent.name === node)
    || ts.isPropertyAssignment(parent) && parent.name === node);
};

/** Whether `node` sits in a type (`typeof fsOpen` in `ReturnType<...>`): a type is no call. */
const inTypePosition = (node: ts.Node): boolean => {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isTypeQueryNode(current) || ts.isTypeReferenceNode(current)) return true;
    if (ts.isStatement(current) || ts.isExpressionStatement(current)) return false;
  }
  return false;
};

const WRAPPERS = (node: ts.Node): boolean =>
  ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node)
  || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node);

/**
 * Whether the fs value `node` leaves the places the scanner tracks (review r2 (1)): an fs value may only be read through
 * a member (`fs.x`), bound to a name (`const p = fs`, `p = fs`, a destructure), or exported (`reexportsFs` judges
 * that). Passed as an argument, put in an object or array, returned, or assigned to a property, its writes are lost.
 */
const escapes = (node: ts.Expression): boolean => {
  let child: ts.Node = node;
  let up = node.parent;
  while (up && WRAPPERS(up)) { child = up; up = up.parent; }
  if (!up) return false;
  if ((ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up)) && up.expression === child) return false;
  if (ts.isVariableDeclaration(up) && up.initializer === child) return false;
  if (ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsToken && up.right === child
    && ts.isIdentifier(up.left)) return false;
  if (ts.isExportSpecifier(up) || ts.isExportAssignment(up) || ts.isTypeOfExpression(up)) return false;
  return true;
};

/** Each write in `sf`, as `<file>:<line> <what>`. */
export const fsWrites = (sf: ts.SourceFile, b: IBindings = fsBindings(sf)): string[] => {
  const found: string[] = [];
  const at = (node: ts.Node, what: string) =>
    found.push(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} ${what}`);
  const visit = (node: ts.Node) => {
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isFsValue(node.expression, b)) {
      const member = memberName(node);
      if (member === null) at(node, 'a computed fs member');
      else if (WRITE_CALLS.has(member)) at(node, member);
      else if (OPEN_CALLS.has(member) && openWrites(node)) at(node, `${member} with a write flag`);
    }
    if (ts.isExpression(node) && !(ts.isIdentifier(node) && (isDeclarationName(node) || inTypePosition(node)))
      && isFsValue(node, b) && escapes(node)) {
      at(node, 'an fs value that leaves a member access');
    }
    if (ts.isIdentifier(node) && !isDeclarationName(node) && !inTypePosition(node)) {
      if (b.writes.has(node.text)) at(node, node.text);
      else if (b.opens.has(node.text) && openWrites(node)) at(node, `${node.text} with a write flag`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

/**
 * Whether `sf` hands fs on to other modules (review r1 M1, the local re-export form): `export ... from 'fs'`, `export
 * default fs`, `export { fs }`, or an exported binding that holds an fs value or an fs write.
 */
export const reexportsFs = (sf: ts.SourceFile, b: IBindings): boolean => {
  const bound = (name: string) => b.namespaces.has(name) || b.writes.has(name) || b.opens.has(name);
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier && literalText(node.moduleSpecifier);
      if (spec && b.isFs(spec)) found = true;
      if (!node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
        if (node.exportClause.elements.some((el) => bound((el.propertyName ?? el.name).text))) found = true;
      }
    }
    if (ts.isExportAssignment(node) && (isFsValue(node.expression, b) || (ts.isIdentifier(strip(node.expression)) && bound((strip(node.expression) as ts.Identifier).text)))) found = true;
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
