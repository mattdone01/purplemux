// Build-output check (S5d consult ruling (A), part ii): the server's builds hold no site that loads child_process or
// node-pty. Only the local agent side may load them, and it ships as its own entry (dist/agent-local.js), loaded at
// run time in single-user mode and never in service-user mode. scripts/post-build.js runs this check after tsup;
// tests/unit/build/no-spawn.test.ts runs the same scanner on fixtures.

'use strict';

const fs = require('fs');
const path = require('path');

const SPAWN_MODULES = new Set(['child_process', 'node:child_process', 'node-pty']);

/** A fast first pass: text that may hold a site. Only a file that matches is parsed. */
const MAY_HOLD_SITE = /\(\s*(["'`])(node:child_process|child_process|node-pty)\1/;

/**
 * The spawn sites in `text`, each as `<module> at <offset>`: a call whose first argument is a literal that names a
 * spawn module, so `require("child_process")`, `import("node-pty")`, and a bundler's external loader such as
 * Turbopack's `e.x("child_process", ...)`. A script held in a template string (a generated launcher written to disk
 * for another process) is text, not a call of this code, and does not count: the source lock reads it the same way.
 */
const spawnSitesIn = (text) => {
  if (!MAY_HOLD_SITE.test(text)) return [];
  // Loaded only here: the package script runs this check at build time, with the dev dependencies there.
  const ts = require('typescript');
  const sf = ts.createSourceFile('bundle.js', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const found = [];
  const walk = (node) => {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const first = node.arguments[0];
      if (ts.isStringLiteralLike(first) && SPAWN_MODULES.has(first.text)) found.push(`${first.text} at ${node.getStart(sf)}`);
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return found;
};

/** Every .js file under `dir`, sorted; none when `dir` is not there. */
const jsFilesUnder = (dir) => {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
};

/** The server's build files: the tsup bundle and the Next server output. */
const serverBuildFiles = (root) => [
  ...[path.join(root, 'dist', 'server.js')].filter((file) => fs.existsSync(file)),
  ...jsFilesUnder(path.join(root, '.next', 'server')),
];

/**
 * Null when the builds are clean; else the refusal text, measured beside expected. A check that read nothing, or a
 * local side entry with no site (the scanner no longer sees the forms), is a refusal too.
 */
const describeSpawnSites = (rootDir) => {
  const root = path.resolve(rootDir);
  const files = serverBuildFiles(root);
  const control = path.join(root, 'dist', 'agent-local.js');
  const problems = [];
  if (!files.some((file) => file.endsWith(path.join('dist', 'server.js')))) problems.push('measured: no dist/server.js');
  if (!files.some((file) => file.includes(`${path.sep}.next${path.sep}server${path.sep}`))) problems.push('measured: no .next/server/**/*.js');
  if (!fs.existsSync(control)) problems.push('measured: no dist/agent-local.js');
  else if (spawnSitesIn(fs.readFileSync(control, 'utf-8')).length === 0) {
    problems.push('measured: dist/agent-local.js has no spawn site, so the scanner sees none of the forms');
  }
  for (const file of files) {
    const sites = spawnSitesIn(fs.readFileSync(file, 'utf-8'));
    if (sites.length) problems.push(`measured: ${path.relative(root, file)}: ${sites.slice(0, 5).join(', ')}`);
  }
  if (problems.length === 0) return null;
  return [
    '[post-build] REFUSED SPAWN-SITE: a server build loads child_process or node-pty',
    ...problems.map((line) => `  ${line}`),
    `  expected: ${files.length} server build files with no site; dist/agent-local.js with at least one`,
  ].join('\n');
};

module.exports = { SPAWN_MODULES, spawnSitesIn, serverBuildFiles, describeSpawnSites };
