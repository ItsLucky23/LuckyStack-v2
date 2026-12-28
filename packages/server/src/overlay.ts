//? Side-effect-free overlay discovery (`@luckystack/server/overlay`).
//?
//? Kept separate from `bootstrap.ts` and the main barrel so build-time callers
//? (`@luckystack/devkit/bundle`) can read the canonical walk order and file
//? filter without importing `@luckystack/core`'s env loader or Redis handle.

import fs from 'node:fs';
import { isTestDirectory, isTestFile } from '@luckystack/core/test-files';

//? Exported (0.4.2): `@luckystack/devkit/bundle` imports this at build time so
//? the prod-bundle overlay walk can never drift from the dev walk — a hardcoded
//? copy once silently dropped a slot (cron) from prod.
export const OVERLAY_ORDER = [
  // Core registries first — clients, paths, routing rules. Anything below
  // depends on these being in place.
  'core',
  // Deploy + services topology — needed by the router but harmless for
  // single-instance deploys.
  'deploy',
  // Auth — OAuth providers + user adapter sit on top of core.
  'login',
  // Transactional email sender registration (optional @luckystack/email).
  'email',
  // Sentry / docs-ui / presence sit on top of core but don't block boot.
  'sentry',
  'presence',
  // Cron jobs — `registerCronJob(...)` calls in `luckystack/cron/*.ts` lazily
  // start the leader-elected scheduler (optional @luckystack/cron).
  'cron',
  'docs-ui',
  // Server overlay last — typically empty, but a place to wire framework
  // hooks (`registerHook('onSocketConnect', ...)` etc.) before listen().
  'server',
];

export interface OverlayEntries {
  /** Files to import, in load order: `index.*` first, then the rest alphabetically. */
  fileNames: string[];
  /**
   * Subdirectories the flat walk skipped, minus conventional test folders.
   * The caller warns about these — silently dropping them meant overlay code
   * one level down simply never ran, with nothing to point at.
   */
  ignoredDirectoryNames: string[];
}

/**
 * Decide what a single overlay package folder contributes. Exported because
 * both the runtime walk and `@luckystack/devkit/bundle` must agree exactly:
 * a file the bundler includes but the loader skips (or the reverse) is a
 * dev/prod divergence, which is the defect class ADR 0046 exists for.
 */
export const collectOverlayEntries = (packageDir: string): OverlayEntries => {
  const indexCandidates = ['index.ts', 'index.js'];
  const entries = fs.readdirSync(packageDir, { withFileTypes: true })
    .toSorted((left, right) => left.name.localeCompare(right.name));

  const ignoredDirectoryNames: string[] = [];
  const rest: string[] = [];

  for (const entry of entries) {
    if (entry.isDirectory()) {
      //? Conventional test folders are supposed to be ignored — no warning.
      if (!isTestDirectory(entry.name)) ignoredDirectoryNames.push(entry.name);
      continue;
    }

    if (indexCandidates.includes(entry.name)) continue;
    if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.js')) continue;
    //? A test file here would be imported at boot AND bundled into the
    //? production server. One that only performs side effects would quietly
    //? change production behaviour rather than fail loudly.
    if (isTestFile(entry.name)) continue;

    rest.push(entry.name);
  }

  //? `index.*` first: it is the conventional place to register the things the
  //? sibling files then extend.
  const indexFileNames = indexCandidates.filter((candidate) =>
    entries.some((entry) => entry.isFile() && entry.name === candidate));

  return { fileNames: [...indexFileNames, ...rest], ignoredDirectoryNames };
};
