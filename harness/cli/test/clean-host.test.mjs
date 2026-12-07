// The pull-request verifier runs the CLI on the image it builds; a host that has not
// installed dependencies must still be able to print help. A static import of an
// encoder shipped in `dependencies` breaks that, so keep the promise covered.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));

// The harness trees the verifier image copies, and no node_modules.
const SHIPPED = ["harness/cli", "harness/skills", "harness/agent-api", "harness/kits/schemas",
  "harness/kits/style-packs", "harness/kits/genre-templates", "harness/kits/engine-templates",
  "package.json", "npm-shrinkwrap.json"];

// Module resolution walks up from the entry file and honours node_modules at every
// ancestor, while NODE_PATH does nothing for ESM `import`. So the copy must not live
// under the checkout: a TMPDIR inside the repo would hand the encoder to the copy and
// let a broken fix pass. Pick a base outside the repository and assert the result.
async function outsideRepoDir(t) {
  const realRepo = await realpath(repo);
  const bases = [process.env.TMPDIR, os.tmpdir(), "/tmp", "/var/tmp"];
  for (const base of bases) {
    if (!base) continue;
    const real = await realpath(base).catch(() => null);
    if (!real) continue;
    if (real === realRepo || real.startsWith(realRepo + path.sep)) continue;
    const dir = await realpath(await mkdtemp(path.join(real, "ga-clean-host-")));
    if (dir === realRepo || dir.startsWith(realRepo + path.sep)) continue;
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }
  throw new Error("no temporary directory outside the repository is available");
}

test("the CLI prints help on a host without installed packages", async (t) => {
  const dir = await outsideRepoDir(t);
  for (const source of SHIPPED) {
    await cp(path.join(repo, source), path.join(dir, source), { recursive: true });
  }
  // Keep the inherited environment from supplying the encoder either.
  const env = { ...process.env, NODE_PATH: "" };
  const ga = (...args) => execFileSync(process.execPath, ["harness/cli/ga.mjs", ...args], { cwd: dir, env, encoding: "utf8" });
  assert.match(ga("help"), /ga <command>/);
  assert.equal(await realpath(ga("where").trim()), dir);
});
