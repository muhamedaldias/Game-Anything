// Keep packages the pull-request verifier cannot install out of the module graph
// that `ga.mjs` loads eagerly, so `ga help` works on a host with no dependencies.
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Image encoding belongs to build and review commands, not to the help screen.
export const HEAVY_PACKAGES = ['sharp'];

// A static import and a re-export both load the module eagerly; `import('x')` does not.
const STATIC = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\sfrom\s*)?['"]([^'"]+)['"]/g;
const DYNAMIC = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const PACKAGE = /^(?:@[\w.-]+\/)?[\w.-]+$/;

const specifiers = (source, pattern) => [...source.matchAll(pattern)].map(([, value]) => value);

/** Every specifier a static `import` or `export ... from` names. */
export const staticSpecifiers = (source) => specifiers(source, STATIC);

/** Every specifier an `import(...)` names. */
export const dynamicSpecifiers = (source) => specifiers(source, DYNAMIC);

/** Package specifiers loaded eagerly by a static `import` or `export ... from`. */
export const staticImports = (source) => staticSpecifiers(source).filter((value) => PACKAGE.test(value));

/** Package specifiers loaded lazily with `import(...)`. */
export const dynamicImports = (source) => dynamicSpecifiers(source).filter((value) => PACKAGE.test(value));

/**
 * Follow the eager import graph from `entry` and list every file that reaches one of
 * `packages` statically. Lazy imports are not followed: a command may load those only
 * when it runs.
 */
export function eagerLeaks(entry, packages = HEAVY_PACKAGES) {
  const seen = new Set();
  const queue = [entry];
  const leaks = [];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    let source;
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const specifier of staticSpecifiers(source)) {
      if (packages.includes(specifier)) leaks.push({ file, package: specifier });
      else if (specifier.startsWith('.')) queue.push(path.resolve(path.dirname(file), specifier));
    }
  }
  return leaks;
}
