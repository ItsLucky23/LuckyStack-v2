//? Production runtime-maps loader shipped by the framework so consumers
//? don't have to maintain their own `server/prod/runtimeMaps.ts`. The
//? consumer only supplies a `loadGenerated` callback because dynamic-import
//? path resolution is module-scoped — the framework cannot resolve
//? `./generatedApis.<preset>` on the consumer's behalf.
//?
//? Multiple presets can be loaded into a single process by passing a
//? comma-separated list as the first positional argv (parsed by
//? `@luckystack/server/parseArgv`). All resolved maps are shallow-merged
//? into one runtime view; collisions throw at boot (services own one
//? preset by design, see docs/ARCHITECTURE_PACKAGING.md §10).
//?
//? Dev branch lazy-imports `@luckystack/devkit` to pull the auto-discovered
//? api/sync/function maps. Devkit is excluded from the production bundle, so
//? this dynamic import is never reached when NODE_ENV === 'production'.

import {
  getLogger,
  registerRuntimeMapsProvider,
  isProductionRuntime,
  tryCatch,
  type RuntimeApiMapsResult,
  type RuntimeMapsProvider,
  type RuntimeSyncMapsResult,
} from '@luckystack/core';
import { getParsedBundles } from './argv';

type RuntimeMapRecord = Record<string, unknown>;

/**
 * The shape that the generated maps module must export. `luckystack-devkit generate-server-requests`
 * emits exactly this shape: `{ apis, syncs, functions }` where each value is a
 * `Record<string, Handler>`. Consumers can import this type to validate their
 * generated file in CI or type-check the `loadGenerated` callback return.
 */
export interface GeneratedRuntimeMapsModule {
  apis: RuntimeMapRecord;
  syncs: RuntimeMapRecord;
  functions: RuntimeMapRecord;
}

interface LoadedRuntimeMaps {
  apisObject: RuntimeMapRecord;
  syncObject: RuntimeMapRecord;
  functionsObject: RuntimeMapRecord;
}

interface DevkitRuntimeMaps {
  devApis: RuntimeMapRecord;
  devSyncs: RuntimeMapRecord;
  devFunctions: RuntimeMapRecord;
}

const emptyRuntimeMaps: LoadedRuntimeMaps = {
  apisObject: {},
  syncObject: {},
  functionsObject: {},
};

const isRuntimeMapRecord = (value: unknown): value is RuntimeMapRecord =>
  Boolean(value) && typeof value === 'object';

const normalizeGeneratedModule = (moduleValue: unknown, preset: string): LoadedRuntimeMaps => {
  const moduleRecord = moduleValue && typeof moduleValue === 'object'
    ? (moduleValue as Record<string, unknown>)
    : {};

  const apiCandidate = moduleRecord.apis;
  const syncCandidate = moduleRecord.syncs;
  const functionCandidate = moduleRecord.functions;

  //? Warn when none of the expected keys are present — this is almost certainly
  //? a mis-shaped module (wrong export, stale generated file, default-export
  //? wrapper) rather than a legitimately empty app. Silent coercion to `{}`
  //? causes every route to silently 404, which is hard to diagnose.
  if (
    !isRuntimeMapRecord(apiCandidate)
    && !isRuntimeMapRecord(syncCandidate)
    && !isRuntimeMapRecord(functionCandidate)
  ) {
    getLogger().warn(
      `[luckystack:runtimeMaps] preset "${preset}" loaded but has no recognised shape ` +
      `(expected { apis, syncs, functions }). ` +
      `Verify that generateServerRequests has been run and the correct file is imported. ` +
      `All routes for this preset will return notFound.`,
    );
  }

  return {
    apisObject: isRuntimeMapRecord(apiCandidate) ? apiCandidate : {},
    syncObject: isRuntimeMapRecord(syncCandidate) ? syncCandidate : {},
    functionsObject: isRuntimeMapRecord(functionCandidate) ? functionCandidate : {},
  };
};

export interface ProdRuntimeMapsLoaderOptions {
  /**
   * Dynamic-import callback for the generated maps module of a given preset.
   * Called once per preset per process lifetime; the result is cached.
   *
   * The resolved module must have shape `{ apis, syncs, functions }` (the
   * shape `luckystack-devkit generate-server-requests` emits — see
   * {@link GeneratedRuntimeMapsModule}). A mis-shaped module logs a warning
   * and results in every route for that preset returning `notFound`.
   *
   * Pass a function that calls `import()` with a path relative to YOUR
   * server-side module — the framework cannot resolve a relative path on
   * your behalf because dynamic-import resolution is module-scoped.
   *
   * @example
   * loadGenerated: (preset) => import(`./prod/generatedApis.${preset}`)
   */
  //? Returns `unknown` because the consumer hands us an `import()` of a generated
  //? module whose shape we cannot statically guarantee; `normalizeGeneratedModule`
  //? validates it at runtime against `GeneratedRuntimeMapsModule` and warns on drift.
  loadGenerated: (preset: string) => Promise<unknown>;
  /**
   * Override the preset(s) to load. Skips the argv lookup. Accepts a single
   * preset name or an array. Useful in tests or when the preset list comes
   * from a non-argv source.
   */
  preset?: string | string[];
}

const resolvePresets = (options: ProdRuntimeMapsLoaderOptions): string[] => {
  const fromOptions = options.preset;
  if (typeof fromOptions === 'string' && fromOptions.length > 0) {
    return [fromOptions];
  }
  if (Array.isArray(fromOptions) && fromOptions.length > 0) {
    return [...new Set(fromOptions)];
  }
  const fromArgv = getParsedBundles();
  if (fromArgv.length > 0) {
    return fromArgv;
  }
  return ['default'];
};

//? @adr 0042
//? @adr 0043
//? Phase-1 scoped builds intentionally contain the complete function registry in
//? every preset. ESM module caching makes equivalent entries share their exported
//? values even though each generated preset creates a fresh wrapper object.
//?
//? The comparison RECURSES because the generated map is nested: a function in
//? `shared/rbac/engine.ts` lands under a `rbac` namespace object, and every
//? preset builds its own fresh namespace wrapper around the same shared module
//? exports. A shallow `Object.is` per key would see two structurally identical
//? namespaces as different implementations and reject the compose at boot —
//? the exact failure ADR 0042 fixed, resurfacing one level deeper. Recursion
//? bottoms out at the module exports, where `Object.is` is the real test, so a
//? genuinely differing implementation still fails closed.
const areEquivalentFunctionEntries = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (!isRuntimeMapRecord(left) || !isRuntimeMapRecord(right)) return false;

  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.hasOwn(right, key) && areEquivalentFunctionEntries(left[key], right[key]));
};

const mergeInto = (
  target: RuntimeMapRecord,
  source: RuntimeMapRecord,
  kind: 'api' | 'sync' | 'function',
  fromPreset: string,
  keyOrigin: Map<string, string>,
): void => {
  for (const key of Object.keys(source)) {
    const previousPreset = keyOrigin.get(key);
    if (previousPreset !== undefined && previousPreset !== fromPreset) {
      if (kind === 'function' && areEquivalentFunctionEntries(target[key], source[key])) {
        continue;
      }
      throw new Error(
        `[luckystack:runtimeMaps] ${kind} key collision: "${key}" present in both ` +
        `preset "${previousPreset}" and preset "${fromPreset}". ` +
        `Services must belong to exactly one preset (see docs/ARCHITECTURE_PACKAGING.md §10).`,
      );
    }
    keyOrigin.set(key, fromPreset);
    target[key] = source[key];
  }
};

/**
 * Build a `RuntimeMapsProvider` that loads generated maps in production and
 * delegates to `@luckystack/devkit`'s discovery in dev. Same shape consumers
 * used to hand-roll in `server/prod/runtimeMaps.ts`.
 *
 * Call `registerRuntimeMapsProvider(...)` with the result, or use
 * `registerProdRuntimeMapsProvider(...)` (this module) to do both in one
 * step.
 */
const isProduction = (): boolean => isProductionRuntime();

export const createProdRuntimeMapsProvider = (
  options: ProdRuntimeMapsLoaderOptions,
): RuntimeMapsProvider => {
  let prodMapsPromise: Promise<LoadedRuntimeMaps> | null = null;
  //? Presets whose failure was already logged, so a broken preset that is
  //? retried on every request logs its cause once instead of per request.
  const reportedFailures = new Set<string>();

  let devkitModulePromise: Promise<DevkitRuntimeMaps> | null = null;
  const getDevkit = async (): Promise<DevkitRuntimeMaps> => {
    devkitModulePromise ??= import('@luckystack/devkit') as Promise<DevkitRuntimeMaps>;
    return await devkitModulePromise;
  };

  const loadProdRuntimeMaps = async (): Promise<LoadedRuntimeMaps> => {
    if (prodMapsPromise) return await prodMapsPromise;

    //? An object (not a `let`) so the flag set inside the async loader below is
    //? not narrowed away at the read after it.
    const loadState = { anyPresetFailed: false };
    prodMapsPromise = (async () => {
      const presets = resolvePresets(options);
      const merged: LoadedRuntimeMaps = {
        apisObject: {},
        syncObject: {},
        functionsObject: {},
      };
      const apiOrigin = new Map<string, string>();
      const syncOrigin = new Map<string, string>();
      const functionOrigin = new Map<string, string>();

      const loadedModules = await Promise.all(
        presets.map(async (preset) => {
          const [loadError, mod] = await tryCatch(() => options.loadGenerated(preset));
          return { preset, mod, loadError };
        }),
      );

      let loadedAny = false;
      let newFailure = false;
      for (const { preset, mod, loadError } of loadedModules) {
        if (!mod) {
          loadState.anyPresetFailed = true;
          //? Log the real cause (a typo'd argv preset, an import that throws)
          //? once per preset; the load is retried on the next request.
          if (!reportedFailures.has(preset)) {
            reportedFailures.add(preset);
            newFailure = true;
            getLogger().error(
              `[luckystack:runtimeMaps] preset "${preset}" failed to load — skipping. ` +
              `Calls owned by that preset will return notFound until the generated module resolves (retried on the next request).`,
              loadError ?? new Error('loadGenerated returned no module'),
            );
          }
          continue;
        }
        if (reportedFailures.delete(preset)) {
          getLogger().info(`[luckystack:runtimeMaps] preset "${preset}" loaded after an earlier failure.`);
        }
        loadedAny = true;
        const normalized = normalizeGeneratedModule(mod, preset);
        mergeInto(merged.apisObject, normalized.apisObject, 'api', preset, apiOrigin);
        mergeInto(merged.syncObject, normalized.syncObject, 'sync', preset, syncOrigin);
        mergeInto(merged.functionsObject, normalized.functionsObject, 'function', preset, functionOrigin);
      }

      if (!loadedAny) {
        if (newFailure || presets.length === 0) getLogger().warn(
          `[luckystack:runtimeMaps] no presets resolved (tried: ${presets.join(', ')}). ` +
          `Every api/sync request will return notFound until at least one generated module loads.`,
        );
        return emptyRuntimeMaps;
      }

      return merged;
    })();

    const result = await prodMapsPromise;
    //? Never cache a load with a failed preset: the next request retries, so
    //? the "until the generated module resolves" promise above holds.
    if (loadState.anyPresetFailed) prodMapsPromise = null;
    return result;
  };

  const getRuntimeApiMaps = async (): Promise<RuntimeApiMapsResult> => {
    if (!isProduction()) {
      const { devApis, devFunctions } = await getDevkit();
      return {
        apisObject: isRuntimeMapRecord(devApis) ? devApis : {},
        functionsObject: isRuntimeMapRecord(devFunctions) ? devFunctions : {},
      };
    }
    const { apisObject, functionsObject } = await loadProdRuntimeMaps();
    return { apisObject, functionsObject };
  };

  const getRuntimeSyncMaps = async (): Promise<RuntimeSyncMapsResult> => {
    if (!isProduction()) {
      const { devSyncs, devFunctions } = await getDevkit();
      return {
        syncObject: isRuntimeMapRecord(devSyncs) ? devSyncs : {},
        functionsObject: isRuntimeMapRecord(devFunctions) ? devFunctions : {},
      };
    }
    const { syncObject, functionsObject } = await loadProdRuntimeMaps();
    return { syncObject, functionsObject };
  };

  return { getRuntimeApiMaps, getRuntimeSyncMaps };
};

/**
 * Convenience wrapper around `createProdRuntimeMapsProvider` +
 * `registerRuntimeMapsProvider`. Most consumers want this — pass the
 * loader callback once and the runtime is wired.
 */
export const registerProdRuntimeMapsProvider = (
  options: ProdRuntimeMapsLoaderOptions,
): RuntimeMapsProvider => {
  const provider = createProdRuntimeMapsProvider(options);
  registerRuntimeMapsProvider(provider);
  return provider;
};
