import { watch } from "chokidar";
import fs from "node:fs";
import path from 'node:path';
import {
  initializeFunctions,
  upsertApiFromFile,
  removeApiFromFile,
  upsertSyncFromFile,
  removeSyncFromFile,
} from "./loader";
import {
  shouldInjectTemplate,
  injectTemplate,
  isSyncServerFile,
  getPairedSyncFile,
  getRouteFilenameValidationMessage,
  extractClientInputFromFile,
  extractClientInputFromGeneratedTypes,
  extractSyncPagePath,
  extractSyncName,
  extractSyncVersion,
  injectServerTemplateWithClientInput,
  updateClientFileForPairedServer,
  updateClientFileForDeletedServer,
  isEmptyFile
} from "./templateInjector";
import {
  generateTypeMapFile,
} from "./typeMapGenerator.js";
import { findAffectedTargets, hasSourceChangedSince, invalidateGraphForFile, isTestPath } from "./importDependencyGraph";
import { isPrismaClientMissing, runPrismaGenerate } from "./prismaClientCheck";
import { disposeTsApi, getServerProgramFiles, getServerProgramStartedAt, invalidateProgramCache } from "./typeMap/tsApi";
import {
  tryCatch,
  getProjectConfig,
  getLocaleReloader,
  isProductionRuntime,
  getGeneratedSocketTypesPath,
  getGeneratedApiSchemasPath,
  getGeneratedApiDocsPath,
} from "@luckystack/core";
import { getRoutingRules } from './routingRules';
import { isRouteSurfaceFile } from './routeNamingValidation';
import { requestDevServerRestart } from './devServerRestart';

// ----------------------------
// Watcher for Hot Reload + Type Generation
// ----------------------------

const normalizeFsPath = (value: string): string => path.resolve(value).replaceAll('\\', '/');

//? The generator's own outputs must not trigger another run. Match the
//? CONFIGURED output paths (a consumer can rename them) plus any
//? `.generated.` file; a fixed filename list missed the Zod schema file, so
//? every input-type change ran the whole generation twice.
const isGeneratedPath = (normalizedPath: string): boolean => {
  if (normalizedPath.includes('.generated.')) return true;
  return [getGeneratedSocketTypesPath(), getGeneratedApiSchemasPath(), getGeneratedApiDocsPath()]
    .some((generatedPath) => normalizeFsPath(generatedPath) === normalizedPath);
};

// ---------------------------------------------------------------------------
// Save round
// ---------------------------------------------------------------------------

//? Everything the file events of one debounce burst asked for. A round takes
//? the whole object and leaves a fresh one for events that arrive meanwhile.
const createPendingRound = () => ({
  routeUpserts: new Set<string>(),
  routeDeletes: new Set<string>(),
  //? Deleted sync SERVER files whose paired client still needs its types inlined.
  deletedSyncServers: new Set<string>(),
  //? Changed files that are not routes themselves. The round looks up what
  //? depends on all of them at once; that lookup reads the import graph of the
  //? whole project, so it must not run per file event.
  changedDependencies: new Set<string>(),
  reloadFunctions: false,
  regenerateTypeMap: false,
});

//? A round holds the work of unrelated files, and their events do not come
//? back. So a step that fails, such as a route with an unsupported input type,
//? is reported and the steps after it still run.
const attempt = async (step: string, work: () => Promise<void> | void): Promise<boolean> => {
  const [err] = await tryCatch(async () => { await work(); });
  if (err) console.log(`[HotReload] ${step} failed: ${String(err)}`, 'red');
  return !err;
};

//? Inline the last generated `clientInput` into the client of each deleted
//? sync server, before the type map is regenerated without that route.
const migrateClientsOfDeletedSyncServers = async (serverPaths: Iterable<string>) => {
  for (const serverPath of serverPaths) {
    //? Restored within the debounce window (rename back, checkout): the
    //? client still has its server, so it keeps the generated types.
    if (fs.existsSync(serverPath)) continue;
    const clientPath = getPairedSyncFile(serverPath);
    if (!clientPath || !fs.existsSync(clientPath)) continue;

    // Extract clientInput types from generated types file (server file is already deleted)
    const clientInputTypes = extractClientInputFromGeneratedTypes(
      extractSyncPagePath(serverPath),
      extractSyncName(serverPath),
      extractSyncVersion(serverPath),
    );

    // Fall back to a placeholder block when types couldn't be extracted from generated file.
    await updateClientFileForDeletedServer(
      clientPath,
      clientInputTypes ?? '{\n    // Types were in _server.ts - please add them here\n  }',
    );
  }
};

//? The generation is synchronous (the TypeScript API talks to its process
//? through blocking calls), so the dev server answers no request while it
//? runs. Accepted for development; the logged duration makes the pause
//? visible instead of looking like a hung request.
const regenerateTypeMap = async (): Promise<void> => {
  const startedAt = Date.now();
  const [err] = await tryCatch(() => { generateTypeMapFile({ quiet: true, reuseProgram: true }); });
  const durationMs = Date.now() - startedAt;
  if (err) {
    console.log(`[HotReload] type map regeneration failed after ${durationMs}ms: ${String(err)}`, 'red');
  } else {
    console.log(`[HotReload] type map regenerated in ${durationMs}ms (the server answered no requests meanwhile)`, 'green');
  }
};

// ---------------------------------------------------------------------------
// Path classifiers
// ---------------------------------------------------------------------------

/**
 * Holds path-segment constants derived from the project config.
 * Computed once per `setupWatchers` call.
 */
interface PathSegments {
  apiMarkerSlash: string;
  syncMarkerSlash: string;
  localesSegment: string;
}

const buildPathSegments = (): PathSegments => {
  const rules = getRoutingRules();
  const pathsCfg = getProjectConfig().paths;
  const srcSegment = `/${pathsCfg.srcDir.replaceAll('\\', '/')}/`;
  return {
    apiMarkerSlash: `/${rules.apiMarker}/`,
    syncMarkerSlash: `/${rules.syncMarker}/`,
    localesSegment: `${srcSegment}_locales/`,
  };
};

const isTypeScriptFile = (normalizedPath: string): boolean =>
  normalizedPath.endsWith('.ts') || normalizedPath.endsWith('.tsx');

//? A route file is route surface under a marker. A private helper
//? (`_api/_lib/x.ts`) or a co-located test under the marker is NOT: it is an
//? ordinary dependency, so its edits regenerate types and reload the routes
//? that import it instead of being handled (and ignored) as a route.
const makeIsRouteFile = (segments: PathSegments) =>
  (normalizedPath: string): boolean =>
    (normalizedPath.includes(segments.apiMarkerSlash) || normalizedPath.includes(segments.syncMarkerSlash))
    && isRouteSurfaceFile(normalizedPath);

const makeIsLocaleFile = (segments: PathSegments) =>
  (normalizedPath: string): boolean =>
    normalizedPath.includes(segments.localesSegment) && normalizedPath.endsWith('.json');

// ---------------------------------------------------------------------------
// Reload scheduler
// ---------------------------------------------------------------------------

type ReloadKey = 'round' | 'locales';

/**
 * Creates a debounced task scheduler keyed by reload category.
 * Multiple requests for the same key within the debounce window collapse
 * into a single execution.
 */
const createReloadScheduler = (debounceMs: () => number) => {
  const timers = new Map<ReloadKey, NodeJS.Timeout>();

  return (
    key: ReloadKey,
    task: () => Promise<void> | void,
    delay = debounceMs(),
  ) => {
    const active = timers.get(key);
    if (active) clearTimeout(active);

    const timer = setTimeout(() => {
      timers.delete(key);
      // Errors in async tasks must be caught here — an unhandled rejection
      // from a chokidar-triggered async callback crashes the dev server.
      Promise.resolve(task()).catch((error: unknown) => {
        console.log(`[HotReload] Scheduled task threw an error: ${String(error)}`, 'red');
      });
    }, delay);

    timers.set(key, timer);
  };
};

// ---------------------------------------------------------------------------
// Watcher mounting
// ---------------------------------------------------------------------------

/**
 * Attaches chokidar watchers to all configured source and function directories.
 * Kept separate from the event-handler setup so the two concerns don't collapse
 * into a single function body.
 */
const mountWatchers = (
  onAdd: (p: string) => void,
  onChange: (p: string) => void,
  onDelete: (p: string) => void,
  onFunctionAdd: (p: string) => void,
  onFunctionChange: (p: string) => void,
) => {
  const devConfig = getProjectConfig().dev;
  const pathsConfig = getProjectConfig().paths;

  watch(pathsConfig.srcDir, {
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: devConfig.watcherStabilityThresholdMs,
      pollInterval: devConfig.watcherPollIntervalMs,
    },
  })
    .on('add', onAdd)
    .on('change', onChange)
    .on('unlink', onDelete);

  // Watch every configured server-function directory (the multi-dir injection roots).
  for (const dir of pathsConfig.serverFunctionDirs) {
    watch(dir, { ignoreInitial: true })
      .on('add', onFunctionAdd)
      .on('change', onFunctionChange)
      .on('unlink', onFunctionChange);
  }

  // Watch shared modules separately (changes here cascade to dependent
  // routes via the import-dependency graph). NOTE: `shared/` is also one
  // of the default function-injection roots, so the watcher above already
  // covers it — but consumers can override `serverFunctionDirs` without
  // dropping `shared/`, so we keep this explicit watcher for the cascade
  // behavior. Duplicate add/change events are coalesced downstream.
  watch(pathsConfig.sharedDir, { ignoreInitial: true })
    .on('add', onFunctionAdd)
    .on('change', onFunctionChange)
    .on('unlink', onFunctionChange);
};

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export const setupWatchers = () => {
  const isDevMode = !isProductionRuntime();
  if (!isDevMode) return;

  const segments = buildPathSegments();
  const isRouteFile = makeIsRouteFile(segments);
  const isLocaleFile = makeIsLocaleFile(segments);

  const scheduleReload = createReloadScheduler(() => getProjectConfig().dev.hotReloadDebounceMs);
  const isApiRoute = (routePath: string): boolean => routePath.includes(segments.apiMarkerSlash);

  let pending = createPendingRound();
  let roundRunning = false;
  let roundRequested = false;

  //? Runs one piece of work that owns the TypeScript Program, never two at
  //? once. The compiler process always stops at the end: it holds the whole
  //? Program in memory, and a round without type-map generation would
  //? otherwise leave it running until the next save.
  const runExclusively = async (work: () => Promise<void>): Promise<void> => {
    roundRunning = true;
    await attempt('save round', work);
    await attempt('stopping the compiler', disposeTsApi);
    roundRunning = false;
    if (roundRequested) {
      roundRequested = false;
      scheduleRound();
    }
  };

  const scheduleRound = (): void => {
    scheduleReload('round', async () => {
      if (roundRunning) {
        roundRequested = true;
        return;
      }
      await runExclusively(processRound);
    });
  };

  const queueRouteUpsert = (routePath: string): void => {
    pending.routeDeletes.delete(routePath);
    pending.routeUpserts.add(routePath);
    pending.regenerateTypeMap = true;
    scheduleRound();
  };

  const queueDependencyChange = (changedPath: string): void => {
    pending.changedDependencies.add(changedPath);
    scheduleRound();
  };

  /** The routes to reload, or null when the dev server is about to restart instead. */
  const resolveRoutesToReload = (changedSummary: string, affectedRoutes: Set<string>): Set<string> | null => {
    if (affectedRoutes.size === 0) {
      console.log(`[HotReload] No API/Sync routes depend on: ${changedSummary}`, 'yellow');
      return affectedRoutes;
    }

    //? Re-importing a route with the loader's `?v=` query does NOT re-evaluate
    //? the modules the route imports: the ESM loader caches those by their
    //? plain URL, so the route would keep running the OLD code of this file.
    //? Only a new process runs the new code, so ask the supervisor to restart.
    if (requestDevServerRestart(changedSummary)) {
      console.log(
        `[HotReload] Dependency changed: ${changedSummary} -> restarting the dev server (${affectedRoutes.size} route(s) import it)`,
        'blue'
      );
      return null;
    }

    //? Not supervised: reloading still refreshes the routes' input types, but
    //? their handlers keep the old dependency code.
    console.log(
      `[HotReload] ${changedSummary} changed, but routes that import it keep running its old code until you restart the dev server (the supervised \`npm run server\` restarts automatically)`,
      'yellow'
    );
    const apiCount = [...affectedRoutes].filter((routePath) => isApiRoute(routePath)).length;
    console.log(
      `[HotReload] Dependency changed: ${changedSummary} -> queued ${apiCount} API and ${affectedRoutes.size - apiCount} Sync route reloads`,
      'blue'
    );
    return affectedRoutes;
  };

  const processRound = async (): Promise<void> => {
    const round = pending;
    pending = createPendingRound();

    //? First, also when the server is about to restart: the restarted server
    //? generates types without the deleted route, and then they are gone.
    await attempt('updating the clients of deleted sync servers', () => migrateClientsOfDeletedSyncServers(round.deletedSyncServers));

    if (round.changedDependencies.size > 0) {
      const [lookupError, targets] = await tryCatch(() => findAffectedTargets(round.changedDependencies));
      if (lookupError) console.log(`[HotReload] looking up the affected routes failed: ${String(lookupError)}`, 'red');
      //? Unknown counts as affected, like every other undecidable case.
      const { routes, typeMapAffected } = targets ?? { routes: new Set<string>(), typeMapAffected: true };
      const [first = '', ...others] = round.changedDependencies;
      //? A branch switch can touch hundreds of files; name one, count the rest.
      const changedSummary = others.length === 0 ? first : `${first} and ${others.length} more file(s)`;
      const routesToReload = resolveRoutesToReload(changedSummary, routes);
      if (!routesToReload) return; //? the restarted server loads everything fresh
      for (const routePath of routesToReload) round.routeUpserts.add(routePath);
      if (typeMapAffected) round.regenerateTypeMap = true;
    }

    //? Once per round, not per route: building the Program is by far the most
    //? expensive step and nothing below changes a source file. A save that lands
    //? while this round runs gets its own round, and with it a new Program.
    await attempt('discarding the old types', invalidateProgramCache);

    for (const deletePath of round.routeDeletes) {
      const [label, remove] = isApiRoute(deletePath)
        ? (['API', removeApiFromFile] as const)
        : (['Sync', removeSyncFromFile] as const);
      const removed = await attempt(`${label} removal of ${deletePath}`, () => { remove(deletePath, { reuseProgram: true }); });
      if (removed) console.log(`[HotReload] ${label} removed: ${deletePath}`, 'yellow');
    }

    //? The first reload also builds the TypeScript Program to read the input
    //? type, which blocks like type-map generation does — hence the duration.
    for (const upsertPath of round.routeUpserts) {
      const [label, upsert] = isApiRoute(upsertPath)
        ? (['API', upsertApiFromFile] as const)
        : (['Sync', upsertSyncFromFile] as const);
      const startedAt = Date.now();
      const reloaded = await attempt(`${label} reload of ${upsertPath}`, () => upsert(upsertPath, { reuseProgram: true }));
      if (reloaded) console.log(`[HotReload] ${label} reloaded in ${Date.now() - startedAt}ms: ${upsertPath}`, 'green');
    }

    if (round.reloadFunctions) await attempt('reloading server functions', initializeFunctions);
    if (round.regenerateTypeMap) await regenerateTypeMap();
  };

  const handleAdd = async (filePath: string) => {
    const normalizedPath = normalizeFsPath(filePath);
    invalidateGraphForFile(normalizedPath);
    //? A new file can take over an import that resolved to another file
    //? (`model.ts` next to `model/index.ts`) or to nothing until now. Noted
    //? before template injection, whose follow-up event is an ordinary change.
    if (isTypeScriptFile(normalizedPath) && !isGeneratedPath(normalizedPath) && !isTestPath(normalizedPath)) {
      pending.regenerateTypeMap = true;
    }

    const routeValidationMessage = getRouteFilenameValidationMessage(normalizedPath);
    if (routeValidationMessage) {
      if (shouldInjectTemplate(filePath, { isNewFile: true })) {
        const injected = await injectTemplate(filePath);
        if (injected) {
          return;
        }
      }

      console.log(`[HotReload] ${routeValidationMessage}`, 'yellow');
      return;
    }

    // Check if this is a new empty file that needs a template
    if (shouldInjectTemplate(filePath, { isNewFile: true })) {
      // Special handling for sync server files when client already exists
      if (isSyncServerFile(normalizedPath)) {
        const clientPath = getPairedSyncFile(normalizedPath);
        if (clientPath && fs.existsSync(clientPath) && !isEmptyFile(clientPath)) {
          // Extract clientInput types from existing client file
          const clientInputTypes = extractClientInputFromFile(clientPath);
          if (clientInputTypes) {
            // Inject server template with pre-filled clientInput from client
            await injectServerTemplateWithClientInput(filePath, clientInputTypes);
            // Update client file to use imported types + add serverOutput.
            // If the rewrite fails (returns false) skip upserts — the client
            // still has the old type shape and registering it now would give
            // the server a mis-matched handler contract.
            const clientRewritten = await updateClientFileForPairedServer(clientPath);
            if (clientRewritten) {
              queueRouteUpsert(normalizedPath);
              queueRouteUpsert(normalizeFsPath(clientPath));
            } else {
              console.log(`[HotReload] Paired client rewrite failed, skipping upsert for: ${clientPath}`, 'yellow');
              pending.regenerateTypeMap = true;
              scheduleRound();
            }
            return;
          }
        }
      }

      // Default template injection
      const injected = await injectTemplate(filePath);
      if (injected) {
        // Don't continue processing - the template was just injected
        // The next 'change' event will handle it
        return;
      }
    }

    //? Only route files take the route path; a new helper or test under a
    //? marker falls through to `handleChange` as an ordinary dependency.
    if (isRouteFile(normalizedPath)) {
      queueRouteUpsert(normalizedPath);
      return;
    }

    // Handle normal file additions
    await handleChange(filePath);
  };

  const handleChange = async (filePath: string) => {
    const normalizedPath = normalizeFsPath(filePath);
    invalidateGraphForFile(normalizedPath);

    const routeValidationMessage = getRouteFilenameValidationMessage(normalizedPath);
    if (routeValidationMessage) {
      if (shouldInjectTemplate(filePath)) {
        const injected = await injectTemplate(filePath);
        if (injected) {
          return;
        }
      }

      console.log(`[HotReload] ${routeValidationMessage}`, 'yellow');
      return;
    }

    if (shouldInjectTemplate(filePath)) {
      const injected = await injectTemplate(filePath);
      if (injected) {
        return;
      }
    }

    if (isGeneratedPath(normalizedPath) || isTestPath(normalizedPath)) {
      return;
    }

    if (isLocaleFile(normalizedPath)) {
      scheduleReload('locales', async () => {
        await getLocaleReloader()?.();
      });
      return;
    }

    if (isRouteFile(normalizedPath)) {
      queueRouteUpsert(normalizedPath);
    } else if (isTypeScriptFile(normalizedPath)) {
      queueDependencyChange(normalizedPath);
    }
  };

  const handleFunctionChange = (changedPath: string) => {
    const normalizedPath = normalizeFsPath(changedPath);
    invalidateGraphForFile(normalizedPath);
    if (isTestPath(normalizedPath)) return;

    pending.reloadFunctions = true;
    if (isTypeScriptFile(normalizedPath)) {
      queueDependencyChange(normalizedPath);
    } else {
      //? For example a `.json` a server function imports: the import graph only
      //? covers scripts, so regenerate rather than guess.
      pending.regenerateTypeMap = true;
      scheduleRound();
    }
  };

  const handleFunctionAdd = (addedPath: string) => {
    if (!isTestPath(normalizeFsPath(addedPath))) pending.regenerateTypeMap = true;
    handleFunctionChange(addedPath);
  };

  const handleDelete = (filePath: string) => {
    const normalizedPath = normalizeFsPath(filePath);
    invalidateGraphForFile(normalizedPath);

    if (isGeneratedPath(normalizedPath) || isTestPath(normalizedPath)) {
      return;
    }

    if (isLocaleFile(normalizedPath)) {
      scheduleReload('locales', async () => {
        await getLocaleReloader()?.();
      });
      return;
    }

    if (isRouteFile(normalizedPath)) {
      pending.routeUpserts.delete(normalizedPath);
      pending.routeDeletes.add(normalizedPath);
      // Special handling for sync server file deletion when client exists
      if (isSyncServerFile(normalizedPath)) {
        pending.deletedSyncServers.add(normalizedPath);
      }
      pending.regenerateTypeMap = true;
      scheduleRound();
    } else if (isTypeScriptFile(normalizedPath)) {
      queueDependencyChange(normalizedPath);
    }
  };

  // Chokidar silently discards the promise returned by async listeners.
  // Wrap each handler so a thrown error is caught instead of becoming an
  // unhandled rejection that would crash the dev server.
  const safeHandleAdd = (p: string): void => { void handleAdd(p).catch((error: unknown) => { console.log(`[HotReload] handleAdd threw an error: ${String(error)}`, 'red'); }); };
  const safeHandleChange = (p: string): void => { void handleChange(p).catch((error: unknown) => { console.log(`[HotReload] handleChange threw an error: ${String(error)}`, 'red'); }); };
  // handleDelete is sync; errors surface inside the scheduleReload callbacks, not at call-site.
  const safeHandleDelete = (p: string): void => { handleDelete(p); };

  mountWatchers(safeHandleAdd, safeHandleChange, safeHandleDelete, handleFunctionAdd, handleFunctionChange);

  //? Generate initial type map on startup — fire-and-forget on the next
  //? event-loop tick so server.listen() happens first. Runtime reads from
  //? the in-memory devApis/devSyncs maps (already populated by
  //? initializeAll() before setupWatchers runs); the on-disk type-map is
  //? purely for IDE IntelliSense + Zod schema files. Deferring drops boot
  //? time ~6-8s on a 54-API project. It reads the Program `initializeAll()`
  //? built for the routes' input types.
  setImmediate(() => {
    void runExclusively(async () => {
      //? A scaffolded project whose consumer hasn't run `prisma generate` yet
      //? has a schema on disk but no generated `@prisma/client`. The type-map
      //? generator then throws on unresolved model identifiers (e.g. `User`).
      //? Auto-generate ONCE on boot — `prisma generate` only reads the schema,
      //? so it needs no DB credentials and is safe to run unattended.
      if (isPrismaClientMissing()) {
        console.log(`[HotReload] @prisma/client not generated yet — running prisma generate (no DB needed)…`, 'blue');
        const [generateErr, exitCode] = await runPrismaGenerate();
        if (generateErr || exitCode !== 0) {
          console.log(`[HotReload] prisma generate failed${generateErr ? `: ${String(generateErr)}` : ` (exit code ${String(exitCode)})`} — run \`npm run prisma:generate\` manually and restart`, 'red');
        } else {
          //? The client's types are new, and routes use them.
          invalidateProgramCache();
          console.log(`[HotReload] prisma generate complete`, 'green');
        }
      }

      //? Booting takes seconds and the watchers were not there yet, so a save
      //? in that time has no event of its own. Without this check its types
      //? would stay old until some later save.
      const [err] = await tryCatch(() => {
        const startedAt = getServerProgramStartedAt();
        const reuseProgram = startedAt !== null && !hasSourceChangedSince(startedAt, getServerProgramFiles() ?? []);
        generateTypeMapFile({ quiet: true, reuseProgram });
      });
      if (err) {
        //? Gate the hint on the actual failure CLASS, not the client-dir probe: an
        //? "unresolved type identifiers" error is almost always an un-generated
        //? @prisma/client (missing model types). Tying it to the error text means
        //? the hint always shows when it's relevant, even if the dir-probe is
        //? fooled by a stub, while staying quiet for unrelated failures.
        const hint = /unresolved type identifiers/i.test(String(err))
          ? '\n  → This usually means @prisma/client is not generated. Run `npm run prisma:generate` (no database needed) and restart.'
          : '';
        console.log(`[HotReload] initial type map generation failed: ${String(err)}${hint}`, 'red');
      } else {
        console.log(`[HotReload] type map ready in background`, 'green');
      }
    });
  });
};
