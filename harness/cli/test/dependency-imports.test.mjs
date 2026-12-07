import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dynamicImports, eagerLeaks, HEAVY_PACKAGES, staticImports } from '../lib/dependency-imports.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const lib = path.join(repo, 'harness', 'cli', 'lib');

test('static imports and re-exports are told apart from lazy ones', () => {
  const source = [
    "import sharp from 'sharp';",
    "import { readFileSync } from 'node:fs';",
    "import { a } from './a.mjs';",
    "export { default } from 'sharp';",
    "export * from 'sharp';",
    "const lazy = async (...args) => (await import('sharp')).default(...args);",
  ].join('\n');
  assert.deepEqual(staticImports(source), ['sharp', 'sharp', 'sharp']);
  assert.deepEqual(dynamicImports(source), ['sharp']);
  assert.deepEqual(staticImports("import { setTimeout as delay } from 'node:timers/promises';"), []);
  assert.deepEqual(staticImports("import './side-effect.mjs';"), []);
});

test('the eager graph from ga.mjs never loads an image encoder statically', () => {
  const leaks = eagerLeaks(path.join(repo, 'harness', 'cli', 'ga.mjs'));
  assert.deepEqual(leaks.map(({ file, package: name }) => `${path.relative(repo, file)} imports ${name}`), []);
  assert.ok(HEAVY_PACKAGES.includes('sharp'));
});

test('every module that decodes pixels loads the encoder on first use', () => {
  for (const name of ['notext.mjs', 'judge.mjs']) {
    const source = readFileSync(path.join(lib, name), 'utf8');
    assert.deepEqual(staticImports(source), [], `${name} must not import an encoder statically`);
    assert.ok(dynamicImports(source).includes('sharp'), `${name} must import sharp lazily`);
  }
});

test('a static encoder import behind a relative hop is reported with its file', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ga-eager-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'entry.mjs'), "import { draw } from './draw.mjs';\n");
  writeFileSync(path.join(dir, 'draw.mjs'), "import sharp from 'sharp';\nexport const draw = () => sharp;\n");
  assert.deepEqual(eagerLeaks(path.join(dir, 'entry.mjs')), [{ file: path.join(dir, 'draw.mjs'), package: 'sharp' }]);
});

test('a re-export behind a relative hop is reported too', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ga-eager-reexport-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'entry.mjs'), "import { draw } from './reexport.mjs';\n");
  writeFileSync(path.join(dir, 'reexport.mjs'), "export { default as draw } from 'sharp';\n");
  assert.deepEqual(eagerLeaks(path.join(dir, 'entry.mjs')), [{ file: path.join(dir, 'reexport.mjs'), package: 'sharp' }]);
});
