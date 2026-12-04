#!/usr/bin/env node
// Builds native/peercred (service-user mode, S5c; design §R3c-3) with the node-gyp that ships inside npm, against the
// headers of the node that runs this script (or --nodedir=DIR): no download, no new dependency. Linux only.
// Usage: node scripts/build-peercred.cjs [--nodedir=DIR] [--out=DIR]
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const arg = (name) => process.argv.slice(2).find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

if (process.platform !== 'linux') {
  process.stderr.write('build-peercred: Linux only (SO_PEERCRED); nothing built\n');
  process.exit(0);
}

const nodeDir = path.resolve(arg('nodedir') ?? path.join(path.dirname(process.execPath), '..'));
const header = path.join(nodeDir, 'include', 'node', 'node_api.h');
if (!fs.existsSync(header)) {
  process.stderr.write(`build-peercred: no ${header}; pass --nodedir=<the node install root>\n`);
  process.exit(1);
}
const gyp = path.join(nodeDir, 'lib', 'node_modules', 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
if (!fs.existsSync(gyp)) {
  process.stderr.write(`build-peercred: no node-gyp at ${gyp}\n`);
  process.exit(1);
}
const source = path.resolve(__dirname, '..', 'native', 'peercred');
const out = path.resolve(arg('out') ?? source);
if (out !== source) {
  fs.mkdirSync(out, { recursive: true });
  for (const file of ['peercred.c', 'binding.gyp']) fs.copyFileSync(path.join(source, file), path.join(out, file));
}
execFileSync(process.execPath, [gyp, 'rebuild', `--nodedir=${nodeDir}`, `--directory=${out}`, '--loglevel=warn'], { stdio: 'inherit' });
process.stdout.write(`${path.join(out, 'build', 'Release', 'peercred.node')}\n`);
