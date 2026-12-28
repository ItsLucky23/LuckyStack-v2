// Dynamic `import()` of user route modules returns `any` at the JS boundary —
// there is no safe way to type these without codegen. The unsafe-*, no-dynamic-delete,
// and prefer-nullish-coalescing rules are suppressed file-wide (falsy defaults on `any`
// values from module imports); all other rules remain active.
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-dynamic-delete, @typescript-eslint/prefer-nullish-coalescing */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from 'node:url';
import { tryCatch, getSrcDir, ROOT_DIR, isTestDirectory, isTestFile } from '@luckystack/core';
import { collectFunctionModules, functionModuleFileName } from './functionRegistry';
import { getInputTypeFromFile, getSyncClientDataType } from './typeMap/extractors';
import { invalidateProgramCache } from './typeMap/tsApi';
import { clearRuntimeTypeResolverCache } from './runtimeTypeResolver';
import { getRoutingRules, isNonRouteDirectory, apiMarkerSegment, syncMarkerSegment } from './routingRules';
import { assertValidRouteNaming, collectDuplicatePageRoutes, formatDuplicatePageRouteIssues, isRouteSurfaceFile } from './routeNamingValidation';

export const devApis: Record<string, unknown> = {};
export const devSyncs: Record<string, unknown> = {};
export const devFunctions: Record<string, unknown> = {};

const normalizePath = (value: string): string => value.replaceAll('\\', '/');

//? Mirror build-time discovery (`typeMap/discovery.ts`): consult the active
//? `RoutingRules.ignore` predicate so the dev loader (boot scan, hot reload,
//? functions) skips the SAME paths the type-map generator skips. The predicate
//? receives a forward-slash path relative to the workspace root. The default
//? rule is `() => false`, so default discovery is unchanged.
const isIgnoredPath = (absolutePath: string): boolean => {
  const relativeFromRoot = normalizePath(path.relative(ROOT_DIR, absolutePath));
  return getRoutingRules().ignore(relativeFromRoot);
};

const mapApiPageLocation = (pageLocation: string): string => {
  return pageLocation || 'system';
};

//? Root-level sync routes (directly under `src/_sync/`) get the SAME `'system'`
//? sentinel as root-level APIs. Without it the loader registered `sync/<name>/v1`
//? (two segments) while the typed `syncRequest` sends `sync/system/<name>/v1`
//? and the wire parser (`parseTransportRouteName`) REQUIRES a
//? `{service}/{name}/{version}` triple — so a root sync silently never
//? dispatched. Mirrors `mapApiPageLocation` + `extractSyncPagePath`.
const mapSyncPageLocation = (pageLocation: string): string => {
  return pageLocation || 'system';
};

const resolveApiRouteMetaFromPath = (filePath: string): { routeKey: string; absolutePath: string } | null => {
  const absolutePath = path.resolve(filePath);
  const normalizedAbsolutePath = normalizePath(absolutePath);
  const normalizedSrcDir = normalizePath(getSrcDir());

  if (!normalizedAbsolutePath.startsWith(normalizedSrcDir) || !normalizedAbsolutePath.endsWith('.ts')) {
    return null;
  }

  //? Must agree with the boot scan, which prunes private + test subtrees in
  //? `collectTsFiles`. Without this guard `_api/_lib/handoff_v1.ts` still
  //? matches the `_v<N>` regex here, so hot-reload would register
  //? `api/<page>/_lib/handoff/v1` — a route that vanishes on the next restart.
  if (!isRouteSurfaceFile(normalizedAbsolutePath)) {
    return null;
  }

  const rules = getRoutingRules();
  const relativePath = normalizePath(path.relative(getSrcDir(), absolutePath));
  const segments = relativePath.split('/');
  const apiIndex = segments.indexOf(rules.apiMarker);
  if (apiIndex === -1 || apiIndex === segments.length - 1) {
    return null;
  }

  const pageLocation = segments.slice(0, apiIndex).join('/');
  const apiFilePath = segments.slice(apiIndex + 1).join('/');
  const rawApiName = apiFilePath.replace(/\.ts$/, '');
  const versionMatch = rawApiName.match(rules.apiVersionRegex);

  if (!versionMatch) {
    return null;
  }

  const version = `v${versionMatch[1]}`;
  const apiName = rawApiName.replace(rules.apiVersionRegex, '');
  const mappedPageLocation = mapApiPageLocation(pageLocation);
  const routeKey = `api/${mappedPageLocation}/${apiName}/${version}`;

  return { routeKey, absolutePath };
};

const resolveSyncRouteMetaFromPath = (
  filePath: string,
): { routeKey: string; kind: 'server' | 'client'; absolutePath: string } | null => {
  const absolutePath = path.resolve(filePath);
  const normalizedAbsolutePath = normalizePath(absolutePath);
  const normalizedSrcDir = normalizePath(getSrcDir());

  if (!normalizedAbsolutePath.startsWith(normalizedSrcDir) || !normalizedAbsolutePath.endsWith('.ts')) {
    return null;
  }

  //? Same boot-scan agreement as the API twin above.
  if (!isRouteSurfaceFile(normalizedAbsolutePath)) {
    return null;
  }

  const rules = getRoutingRules();
  const relativePath = normalizePath(path.relative(getSrcDir(), absolutePath));
  const segments = relativePath.split('/');
  const syncIndex = segments.indexOf(rules.syncMarker);
  if (syncIndex === -1 || syncIndex === segments.length - 1) {
    return null;
  }

  const pageLocation = segments.slice(0, syncIndex).join('/');
  const syncFilePath = segments.slice(syncIndex + 1).join('/');
  const rawSyncName = syncFilePath.replace(/\.ts$/, '');
  const match = rawSyncName.match(rules.syncVersionRegex);

  if (!match) {
    return null;
  }

  const kind = match[1] as 'server' | 'client';
  const version = `v${match[2]}`;
  const syncName = rawSyncName.replace(rules.syncVersionRegex, '');
  const mappedPageLocation = mapSyncPageLocation(pageLocation);
  const routeBaseKey = `sync/${mappedPageLocation}/${syncName}/${version}`;

  return {
    routeKey: `${routeBaseKey}_${kind}`,
    kind,
    absolutePath,
  };
};

export const initializeAll = async () => {
  assertValidRouteNaming({
    srcDir: getSrcDir(),
    context: 'starting dev server (npm run server)',
  });

  //? Soft-warn on duplicate page routes — DON'T throw on startup so a
  //? misplaced page.tsx doesn't block the entire dev server. The build
  //? path (typeMapGenerator + scripts/generateServerRequests) DOES throw,
  //? so collisions still block release. Same dev-vs-build escalation as
  //? page-placement warnings in `src/main.tsx getRoutes()`.
  const pageRouteIssues = collectDuplicatePageRoutes(getSrcDir());
  if (pageRouteIssues.length > 0) {
    console.warn(formatDuplicatePageRouteIssues({
      issues: pageRouteIssues,
      context: 'starting dev server (npm run server)',
    }));
  }

  await Promise.all([initializeApis(), initializeSyncs(), initializeFunctions()]);
};

// Dev hot-reload uses dynamic `import()` so module load yields to the event
// loop instead of blocking it the way CommonJS `require()` did. The `?v=...`
// query is a cachebust so the ESM loader returns a fresh evaluation each save.
//? Of THIS module only: the modules it imports stay cached by their plain URL,
//? which is why a changed route dependency restarts the dev server instead
//? (see `devServerRestart.ts`).
const importFile = async (absolutePath: string) => {
  const url = `${pathToFileURL(absolutePath).href}?v=${Date.now()}`;
  return import(url);
};

const collectTsFiles = (dir: string, relativeTo = ""): string[] => {
  const results: string[] = [];
  const entries = fs.readdirSync(dir);
  for (const entry of entries) {
    // Skip node_modules to avoid crawling installed packages (relevant when
    // the src dir contains symlinked packages or nested node_modules trees).
    if (entry === 'node_modules') continue;
    const entryPath = path.join(dir, entry);
    if (isIgnoredPath(entryPath)) continue;
    const relPath = relativeTo ? `${relativeTo}/${entry}` : entry;
    if (fs.statSync(entryPath).isDirectory()) {
      //? Called only for paths BELOW a marker folder, so private + test
      //? directories are pruned here rather than walked and then warned about.
      if (isNonRouteDirectory(entry)) continue;
      results.push(...collectTsFiles(entryPath, relPath));
    //? `isTestFile` already subsumes the `.tests.ts` form `isRouteTestFile`
    //? matches, so one check covers both.
    } else if (entry.endsWith(".ts") && !isTestFile(entry)) {
      results.push(relPath);
    }
  }
  return results;
};

const isMergeable = (value: unknown): value is Record<string, unknown> | ((...args: unknown[]) => unknown) => {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
};

const resolveFunctionModule = (loadedModule: unknown, fileName: string) => {
  if (!loadedModule || typeof loadedModule !== 'object' || !("default" in loadedModule)) {
    return isMergeable(loadedModule) ? loadedModule : {};
  }

  const moduleRecord = loadedModule as Record<string, unknown>;
  const { default: defaultExport, ...namedExports } = moduleRecord;
  const filteredNamedExports = Object.fromEntries(
    Object.entries(namedExports).filter(([key]) => key !== '__esModule')
  );

  if (Object.keys(filteredNamedExports).length > 0) {
    return filteredNamedExports;
  }

  if (defaultExport !== undefined) {
    return { [fileName]: defaultExport };
  }

  return {};
};

export const initializeApis = async () => {
  for (const key of Object.keys(devApis)) delete devApis[key];
  //? No invalidateProgramCache() here — the cached Program starts as null on
  //? module-load (tsApi.ts), so the first getServerProgram() call
  //? builds it from scratch. With initializeApis + initializeSyncs running
  //? in parallel via Promise.all, invalidating here forced a redundant
  //? double-build (~3-4s waste). Hot-reload paths (upsertApiFromFile,
  //? removeApiFromFile etc.) DO invalidate — that's where it's needed.
  clearRuntimeTypeResolverCache();
  const srcFolder = fs.readdirSync(getSrcDir());

  for (const file of srcFolder) {
    await scanApiFolder(file);
  }
};

export interface RouteReloadOptions {
  /**
   * Read types from the current TypeScript Program instead of building a new
   * one. Only for a caller that already invalidated the Program for the change
   * it is processing, like a hot-reload round; the default always sees the
   * files as they are on disk.
   */
  reuseProgram?: boolean;
}

export const upsertApiFromFile = async (
  filePath: string,
  { reuseProgram = false }: RouteReloadOptions = {},
): Promise<void> => {
  if (isIgnoredPath(path.resolve(filePath))) return;
  const routeMeta = resolveApiRouteMetaFromPath(filePath);
  if (!routeMeta) {
    const normalized = normalizePath(path.resolve(filePath));
    if (normalized.endsWith('.ts') && normalized.includes(apiMarkerSegment()) && isRouteSurfaceFile(normalized)) {
      console.log(
        `[loader][api] invalid filename: ${normalized}. Expected <name>_v<number>.ts. File will not be loaded.`,
        'red'
      );
    }
    return;
  }

  if (!reuseProgram) invalidateProgramCache();

  const [err, module] = await tryCatch(async () => importFile(routeMeta.absolutePath));
  if (err) {
    console.log(`[loader][api] failed to import ${routeMeta.routeKey} from ${routeMeta.absolutePath}:`, err, 'red');
    return;
  }

  const resolvedModule = module?.default ? { ...module.default, ...module } : module;
  const { auth = {}, main, rateLimit, httpMethod, schema, validation, errorFormatter } = resolvedModule;

  if (!main || typeof main !== 'function') {
    delete devApis[routeMeta.routeKey];
    return;
  }

  const inputType = getInputTypeFromFile(routeMeta.absolutePath);

  devApis[routeMeta.routeKey] = {
    main,
    auth: {
      login: auth.login || false,
      additional: auth.additional || [],
    },
    rateLimit,
    httpMethod,
    schema,
    inputType,
    inputTypeFilePath: routeMeta.absolutePath,
    validation,
    errorFormatter,
  };
};

export const removeApiFromFile = (
  filePath: string,
  { reuseProgram = false }: RouteReloadOptions = {},
): void => {
  const routeMeta = resolveApiRouteMetaFromPath(filePath);
  if (!routeMeta) {
    return;
  }

  if (!reuseProgram) invalidateProgramCache();
  delete devApis[routeMeta.routeKey];
};

const scanApiFolder = async (file: string, basePath = "") => {
  if (file.startsWith('.') || file === 'node_modules' || isTestDirectory(file)) return;
  const fullPath = path.join(getSrcDir(), basePath, file);
  if (isIgnoredPath(fullPath)) return;
  if (!fs.statSync(fullPath).isDirectory()) return;

  //? EXACT marker match. This used to be `file.toLowerCase().endsWith("api")`,
  //? which swallowed any folder whose name merely ends in "api" —
  //? `externalApi/`, `thisIsAFolderAPI/`, `legacyapi/` were all walked as route
  //? folders and every file inside them logged a red "invalid filename".
  //? Matching the configured marker also honours a consumer that overrode
  //? `apiMarker` via `registerRoutingRules`, which the hardcoded suffix did not.
  if (file !== getRoutingRules().apiMarker) {
    const subFolders = fs.readdirSync(fullPath);
    for (const sub of subFolders) {
      await scanApiFolder(sub, path.join(basePath, file));
    }
    return;
  }

  const pageLocation = basePath.replaceAll('\\', '/');
  const mappedPageLocation = mapApiPageLocation(pageLocation);
  const tsFiles = collectTsFiles(fullPath);

  const apiRules = getRoutingRules();
  for (const relFile of tsFiles) {
    const rawApiName = relFile.replace(/\.ts$/, "").replaceAll('\\', '/');
    const versionMatch = rawApiName.match(apiRules.apiVersionRegex);
    if (!versionMatch) {
      console.log(
        `[loader][api] invalid filename: ${path.join(fullPath, relFile)}. Expected <name>_v<number>.ts. File will not be loaded.`,
        'red'
      );
      continue;
    }

    const version = `v${versionMatch[1]}`;
    const apiName = rawApiName.replace(apiRules.apiVersionRegex, '');
    const routeKey = `api/${mappedPageLocation}/${apiName}/${version}`;

    const modulePath = path.resolve(path.join(fullPath, relFile));
    const [err, module] = await tryCatch(async () => importFile(modulePath));
    if (err) {
      console.log(`[loader][api] failed to import ${routeKey} from ${modulePath}:`, err, 'red');
      continue;
    }

    const resolvedModule = module?.default ? { ...module.default, ...module } : module;
    const { auth = {}, main, rateLimit, httpMethod, schema, validation, errorFormatter } = resolvedModule;
    if (!main || typeof main !== "function") continue;
    const inputType = getInputTypeFromFile(modulePath);

    devApis[routeKey] = {
      main,
      auth: {
        login: auth.login || false,
        additional: auth.additional || [],
      },
      rateLimit,
      httpMethod,
      schema,
      inputType,
      inputTypeFilePath: modulePath,
      validation,
      errorFormatter,
    };
  }
};

export const initializeSyncs = async () => {
  for (const key of Object.keys(devSyncs)) delete devSyncs[key];
  //? See initializeApis above — no invalidation on the boot path. Hot-reload
  //? paths (upsertSyncFromFile / removeSyncFromFile) handle invalidation
  //? when a file actually changes.
  clearRuntimeTypeResolverCache();
  const srcFolder = fs.readdirSync(getSrcDir());

  for (const file of srcFolder) {
    await scanSyncFolder(file);
  }
};

export const upsertSyncFromFile = async (
  filePath: string,
  { reuseProgram = false }: RouteReloadOptions = {},
): Promise<void> => {
  if (isIgnoredPath(path.resolve(filePath))) return;
  const routeMeta = resolveSyncRouteMetaFromPath(filePath);
  if (!routeMeta) {
    const normalized = normalizePath(path.resolve(filePath));
    if (normalized.endsWith('.ts') && normalized.includes(syncMarkerSegment()) && isRouteSurfaceFile(normalized)) {
      console.log(
        `[loader][sync] invalid filename: ${normalized}. Expected <name>_server_v<number>.ts or <name>_client_v<number>.ts. File will not be loaded.`,
        'red'
      );
    }
    return;
  }

  if (!reuseProgram) invalidateProgramCache();

  const [err, module] = await tryCatch(async () => importFile(routeMeta.absolutePath));
  if (err) {
    console.log(`[loader][sync] failed to import ${routeMeta.absolutePath}:`, err, 'red');
    return;
  }

  const resolvedSyncModule = module?.default
    ? { ...module.default, ...module }
    : module;

  if (routeMeta.kind === 'server') {
    if (!resolvedSyncModule.main || typeof resolvedSyncModule.main !== 'function') {
      delete devSyncs[routeMeta.routeKey];
      return;
    }

    const inputType = getSyncClientDataType(routeMeta.absolutePath);

    devSyncs[routeMeta.routeKey] = {
      main: resolvedSyncModule.main,
      auth: resolvedSyncModule.auth || {},
      inputType,
      inputTypeFilePath: routeMeta.absolutePath,
      //? Forward the per-route `validation` toggle + `errorFormatter` so the dev
      //? loader's sync entry shape matches the prod generator's. Dropping them
      //? made `validation: { input: 'skip' }` / a per-route errorFormatter work
      //? in prod but silently no-op in dev (QUA-013 / QUA-044).
      validation: resolvedSyncModule.validation,
      errorFormatter: resolvedSyncModule.errorFormatter,
    };

    return;
  }

  if (!resolvedSyncModule.main || typeof resolvedSyncModule.main !== 'function') {
    delete devSyncs[routeMeta.routeKey];
    return;
  }

  devSyncs[routeMeta.routeKey] = resolvedSyncModule.main;
};

export const removeSyncFromFile = (
  filePath: string,
  { reuseProgram = false }: RouteReloadOptions = {},
): void => {
  const routeMeta = resolveSyncRouteMetaFromPath(filePath);
  if (!routeMeta) {
    return;
  }

  if (!reuseProgram) invalidateProgramCache();
  delete devSyncs[routeMeta.routeKey];
};

const scanSyncFolder = async (file: string, basePath = "") => {
  if (file.startsWith('.') || file === 'node_modules' || isTestDirectory(file)) return;
  const fullPath = path.join(getSrcDir(), basePath, file);
  if (isIgnoredPath(fullPath)) return;
  if (!fs.statSync(fullPath).isDirectory()) return;

  //? EXACT marker match — see `scanApiFolder` for why. The suffix form caught
  //? `dataSync/`, `autoSync/`, `websync/` as sync route folders.
  if (file !== getRoutingRules().syncMarker) {
    const subFolders = fs.readdirSync(fullPath);
    for (const sub of subFolders) {
      await scanSyncFolder(sub, path.join(basePath, file));
    }
    return;
  }

  const pageLocation = basePath.replaceAll('\\', '/');
  const tsFiles = collectTsFiles(fullPath);

  const syncRules = getRoutingRules();
  for (const relFile of tsFiles) {
    const rawSyncFileName = relFile.replace(/\.ts$/, "").replaceAll('\\', '/');
    const syncMatch = rawSyncFileName.match(syncRules.syncVersionRegex);
    if (!syncMatch) {
      console.log(
        `[loader][sync] invalid filename: ${path.join(fullPath, relFile)}. Expected <name>_server_v<number>.ts or <name>_client_v<number>.ts. File will not be loaded.`,
        'red'
      );
      continue;
    }

    const kind = syncMatch[1];
    const version = `v${syncMatch[2]}`;
    const syncName = rawSyncFileName.replace(syncRules.syncVersionRegex, '');
    const mappedPageLocation = mapSyncPageLocation(pageLocation);
    const routeBaseKey = `sync/${mappedPageLocation}/${syncName}/${version}`;

    const filePath = path.resolve(path.join(fullPath, relFile));
    const [fileError, fileResult] = await tryCatch(async () => importFile(filePath));
    if (fileError) {
      console.log(`[loader][sync] failed to import ${filePath}:`, fileError, 'red');
      continue;
    }

    const resolvedSyncModule = fileResult?.default
      ? { ...fileResult.default, ...fileResult }
      : fileResult;
    const inputType = getSyncClientDataType(filePath);

    if (kind === 'server') {
      devSyncs[`${routeBaseKey}_server`] = {
        main: resolvedSyncModule.main,
        auth: resolvedSyncModule.auth || {},
        inputType,
        inputTypeFilePath: filePath,
        //? Forward `validation` + `errorFormatter` so the dev loader matches the
        //? prod generator's sync entry shape (QUA-013 / QUA-044).
        validation: resolvedSyncModule.validation,
        errorFormatter: resolvedSyncModule.errorFormatter,
      };
    } else {
      devSyncs[`${routeBaseKey}_client`] = resolvedSyncModule.main;
    }
  }
};

//? Discovery + key derivation live in `functionRegistry.ts`, shared with the
//? type-map generator and the production map generator. Dev deliberately warns
//? and skips on a collision instead of throwing — a running dev server should
//? not hard-crash on a duplicate — while the build-time callers let the same
//? collision throw. See ADR 0046.
export const initializeFunctions = async () => {
  for (const key of Object.keys(devFunctions)) delete devFunctions[key];

  const modules = collectFunctionModules({
    onConflict: (message) => {
      console.log(`[loader][function] ${message} Skipping the second copy.`, 'red');
    },
  });

  for (const functionModule of modules) {
    const absolutePath = path.resolve(ROOT_DIR, functionModule.sourcePath);

    const [err, module] = await tryCatch(async () => importFile(absolutePath));
    if (err) {
      console.log(`[loader][function] failed to import ${absolutePath}:`, err, 'red');
      continue;
    }

    const fileName = functionModuleFileName(functionModule.keyPath);
    const resolvedFunctionModule = resolveFunctionModule(module, fileName);
    if (!isMergeable(resolvedFunctionModule)) continue;

    //? Walk into devFunctions tree, creating nested Record<string, unknown>
    //? subtrees on demand. Each level is structurally a record but typed as
    //? `unknown` after one level of indexing — re-narrow before descent.
    let target: Record<string, unknown> = devFunctions;
    for (const part of functionModule.keyPath.slice(0, -1)) {
      const existing = target[part];
      if (!existing || typeof existing !== 'object') {
        target[part] = {};
      }
      target = target[part] as Record<string, unknown>;
    }

    target[fileName] = resolvedFunctionModule;
  }
};
