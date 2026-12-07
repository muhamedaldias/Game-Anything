// The pull-request verifier runs the CLI on the image it builds; a host that has
// not installed dependencies must still be able to print help. Keep that promise
// covered, because a static import of an encoder shipped in `dependencies` breaks it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

test('the CLI prints help on a host without installed packages', {
  skip: !process.env.GA_CLEAN_HOST && 'set GA_CLEAN_HOST=1 to run; it copies the CLI without node_modules',
}, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ga-clean-host-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Copy the harness the image ships, without node_modules.
  for (const source of ['harness', 'package.json', 'npm-shrinkwrap.json']) {
    await cp(path.join(repo, source), path.join(dir, source), { recursive: true });
  }
  const help = execFileSync(process.execPath, ['harness/cli/ga.mjs', 'help'], { cwd: dir, encoding: 'utf8' });
  assert.match(help, /ga <command>/);
  const where = execFileSync(process.execPath, ['harness/cli/ga.mjs', 'where'], { cwd: dir, encoding: 'utf8' });
  assert.equal(where.trim(), dir);
});
