//? Compare framework `package.json` entries (scripts, dependencies,
//? devDependencies) across a `luckystack update` jump. `update` never edits
//? `package.json`, so this surfaces moved scripts and changed/new/dropped
//? entries in the dump report and console summary.

import fs from 'node:fs';
import path from 'node:path';

export const PACKAGE_JSON_SECTIONS = ['scripts', 'dependencies', 'devDependencies'] as const;
export type PackageJsonSection = (typeof PACKAGE_JSON_SECTIONS)[number];

export interface PackageJsonShape {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export type PackageJsonChangeKind = 'changed' | 'added' | 'dropped';
export type PackageJsonGuidance = 'replace' | 'review' | 'add' | 'remove';

export interface PackageJsonChange {
  section: PackageJsonSection;
  key: string;
  kind: PackageJsonChangeKind;
  oldValue?: string;
  newValue?: string;
  appValue?: string;
  guidance: PackageJsonGuidance;
  /** Extra context when no base render was available (e.g. removed script path). */
  reason?: string;
}

const CARET_SEMVER = /^\^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const SCRIPT_PATH_REF = /\bscripts\/[A-Za-z0-9_./-]+/g;

const isLuckyStackCaretBump = (
  section: PackageJsonSection,
  key: string,
  oldValue: string,
  newValue: string,
): boolean =>
  section !== 'scripts'
  && key.startsWith('@luckystack/')
  && CARET_SEMVER.test(oldValue)
  && CARET_SEMVER.test(newValue);

export const readPackageJsonFile = (dir: string): PackageJsonShape | null => {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as PackageJsonShape;
  } catch {
    return null;
  }
};

/**
 * Diff `basePkg` -> `freshPkg` across `scripts`, `dependencies` and
 * `devDependencies`, annotated with whether `appPkg` still has the old value
 * (replace it) or its own value (review it). Ignores `@luckystack/*` `^x.y.z`
 * version bumps.
 */
export const diffPackageJsonWithBase = ({
  appPkg,
  basePkg,
  freshPkg,
}: {
  appPkg: PackageJsonShape;
  basePkg: PackageJsonShape;
  freshPkg: PackageJsonShape;
}): PackageJsonChange[] => {
  const changes: PackageJsonChange[] = [];

  for (const section of PACKAGE_JSON_SECTIONS) {
    const baseEntries = basePkg[section] ?? {};
    const freshEntries = freshPkg[section] ?? {};
    const appEntries = appPkg[section] ?? {};
    const keys = [...new Set([...Object.keys(baseEntries), ...Object.keys(freshEntries)])].toSorted(
      (a, b) => a.localeCompare(b),
    );

    for (const key of keys) {
      const oldValue = baseEntries[key];
      const newValue = freshEntries[key];
      const appValue = appEntries[key];
      if (oldValue === newValue) continue;

      if (oldValue !== undefined && newValue !== undefined) {
        if (isLuckyStackCaretBump(section, key, oldValue, newValue)) continue;
        if (appValue === newValue) continue;
        changes.push({
          section,
          key,
          kind: 'changed',
          oldValue,
          newValue,
          appValue,
          guidance: appValue === oldValue ? 'replace' : 'review',
        });
        continue;
      }

      if (oldValue === undefined && newValue !== undefined) {
        if (appValue === newValue) continue;
        changes.push({
          section,
          key,
          kind: 'added',
          newValue,
          appValue,
          guidance: appValue === undefined ? 'add' : 'review',
        });
        continue;
      }

      if (oldValue !== undefined && newValue === undefined) {
        if (appValue === undefined) continue;
        changes.push({
          section,
          key,
          kind: 'dropped',
          oldValue,
          appValue,
          guidance: appValue === oldValue ? 'remove' : 'review',
        });
      }
    }
  }

  return changes;
};

/**
 * Fallback when no base render is available: inspect `appPkg.scripts` entries
 * that reference a `scripts/...` file the fresh render no longer ships, and
 * compare them with `freshPkg.scripts`.
 */
export const diffPackageJsonWithoutBase = ({
  appPkg,
  freshPkg,
  freshRoot,
  freshPaths,
  consumerManifestPaths,
}: {
  appPkg: PackageJsonShape;
  freshPkg: PackageJsonShape;
  freshRoot: string;
  freshPaths: ReadonlySet<string>;
  consumerManifestPaths: ReadonlySet<string>;
}): PackageJsonChange[] => {
  const appScripts = appPkg.scripts ?? {};
  const freshScripts = freshPkg.scripts ?? {};
  const changes: PackageJsonChange[] = [];

  for (const key of Object.keys(appScripts).toSorted((a, b) => a.localeCompare(b))) {
    const appValue = appScripts[key];
    if (typeof appValue !== 'string') continue;

    const matches = appValue.match(SCRIPT_PATH_REF);
    if (!matches) continue;
    const refs = [...new Set(matches)];

    //? Check both the manifest AND freshRoot on disk: app-owned scripts like
    //? `scripts/testAll.ts` are still delivered by the scaffolder even though
    //? they are excluded from the manifest.
    const removedRefs = refs.filter(
      (scriptPath) => !freshPaths.has(scriptPath) && !fs.existsSync(path.join(freshRoot, scriptPath)),
    );
    if (removedRefs.length === 0) continue;

    const freshValue = freshScripts[key];
    const frameworkOwned = freshValue !== undefined || removedRefs.some((ref) => consumerManifestPaths.has(ref));
    if (!frameworkOwned) continue;

    const reason = `references removed ${removedRefs.join(', ')}`;
    if (freshValue !== undefined && freshValue !== appValue) {
      changes.push({
        section: 'scripts',
        key,
        kind: 'changed',
        oldValue: appValue,
        newValue: freshValue,
        appValue,
        guidance: 'review',
        reason,
      });
    } else if (freshValue === undefined) {
      changes.push({
        section: 'scripts',
        key,
        kind: 'dropped',
        oldValue: appValue,
        appValue,
        guidance: 'review',
        reason,
      });
    }
  }

  return changes;
};

const describeAppStatus = (change: PackageJsonChange): string => {
  switch (change.kind) {
    case 'changed': {
      if (change.guidance === 'replace') return 'still has old value — replace it';
      if (change.appValue === undefined) return 'absent in your package.json — review it';
      if (change.reason) return `${change.reason} — replace or review it`;
      return `has your own value (${JSON.stringify(change.appValue)}) — review it`;
    }
    case 'added': {
      if (change.guidance === 'add') return 'not present — add it';
      return `already set to ${JSON.stringify(change.appValue)} — review it`;
    }
    case 'dropped': {
      if (change.guidance === 'remove') return 'still has old value — remove it';
      if (change.reason) return `${change.reason}; key no longer in framework package.json — review it`;
      return `has your own value (${JSON.stringify(change.appValue)}) — review it`;
    }
  }
};

export const formatPackageJsonReportLines = (
  changes: readonly PackageJsonChange[],
  usedBaseRender: boolean,
): string[] => {
  if (changes.length === 0) return [];
  const header = usedBaseRender
    ? 'package.json changes (update never edits package.json — apply these yourself):'
    : 'package.json script changes (no base render — compared app entries referencing removed scripts against the fresh render; update never edits package.json):';
  const lines = [header];

  for (const section of PACKAGE_JSON_SECTIONS) {
    const entries = changes.filter((change) => change.section === section);
    if (entries.length === 0) continue;
    lines.push(`  ${section}:`);
    for (const change of entries) {
      const tag = change.kind === 'changed' ? '' : ` (${change.kind === 'added' ? 'new' : 'dropped'})`;
      lines.push(`    - ${change.key}${tag}:`);
      if (change.oldValue !== undefined) lines.push(`        old: ${JSON.stringify(change.oldValue)}`);
      if (change.newValue !== undefined) lines.push(`        new: ${JSON.stringify(change.newValue)}`);
      lines.push(`        app: ${describeAppStatus(change)}`);
    }
  }

  lines.push('');
  return lines;
};

export const formatPackageJsonConsoleSummary = (changes: readonly PackageJsonChange[]): string[] => {
  if (changes.length === 0) return [];
  const lines = ['package.json changes (not edited automatically — see the report for old/new values):'];
  for (const section of PACKAGE_JSON_SECTIONS) {
    const entries = changes.filter((change) => change.section === section);
    if (entries.length === 0) continue;
    const byKind: string[] = [];
    for (const [kind, label] of [['changed', 'changed'], ['added', 'new'], ['dropped', 'dropped']] as const) {
      const matching = entries.filter((entry) => entry.kind === kind).map((entry) => entry.key);
      if (matching.length > 0) byKind.push(`${String(matching.length)} ${label} (${matching.join(', ')})`);
    }
    lines.push(`  ${section}: ${byKind.join('; ')}`);
  }
  return lines;
};
