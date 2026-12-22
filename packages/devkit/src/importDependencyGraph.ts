import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import {
  ROOT_DIR,
  getGeneratedApiSchemasPath,
  getGeneratedSocketTypesPath,
  getServerFunctionDirs,
  getSharedDir,
  getSrcDir,
  isTestDirectory,
  isTestFile,
} from '@luckystack/core';

import { getOrInit } from './internal/mapUtils';
import { isRouteSurfaceFile } from './routeNamingValidation';
import { apiMarkerSegment, syncMarkerSegment } from './routingRules';
import { getServerProgramFiles } from './typeMap/tsApi';

const SUPPORTED_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts'];

const normalizePath = (value: string): string => path.resolve(value).replaceAll('\\', '/');

const isSupportedScriptFile = (value: string): boolean => {
  return SUPPORTED_EXTENSIONS.some((extension) => value.endsWith(extension));
};

const existsFile = (value: string): boolean => {
  try {
    return fs.existsSync(value) && fs.statSync(value).isFile();
  } catch {
    return false;
  }
};

const existsDirectory = (value: string): boolean => {
  try {
    return fs.existsSync(value) && fs.statSync(value).isDirectory();
  } catch {
    return false;
  }
};

const collectScriptFiles = (dir: string, output: Set<string>, visited = new Set<string>()): void => {
  if (!existsDirectory(dir)) {
    return;
  }

  // Resolve the real path to detect symlink cycles before descending.
  let realDir: string;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return;
  }
  if (visited.has(realDir)) return;
  visited.add(realDir);

  //? A branch switch can remove the directory after the check above.
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    // Skip node_modules to avoid crawling installed packages.
    if (entry.name === 'node_modules') continue;

    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory() || entry.isSymbolicLink()) {
      if (existsDirectory(fullPath)) {
        collectScriptFiles(fullPath, output, visited);
      }
      continue;
    }

    const normalizedPath = normalizePath(fullPath);
    if (isSupportedScriptFile(normalizedPath)) {
      output.add(normalizedPath);
    }
  }
};

interface ScannedSource {
  mtimeMs: number;
  specifiers: string[];
}

//? Finds the module name after `from`, `import`, `import(` and `require(`,
//? also with comments in between. Two rules behind its shape:
//?   - It may match text in a string or comment, but must not skip a real
//?     import: an extra edge costs one needless reload, a missing one leaves
//?     a route on old code or types without any sign of it.
//?   - Nothing in it spans from the keyword to a far-away quote. A pattern
//?     that did (`import … from`) rescanned the rest of the file for every
//?     `export`, which took seconds on a large file.
const GAP = String.raw`(?:\s|//[^\n]*\n|/\*[^*]*\*+(?:[^/*][^*]*\*+)*/)*`;
const IMPORT_SPECIFIER = new RegExp(String.raw`\b(?:from|import|(import|require)${GAP}\()${GAP}(?:'([^'\n]+)'|"([^"\n]+)"|\x60([^\x60\n]+)\x60)`, 'g');

export const extractImportSpecifiers = (source: string): string[] => {
  const specifiers = new Set<string>();
  for (const [, call, single, double, template] of source.matchAll(IMPORT_SPECIFIER)) {
    //? Only a call takes a template, and a computed one (`./${name}`) names no file.
    const specifier = single ?? double ?? (call && !template?.includes('${') ? template : undefined);
    if (specifier) specifiers.add(specifier);
  }
  return [...specifiers];
};

//? Reverse-dependency lookups happen on every save round. Re-reading every
//? file per round adds tens of ms of synchronous IO, so cache per file by
//? mtime: unchanged files reuse the prior scan.
const scanCache = new Map<string, ScannedSource>();

const scanSource = (filePath: string): ScannedSource => {
  try {
    const { mtimeMs } = fs.statSync(filePath);
    const cached = scanCache.get(filePath);
    if (cached?.mtimeMs === mtimeMs) return cached;

    const source = fs.readFileSync(filePath, 'utf8');
    const scanned: ScannedSource = {
      mtimeMs,
      specifiers: extractImportSpecifiers(source),
    };
    scanCache.set(filePath, scanned);
    return scanned;
  } catch {
    scanCache.delete(filePath);
    return { mtimeMs: 0, specifiers: [] };
  }
};

export const invalidateGraphForFile = (absolutePath: string): void => {
  scanCache.delete(normalizePath(absolutePath));
};

//? Every file an extensionless import can mean, TypeScript sources first. ESM
//? style `./x.js` names the `./x.ts` next to it.
const resolutionCandidates = (basePath: string): string[] => {
  const suffixes = [...SUPPORTED_EXTENSIONS, '.d.ts'];
  return [
    basePath.replace(/\.([cm]?)js$/, '.$1ts'),
    basePath.replace(/\.jsx?$/, '.tsx'),
    basePath,
    ...suffixes.map((suffix) => `${basePath}${suffix}`),
    ...suffixes.map((suffix) => `${basePath}/index${suffix}`),
  ];
};

//? One resolver per graph build: many files import the same modules, so each
//? path is looked up once. An import it cannot resolve is a package, or an
//? alias from the project's own tsconfig that it does not know.
const createImportResolver = (knownFiles: ReadonlySet<string>) => {
  const filesByBase = new Map<string, string | undefined>();
  //? The scaffold's aliases for the configured dirs. Every other alias it ships
  //? (`config`, `server/*`, `luckystack/*`, a renamed srcDir) is a root path.
  const aliasedDirs = new Map([['src', getSrcDir()], ['@', getSrcDir()], ['shared', getSharedDir()]]);

  const resolveBase = (base: string): string | undefined => {
    const basePath = normalizePath(base);
    if (!filesByBase.has(basePath)) {
      const candidates = resolutionCandidates(basePath);
      filesByBase.set(basePath, candidates.find((file) => knownFiles.has(file)) ?? candidates.find((file) => existsFile(file)));
    }
    return filesByBase.get(basePath);
  };

  return (importerPath: string, specifier: string): string | undefined => {
    if (isBuiltin(specifier)) return undefined;
    if (/^\.\.?(?:\/|$)/.test(specifier)) return resolveBase(path.resolve(path.dirname(importerPath), specifier));

    const [alias = '', ...rest] = specifier.split('/');
    const aliasedDir = aliasedDirs.get(alias);
    return (aliasedDir && resolveBase(path.join(aliasedDir, ...rest))) ?? resolveBase(path.join(ROOT_DIR, specifier));
  };
};

//? Honours the configured srcDir and route markers like the rest of devkit,
//? checked on the srcDir-relative path. A helper or test under a marker is
//? not a route; the walk continues through it to the routes that import it.
const isRouteFile = (filePath: string): boolean => {
  const relative = path.relative(getSrcDir(), filePath).replaceAll('\\', '/');
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const markerPath = `/${relative}`;
  return (markerPath.includes(apiMarkerSegment()) || markerPath.includes(syncMarkerSegment()))
    && isRouteSurfaceFile(markerPath);
};

const isInside = (filePath: string, dir: string): boolean => filePath.startsWith(`${normalizePath(dir)}/`);

/** A test file, or any file in a `__tests__` / `__mocks__` folder of the project. */
export const isTestPath = (filePath: string): boolean =>
  isTestFile(filePath) || path.relative(ROOT_DIR, filePath).split(/[/\\]/).some((segment) => isTestDirectory(segment));

const isServerFunctionFile = (filePath: string): boolean =>
  getServerFunctionDirs().some((dir) => isInside(filePath, dir)) && !isTestPath(filePath);

const collectProjectFiles = (): Set<string> => {
  const files = new Set<string>();
  for (const dir of [getSrcDir(), getSharedDir(), ...getServerFunctionDirs()]) {
    collectScriptFiles(dir, files);
  }
  return files;
};

/**
 * Whether one of `readFiles` changed or disappeared since `timeMs`, or a script
 * in the watched dirs was written, which may be a new file.
 */
export const hasSourceChangedSince = (timeMs: number, readFiles: Iterable<string>): boolean =>
  [...readFiles, ...collectProjectFiles()].some(
    (file) => (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) >= timeMs,
  );

//? Maps each file to the files that import it. Starts from the watched dirs and
//? follows imports out of them, so a route that reaches a file only through
//? `server/` or `config.ts` is linked to it as well.
const buildReverseDependencies = (files: Set<string>): Map<string, Set<string>> => {
  const reverseDependencies = new Map<string, Set<string>>();
  const resolveImport = createImportResolver(files);
  //? Devkit's own outputs import from nearly every module and are imported by
  //? nearly every route. Following them would link everything to everything.
  const ownOutputs = new Set([getGeneratedSocketTypesPath(), getGeneratedApiSchemasPath()].map((file) => normalizePath(file)));

  //? A Set visits entries added during iteration, so files found outside the
  //? watched dirs get their own imports read too.
  for (const filePath of files) {
    //? Nothing generated is built from a test.
    if (ownOutputs.has(filePath) || isTestPath(filePath)) continue;
    for (const specifier of scanSource(filePath).specifiers) {
      const importedFile = resolveImport(filePath, specifier);
      if (!importedFile) continue;
      getOrInit(reverseDependencies, importedFile, () => new Set<string>()).add(filePath);
      if (isSupportedScriptFile(importedFile)) files.add(importedFile);
    }
  }

  return reverseDependencies;
};

const collectDependents = (startPaths: string[], reverseDependencies: Map<string, Set<string>>): Set<string> => {
  const reached = new Set(startPaths);
  for (const filePath of reached) {
    for (const importer of reverseDependencies.get(filePath) ?? []) reached.add(importer);
  }
  return reached;
};

export interface AffectedTargets {
  /** Route files that import a changed file, directly or through other files. */
  routes: Set<string>;
  /**
   * Whether the generated types can differ after this change to the CONTENT of
   * existing files. A new file is the caller's to decide: it can take over an
   * import that used to resolve elsewhere, which no lookup here would see.
   */
  typeMapAffected: boolean;
}

/** Looks up everything one save burst affects, with a single graph build. */
export const findAffectedTargets = (changedFilePaths: Iterable<string>): AffectedTargets => {
  const changedFiles = [...changedFilePaths].map((file) => normalizePath(file));
  const files = collectProjectFiles();
  const reverseDependencies = buildReverseDependencies(files);
  const dependents = collectDependents(changedFiles, reverseDependencies);

  //? The types come from what the last server Program read, so its file list is
  //? the authority. It includes what no import graph sees, such as a global
  //? declaration under `server/` or an alias from the project's tsconfig. The
  //? graph adds imports that were written after that Program was built.
  const programFiles = getServerProgramFiles();
  const typeMapAffected =
    !programFiles
    || changedFiles.some((file) => !files.has(file)) //? deleted: a file it shadowed may take over
    || [...dependents].some((file) => programFiles.has(file) || isRouteFile(file) || isServerFunctionFile(file));

  return { routes: new Set([...dependents].filter((file) => isRouteFile(file))), typeMapAffected };
};
