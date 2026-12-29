import fs from 'node:fs';
import path from 'node:path';
import { API, type Project, type Snapshot, type TranspileOutput } from 'typescript-7-api/sync';
import type { ScriptKind, SourceFile } from 'typescript-7-api/ast';
import { ROOT_DIR } from '@luckystack/core';
import { createBunTransport, needsBunTransport } from './bunTransport';
import { memoizeChecker } from './checkerMemo';

//? The TypeScript 7 API runs the compiler as a separate Go process and talks to
//? it over a pipe. This module is the ONE owner of that process: everything in
//? devkit that parses or type-checks goes through it, so a generation run starts
//? at most one compiler process and `disposeTsApi()` can stop it again. The
//? library also kills its child when Node exits, but a long-lived dev server or
//? test worker should not keep a compiler (and the Program's memory) around
//? after the run that needed it.
let api: API | null = null;
let serverSnapshot: Snapshot | null = null;
let serverProject: Project | null = null;
let serverProgramStartedAt: number | null = null;
let serverProgramFiles: ReadonlySet<string> | null = null;

//? Caches whose entries were read from the server Program. They are cleared
//? with it, so an entry can never describe source the Program no longer has.
const programDerivedCaches = new Set<{ clear: () => void }>();

export const clearWithProgram = (cache: { clear: () => void }): void => {
  programDerivedCaches.add(cache);
};

const getTsApi = (): API => {
  api ??= new API(needsBunTransport() ? { transport: createBunTransport(ROOT_DIR) } : { cwd: ROOT_DIR });
  return api;
};

export interface TsconfigProject {
  project: Project;
  //? Owns the Program's memory in the compiler process; dispose it (or the
  //? whole API) when the Program is no longer needed.
  snapshot: Snapshot;
}

//? A Program plus checker over every file one tsconfig includes.
export const openTsconfigProject = (tsconfigPath: string): TsconfigProject => {
  const tsApi = getTsApi();
  const { fileNames, options } = tsApi.parseConfigFile(tsconfigPath);
  const snapshot = tsApi.createSnapshot({ createPrograms: [{ rootFiles: fileNames, compilerOptions: options }] });
  const [program] = snapshot.operation.createdPrograms;
  return { project: program.getProject(), snapshot };
};

//? The server Program: every file `tsconfig.server.json` includes, plus the
//? checker over it. Cached until `invalidateProgramCache()`, which whoever knows
//? that source files may have changed calls: a hot-reload round once at its
//? start, a standalone loader or generator call every time.
//? Its checker memoizes the repeated queries (see checkerMemo); the memo is
//? created here, with the Program, so invalidating drops both together.
export const getServerProgram = (): Project => {
  if (serverProject) return serverProject;

  const tsconfigPath = path.join(ROOT_DIR, 'tsconfig.server.json');
  if (!fs.existsSync(tsconfigPath)) throw new Error('[TypeProgram] tsconfig.server.json not found');

  const startedAt = Date.now();
  const { project, snapshot } = openTsconfigProject(tsconfigPath);
  serverProgramStartedAt = startedAt;
  serverProgramFiles = new Set(project.program.getSourceFileNames().filter((file) => !file.includes('/node_modules/')));
  const checker = memoizeChecker(project.checker);
  serverSnapshot = snapshot;
  serverProject = new Proxy(project, {
    get: (target, property): unknown => (property === 'checker' ? checker : Reflect.get(target, property, target)),
  });
  return serverProject;
};

/** When the current server Program started reading files; null when there is none. */
export const getServerProgramStartedAt = (): number | null => serverProgramStartedAt;

/**
 * The project files the last server Program read, without installed packages.
 * Outlives that Program; null until the first one is built.
 */
export const getServerProgramFiles = (): ReadonlySet<string> | null => serverProgramFiles;

//? State is reset before the compiler is told: if its process has crashed, the
//? call throws, and the next caller must not get the dead Program back.
export const invalidateProgramCache = (): void => {
  const snapshot = serverSnapshot;
  serverSnapshot = null;
  serverProject = null;
  serverProgramStartedAt = null;
  for (const cache of programDerivedCaches) cache.clear();
  snapshot?.dispose();
};

//? Stops the compiler process. Safe to call when none is running; the next
//? parse or Program request simply starts a new one.
export const disposeTsApi = (): void => {
  const running = api;
  api = null;
  try {
    invalidateProgramCache();
  } finally {
    running?.close();
  }
};

//? Syntax-only parse; the script kind follows the file extension unless given.
//? The returned tree lives in this process, so the lease that keeps the
//? compiler's copy alive (needed only for checker queries on the file) is
//? released at once.
export const parseSourceText = (fileName: string, text: string, scriptKind?: ScriptKind): SourceFile => {
  const retained = getTsApi().createSourceFile(fileName, text, scriptKind === undefined ? undefined : { scriptKind });
  retained.dispose();
  return retained.sourceFile;
};

//? Transpile one file in isolation; with `reportDiagnostics` the result carries
//? its syntax errors, which is how callers check that rewritten source is valid.
export const transpileSourceText = (fileName: string, text: string): TranspileOutput => {
  return getTsApi().transpileModule(text, { fileName, reportDiagnostics: true });
};
