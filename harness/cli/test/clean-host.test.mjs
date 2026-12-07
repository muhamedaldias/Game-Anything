// The pull-request verifier runs the CLI on the image it builds; a host that has not
// installed dependencies must still be able to print help. A static import of an
// encoder shipped in `dependencies` breaks that, so keep the promise covered.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

// The harness trees the verifier image copies, and no node_modules.
const SHIPPED = ['harness/cli', 'harness/skills', 'harness/agent-api', 'harness/kits/schemas',
  'harness/kits/style-packs', 'harness/kits/genre-templates', 'harness/kits/engine-templates',
  'package.json', 'npm-shrinkwrap.json'];

test('the CLI prints help on a host without installed packages', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ga-clean-host-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const source of SHIPPED) {
    await cp(path.join(repo, source), path.join(dir, source), { recursive: true });
  }
  // Keep module resolution inside the copy: an inherited path must not supply the encoder.
  const env = { ...process.env, NODE_PATH: '' };
  const ga = (...args) => execFileSync(process.execPath, ['harness/cli/ga.mjs', ...args], { cwd: dir, env, encoding: 'utf8' });
  assert.match(ga('help'), /ga <command>/);
  assert.equal(await realpath(ga('where').trim()), dir);
});
