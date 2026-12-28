//? Resolve an installed package's ESM entrypoint relative to a consumer project
//? root (`cwd`), walking up `node_modules` for hoisted workspaces.
//?
//? Unlike `createRequire().resolve()`, this honours ESM-only `exports` maps
//? (`{ "import": "./dist/..." }`) and never falls back to `@luckystack/devkit`'s
//? own installation tree when a package is absent from the consumer project.

import fs from 'node:fs';
import path from 'node:path';

interface PackageJsonExports {
  main?: unknown;
  exports?: unknown;
}

const pickExportTarget = (entry: unknown): string | null => {
  if (typeof entry === 'string') return entry;
  if (typeof entry !== 'object' || entry === null) return null;
  const record = entry as Record<string, unknown>;
  for (const condition of ['import', 'node', 'default']) {
    const candidate = record[condition];
    if (typeof candidate === 'string') return candidate;
    if (typeof candidate === 'object' && candidate !== null) {
      const nested = pickExportTarget(candidate);
      if (nested) return nested;
    }
  }
  return null;
};

const readPackageEntry = (pkgDir: string, subpath: string): string | null => {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  let pkg: PackageJsonExports;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as PackageJsonExports;
  } catch {
    return null;
  }

  let target: string | null = null;
  if (pkg.exports !== undefined) {
    if (typeof pkg.exports === 'string') {
      if (subpath === '.') target = pkg.exports;
    } else if (typeof pkg.exports === 'object' && pkg.exports !== null) {
      const exportsMap = pkg.exports as Record<string, unknown>;
      if (Object.hasOwn(exportsMap, subpath)) {
        target = pickExportTarget(exportsMap[subpath]);
      } else if (subpath === '.' && !Object.keys(exportsMap).some((key) => key.startsWith('.'))) {
        target = pickExportTarget(exportsMap);
      }
    }
  } else if (subpath === '.' && typeof pkg.main === 'string') {
    target = pkg.main;
  }

  if (!target) return null;
  const resolved = path.resolve(pkgDir, target);
  return fs.existsSync(resolved) ? resolved : null;
};

export const resolveProjectPackageEntry = (
  cwd: string,
  packageName: string,
  subpath = '.',
): string | null => {
  const pkgSegments = packageName.split('/');
  let current = path.resolve(cwd);
  let previous = '';
  while (current !== previous) {
    const pkgDir = path.join(current, 'node_modules', ...pkgSegments);
    if (fs.existsSync(path.join(pkgDir, 'package.json'))) {
      return readPackageEntry(pkgDir, subpath);
    }
    previous = current;
    current = path.dirname(current);
  }
  return null;
};
