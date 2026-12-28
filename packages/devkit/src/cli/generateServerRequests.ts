//? `luckystack-devkit generate-server-requests [preset...]` — emit
//? `server/prod/generatedApis.<preset>.ts` from the project's `_api/`, `_sync/`,
//? and server-function directories.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, getSrcDir, getServerDir, isTestDirectory, isTestFile, tryCatch } from '@luckystack/core';
import { getInputTypeFromFile, getSyncClientDataType } from '../typeMap/extractors';
import { getRoutingRules } from '../routingRules';
import { API_VERSION_TOKEN_REGEX, SYNC_VERSION_TOKEN_REGEX } from '../routeConventions';
import { assertNoDuplicateNormalizedRouteKeys, assertValidRouteNaming } from '../routeNamingValidation';
import { collectFunctionModules, renderFunctionsMap } from '../functionRegistry';
import { assertRouteServicesDeclared, extractServiceFromPath, type RouteServicesConfig } from './routeServices';

const USAGE = `Usage: luckystack-devkit generate-server-requests [preset...]

Generate server/prod/generatedApis.<preset>.ts for each requested preset
(or all presets from services.config.ts, or 'default' without a router config).`;

const normalizePath = (p: string): string => p.split(path.sep).join('/');

const mapApiPagePath = (pagePath?: string): string => {
  return pagePath && pagePath.length > 0 ? pagePath : 'system';
};

// Recursively walk dirs to collect _api and _sync files
const walkSrcFiles = (dir: string, results: string[] = [], insideMarker = false): string[] => {
  const list = fs.readdirSync(dir);
  const { apiMarker, syncMarker, privateFolderPrefix, ignore } = getRoutingRules();
  for (const file of list) {
    const fullPath = path.join(dir, file);
    if (ignore(normalizePath(path.relative(ROOT_DIR, fullPath)))) continue;
    const stat = fs.statSync(fullPath);

    if (stat.isDirectory()) {
      //? `src/playground/**` is a DEV-ONLY fixture tree (unauthenticated demo +
      //? resource-amplifying stream endpoints). Never bake it into the PRODUCTION
      //? route maps — dev still serves it via the live devkit loader. Keeping it
      //? out here is the structural gate so a forgotten manual deletion can't ship
      //? the playground to prod.
      if (file === 'playground' || file === 'node_modules' || file.startsWith('.')) continue;
      if (isTestDirectory(file)) continue;
      //? Private subfolders inside `_api/` or `_sync/` (e.g. `_lib/`) hold helpers,
      //? not routes — mirror the dev loader's `isNonRouteDirectory`.
      if (insideMarker && file.startsWith(privateFolderPrefix)) continue;
      const nextInsideMarker = insideMarker || file === apiMarker || file === syncMarker;
      walkSrcFiles(fullPath, results, nextInsideMarker);
    } else if (insideMarker && file.endsWith('.ts') && !isTestFile(file)) {
      results.push(fullPath);
    }
  }
  return results;
};

// --------------------
// Preset plan
// --------------------
//? WITH the router topology — `services.config.ts` + `deploy.config.ts` +
//? `server/config/presetLoader.ts`, all added by `npx luckystack add router` — we
//? emit one bundle per preset, each filtered to that preset's services.
//?
//? WITHOUT the router (a base install) none of those files exist. We then emit a
//? SINGLE bundle named `default` containing every service — matching the runtime
//? fallback in `@luckystack/server` (`resolvePresets()` falls back to `['default']`
//? when no preset is requested). So a bare `npm run server` in prod loads
//? `generatedApis.default.ts`.
interface PresetPlan {
  /** Preset names to emit a bundle for. */
  presets: string[];
  /** Services allowed in a preset, or `null` to include EVERY service (base install). */
  servicesForPreset: (preset: string) => string[] | null;
  /** Declared services + presets, or `null` in a base install (nothing is filtered out). */
  servicesConfig: RouteServicesConfig | null;
}

const DEFAULT_PRESET_NAME = 'default';

const loadPresetPlan = async (requestedArgs: readonly string[], cwd: string): Promise<PresetPlan> => {
  const servicesConfigPath = path.join(cwd, 'services.config.ts');
  const presetLoaderPath = path.join(cwd, 'server', 'config', 'presetLoader.ts');
  const hasRouterConfig = fs.existsSync(servicesConfigPath) && fs.existsSync(presetLoaderPath);

  if (!hasRouterConfig) {
    return { presets: [DEFAULT_PRESET_NAME], servicesForPreset: () => null, servicesConfig: null };
  }

  //? Resolve from the consumer project root (not relative to @luckystack/devkit)
  //? via file URL so tsx/Bun loads the project's TypeScript presetLoader.
  const loader = (await import(pathToFileURL(presetLoaderPath).href)) as {
    loadBuildConfig: () => { services: RouteServicesConfig };
    validatePresetsAndServices: (config: unknown) => void;
    resolveRequestedPresets: (requested: string[], config: unknown) => string[];
    getServicesForPreset: (presetName: string, config: unknown) => string[];
  };

  const buildConfig = loader.loadBuildConfig();
  loader.validatePresetsAndServices(buildConfig);
  const presets = loader.resolveRequestedPresets([...requestedArgs], buildConfig);
  return {
    presets,
    servicesForPreset: (presetName: string) => loader.getServicesForPreset(presetName, buildConfig),
    servicesConfig: buildConfig.services,
  };
};

export const generateServerRequests = async (
  requestedArgs: readonly string[] = [],
  cwd: string = process.cwd(),
): Promise<void> => {
  const plan = await loadPresetPlan(requestedArgs, cwd);

  const srcDir = getSrcDir();
  assertValidRouteNaming({
    srcDir,
    context: 'generating server request maps for build',
  });
  assertNoDuplicateNormalizedRouteKeys({
    srcDir,
    context: 'generating server request maps for build',
  });

  const rawSrcFiles = walkSrcFiles(srcDir).map((file) => normalizePath(file)).toSorted();
  //? Before filtering per preset: a route whose service no preset takes would
  //? otherwise be skipped silently and exist only in dev.
  if (plan.servicesConfig) {
    assertRouteServicesDeclared(
      rawSrcFiles.map((file) => normalizePath(path.relative(ROOT_DIR, file))),
      plan.servicesConfig,
    );
  }

  // Collect functions from every configured `paths.serverFunctionDirs` root
  // (default `['functions', 'shared']`), nested by directory — the SAME discovery
  // the dev loader and the type-map generator use. Phase 1: the full registry is
  // emitted into every preset, no pruning. Cross-root and module/namespace key
  // collisions throw here, failing the build instead of shipping a map with a
  // silently missing entry (ADR 0046).
  const functionModules = collectFunctionModules();

  // --------------------
  // Iterate over each preset and build maps
  // --------------------
  for (const presetName of plan.presets) {
    //? `null` = base install → include EVERY service (no preset filtering).
    const allowedServices = plan.servicesForPreset(presetName);

    const apiImports: string[] = [];
    const syncImports: string[] = [];

    //? Generated route maps use `unknown` because each consumer's API/sync
    //? handler signature is unique — the framework dispatcher narrows at the
    //? call site after auth + input validation. `auth` is loosely typed because
    //? consumers can extend `AuthProps` via module augmentation.
    let apiMap = "export const apis: Record<string, { auth: Record<string, unknown>, main: (...args: unknown[]) => unknown, rateLimit?: number | false, httpMethod?: 'GET' | 'POST' | 'PUT' | 'DELETE', inputType?: string, inputTypeFilePath?: string, validation?: 'strict' | 'relaxed' | { input: 'skip' | 'strict' }, errorFormatter?: (...args: unknown[]) => unknown }> = {\n";
    //? `_server` sync entries are handler descriptor objects while `_client`
    //? entries are bare `main` functions — match the runtime shape both emit.
    let syncMap = "export const syncs: Record<string, { main: (...args: unknown[]) => unknown, auth: Record<string, unknown>, inputType?: string, inputTypeFilePath?: string, validation?: 'strict' | 'relaxed' | { input: 'skip' | 'strict' }, errorFormatter?: (...args: unknown[]) => unknown } | ((...args: unknown[]) => unknown)> = {\n";

    let apiCount = 0;
    let syncCount = 0;

    // Process API + Sync
    for (const normalized of rawSrcFiles) {
      const workspaceRelativePath = normalizePath(path.relative(ROOT_DIR, normalized));
      const serviceName = extractServiceFromPath(workspaceRelativePath);

      if (allowedServices !== null && !allowedServices.includes(serviceName)) continue;

      const importPath = '../../' + workspaceRelativePath.replace(/\.ts$/, '');

      // API
      if (normalized.includes('/_api/')) {
        const match = /src\/(?:(.+?)\/)?_api\/(.+)\.ts$/i.exec(normalized);
        if (!match) continue;
        const [, pagePath, apiNameWithVersion] = match;
        if (!apiNameWithVersion) continue;
        const versionMatch = API_VERSION_TOKEN_REGEX.exec(apiNameWithVersion);
        if (!versionMatch) continue;

        const varName = `api${String(apiCount++)}`;
        apiImports.push(`import * as ${varName} from '${importPath}';`);

        const version = `v${versionMatch[1] ?? ''}`;
        const apiName = apiNameWithVersion.replace(API_VERSION_TOKEN_REGEX, '');
        const routeKey = `api/${mapApiPagePath(pagePath)}/${apiName}/${version}`;

        apiMap += `  "${routeKey}": (() => {\n    const mod = ${varName} as Record<string, unknown>;\n    return {\n      auth: ("auth" in mod ? mod.auth : {}) as Record<string, unknown>,\n      main: mod.main as (...args: unknown[]) => unknown,\n      rateLimit: mod.rateLimit as number | false | undefined,\n      httpMethod: mod.httpMethod as 'GET' | 'POST' | 'PUT' | 'DELETE' | undefined,\n      inputType: ${JSON.stringify(getInputTypeFromFile(normalized))},\n      inputTypeFilePath: ${JSON.stringify(workspaceRelativePath)},\n      validation: mod.validation as 'strict' | 'relaxed' | { input: 'skip' | 'strict' } | undefined,\n      errorFormatter: mod.errorFormatter as ((...args: unknown[]) => unknown) | undefined,\n    };\n  })(),\n`;
      }

      // Sync
      if (normalized.includes('/_sync/')) {
        const match = /src\/(?:(.+?)\/)?_sync\/(.+)\.ts$/i.exec(normalized);
        if (!match) continue;
        const [, pagePath, syncNameWithVersion] = match;
        if (!syncNameWithVersion) continue;
        const syncMatch = SYNC_VERSION_TOKEN_REGEX.exec(syncNameWithVersion);
        if (!syncMatch) continue;

        const kind = syncMatch[1];
        const version = `v${syncMatch[2] ?? ''}`;
        const syncName = syncNameWithVersion.replace(SYNC_VERSION_TOKEN_REGEX, '');
        const routeKey = pagePath ? `sync/${pagePath}/${syncName}/${version}` : `sync/${syncName}/${version}`;

        if (kind === 'client') {
          const varName = `syncClient${String(syncCount++)}`;
          syncImports.push(`import * as ${varName} from '${importPath}';`);
          syncMap += `  "${routeKey}_client": (${varName} as Record<string, unknown>).main as (...args: unknown[]) => unknown,\n`;
        }

        if (kind === 'server') {
          const varName = `syncServer${String(syncCount++)}`;
          syncImports.push(`import * as ${varName} from '${importPath}';`);
          const inputType = getSyncClientDataType(normalized);
          syncMap += `  "${routeKey}_server": (() => {\n    const mod = ${varName} as Record<string, unknown>;\n    return {\n      auth: (("auth" in mod ? mod.auth : {}) as Record<string, unknown>),\n      main: mod.main as (...args: unknown[]) => unknown,\n      inputType: ${JSON.stringify(inputType)},\n      inputTypeFilePath: ${JSON.stringify(workspaceRelativePath)},\n      validation: mod.validation as 'strict' | 'relaxed' | { input: 'skip' | 'strict' } | undefined,\n      errorFormatter: mod.errorFormatter as ((...args: unknown[]) => unknown) | undefined,\n    };\n  })(),\n`;
        }
      }
    }

    // Process Functions (Phase 1: all functions are included regardless of service)
    const { imports: functionImports, source: functionsMap } = renderFunctionsMap({
      modules: functionModules,
      importPrefix: '../../',
    });

    apiMap += '};\n';
    syncMap += '};\n';

    const importStatements = [
      ...apiImports,
      '',
      ...syncImports,
      '',
      ...functionImports,
    ].join('\n');

    const output = `${importStatements}\n\n${apiMap}\n${syncMap}\n${functionsMap}`;

    const outFileName = `generatedApis.${presetName}.ts`;
    const outDir = path.join(getServerDir(), 'prod');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, outFileName), output);
    console.log(`✅ server/prod/${outFileName} created for preset '${presetName}'`);
  }
};

export const runGenerateServerRequests = async (args: readonly string[] = []): Promise<number> => {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }

  const [error] = await tryCatch(() => generateServerRequests(args));
  if (error) {
    console.error(error);
    return 1;
  }
  return 0;
};
