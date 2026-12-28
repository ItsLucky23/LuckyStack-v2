//? Production server bundler (`@luckystack/devkit/bundle`).
//?
//? Compiles `server/server.ts` (TypeScript ESM) down to `dist/server.js`, which
//? `npm run prod` runs. Marks dependencies, Node builtins, optional adapter
//? peers, and `@luckystack/devkit` external so Node resolves them from
//? `node_modules` at runtime, while inlining the project's own `server/`,
//? `shared/`, `config.ts`, and `luckystack/` overlay code.
//?
//? CRITICAL: this subpath must NEVER import `@luckystack/core` (or the main
//? `@luckystack/server` barrel) at top level, so importing it never triggers
//? env loading or opens a Redis handle. Overlay discovery is loaded lazily
//? from `@luckystack/server/overlay` (side-effect-free).

import { build } from 'esbuild';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveProjectPackageEntry } from './internal/resolveProjectPackage';

export interface BundleServerOptions {
  /** Build-time constant replacements forwarded to esbuild's `define` (e.g. release/branch stamps). */
  define?: Record<string, string>;
  /** Extra module specifiers to keep external alongside package.json dependencies, Node builtins, and optional peer deps. */
  external?: readonly string[];
  /** Extra server bundles to emit under `dist/` with the same esbuild settings (`outputName -> sourceFile`). */
  entries?: Record<string, string>;
  /** Module path aliases forwarded to esbuild's `alias`. */
  alias?: Record<string, string>;
}

interface OverlayModule {
  OVERLAY_ORDER: readonly string[];
  collectOverlayEntries: (packageDir: string) => { fileNames: string[]; ignoredDirectoryNames: string[] };
}

interface PackageJsonDeps {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

//? Optional peer-deps that some `@luckystack/*` adapters reach behind a runtime
//? `require.resolve` guard + dynamic `import()`. They may not be installed; mark
//? them external so the bundle builds regardless of which adapters are wired.
const OPTIONAL_PEER_DEPS = [
  // @luckystack/email
  'nodemailer',
  'resend',
  // @luckystack/error-tracking
  '@sentry/node',
  'dd-trace',
  'hot-shots',
  'posthog-node',
  // @luckystack/secret-manager & @luckystack/email (optional — dynamically imported)
  '@luckystack/secret-manager',
  '@luckystack/email',
  // Runtime-native Drizzle SQLite branch; Node/esbuild must leave it for Bun.
  'bun:sqlite',
] as const;

const loadOverlayDiscovery = async (root: string): Promise<OverlayModule> => {
  //? Prefer `@luckystack/server/overlay` (side-effect-free, never loads core's
  //? env/Redis), resolved from the consumer project root so both installed apps
  //? and isolated temp fixtures resolve their own `@luckystack/server`.
  for (const subpath of ['./overlay', '.']) {
    const resolved = resolveProjectPackageEntry(root, '@luckystack/server', subpath);
    if (!resolved) continue;
    try {
      const mod = (await import(pathToFileURL(resolved).href)) as Partial<OverlayModule>;
      if (Array.isArray(mod.OVERLAY_ORDER) && typeof mod.collectOverlayEntries === 'function') {
        return {
          OVERLAY_ORDER: mod.OVERLAY_ORDER,
          collectOverlayEntries: mod.collectOverlayEntries,
        };
      }
    } catch {
      // Try next subpath.
    }
  }

  throw new Error(
    `[@luckystack/devkit/bundle] Could not load OVERLAY_ORDER and collectOverlayEntries from \`@luckystack/server\` in ${root}. `
    + 'Ensure `@luckystack/server` is installed and built.',
  );
};

const collectOverlayFiles = (overlayAbs: string, overlay: OverlayModule): string[] => {
  const files: string[] = [];
  if (!fs.existsSync(overlayAbs)) return files;
  for (const packageName of overlay.OVERLAY_ORDER) {
    const packageDir = path.join(overlayAbs, packageName);
    if (!fs.existsSync(packageDir)) continue;
    for (const fileName of overlay.collectOverlayEntries(packageDir).fileNames) {
      files.push(path.join(packageDir, fileName));
    }
  }
  return files;
};

//? The `luckystack/` overlay is loaded DYNAMICALLY by `bootstrapLuckyStack` at
//? runtime (it walks the folder and imports raw `.ts` files). That works under
//? tsx in dev, but the bundled server runs under plain `node`, where importing
//? a `.ts` file crashes with ERR_UNKNOWN_FILE_EXTENSION. So the bundle is built
//? from a GENERATED entry that statically imports every overlay file (esbuild
//? compiles them in) and registers an overlay loader via
//? `registerOverlayLoader` — `bootstrapLuckyStack` then skips the filesystem
//? walk. Order comes directly from `@luckystack/server/overlay`.
const writeBundleEntry = (root: string, overlay: OverlayModule): string => {
  const entryDir = path.join(root, 'node_modules', '.luckystack');
  fs.mkdirSync(entryDir, { recursive: true });
  const entryFile = path.join(entryDir, 'bundleServerEntry.mjs');
  const toEntryRelative = (absolutePath: string): string =>
    path.relative(entryDir, absolutePath).replaceAll('\\', '/');
  const overlayFiles = collectOverlayFiles(path.join(root, 'luckystack'), overlay);
  const lines = ['// GENERATED by @luckystack/devkit/bundle — do not edit.'];
  if (overlayFiles.length > 0) {
    lines.push(
      "import { registerOverlayLoader } from '@luckystack/server';",
      'registerOverlayLoader(async () => {',
      ...overlayFiles.map((file) => `  await import('${toEntryRelative(file)}');`),
      '});',
    );
  }
  lines.push(`await import('${toEntryRelative(path.join(root, 'server', 'server.ts'))}');`, '');
  fs.writeFileSync(entryFile, lines.join('\n'));
  return entryFile;
};

export const bundleServer = async (options: BundleServerOptions = {}): Promise<void> => {
  const root = process.cwd();
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
  ) as PackageJsonDeps;

  //? Everything declared as a (dev)dependency resolves from node_modules in prod,
  //? so it must stay external — bundling it in would duplicate code and break
  //? packages that rely on their own package.json / native bindings (e.g. sharp,
  //? prisma, socket.io). `@luckystack/devkit` is always external even in repos
  //? where it is a workspace rather than a listed dependency.
  const dependencyNames = [
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.devDependencies ?? {}),
  ];
  const nodeBuiltins = builtinModules.flatMap((moduleName) => {
    const normalized = moduleName.replace(/^node:/, '');
    return [normalized, `node:${normalized}`];
  });
  const external = [
    ...new Set([
      ...dependencyNames,
      ...nodeBuiltins,
      ...OPTIONAL_PEER_DEPS,
      '@luckystack/devkit',
      ...(options.external ?? []),
    ]),
  ];

  //? Source maps are OFF by default: shipping `dist/server.js.map` beside the
  //? bundle leaks the full readable server source (a source-disclosure risk if a
  //? consumer ever wires real dist/-rooted static serving). Opt in for local
  //? debugging with `BUNDLE_SERVER_SOURCEMAP=1`; production builds stay map-free.
  const enableSourcemap = process.env.BUNDLE_SERVER_SOURCEMAP === '1';

  const sharedBuildOptions = {
    bundle: true,
    platform: 'node' as const,
    target: 'node22',
    format: 'esm' as const,
    sourcemap: enableSourcemap,
    external,
    logLevel: 'info' as const,
    ...(options.define ? { define: options.define } : {}),
    ...(options.alias ? { alias: options.alias } : {}),
  };

  const overlay = await loadOverlayDiscovery(root);

  await build({
    entryPoints: [writeBundleEntry(root, overlay)],
    outfile: path.join(root, 'dist', 'server.js'),
    ...sharedBuildOptions,
  });

  //? Router-enabled scaffolds retain these two files. Bundle them into plain ESM
  //? so the minimal production image can start @luckystack/router without tsx or
  //? source TypeScript. Base scaffolds prune both files and skip this target.
  const routerEntries = {
    'deploy.config': path.join(root, 'deploy.config.ts'),
    'services.config': path.join(root, 'services.config.ts'),
  };
  if (Object.values(routerEntries).every((entry) => fs.existsSync(entry))) {
    await build({
      entryPoints: routerEntries,
      outdir: path.join(root, 'dist', 'router'),
      ...sharedBuildOptions,
    });
  }

  if (options.entries && Object.keys(options.entries).length > 0) {
    const extraEntryPoints = Object.fromEntries(
      Object.entries(options.entries).map(([outputName, sourceFile]) => [
        outputName.replace(/\.js$/, ''),
        path.resolve(root, sourceFile),
      ]),
    );
    await build({
      entryPoints: extraEntryPoints,
      outdir: path.join(root, 'dist'),
      ...sharedBuildOptions,
    });
  }
};
