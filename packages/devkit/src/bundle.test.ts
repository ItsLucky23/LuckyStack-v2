//? Tests for `@luckystack/devkit/bundle` (`bundleServer`) from a temp project
//? outside the monorepo. Verifies side-effect-free import, overlay ordering,
//? test-file exclusion, router bundling, `define`, `external`, and extra `entries`.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEVKIT_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(DEVKIT_DIR, '..', '..');
const BUILT_BUNDLE = path.join(DEVKIT_DIR, 'dist', 'bundle.js');

const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const makeTempApp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-devkit-bundle-')));
  createdDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'node_modules', '@luckystack'), { recursive: true });
  fs.symlinkSync(DEVKIT_DIR, path.join(dir, 'node_modules', '@luckystack', 'devkit'), 'junction');
  fs.symlinkSync(path.join(REPO_ROOT, 'packages', 'server'), path.join(dir, 'node_modules', '@luckystack', 'server'), 'junction');
  fs.symlinkSync(path.join(REPO_ROOT, 'packages', 'core'), path.join(dir, 'node_modules', '@luckystack', 'core'), 'junction');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'temp-bundle-app',
      type: 'module',
      dependencies: {
        '@luckystack/core': '^0.21.0',
        '@luckystack/server': '^0.21.0',
      },
      devDependencies: {
        '@luckystack/devkit': '^0.21.0',
      },
    }, null, 2),
  );
  return dir;
};

describe('@luckystack/devkit/bundle', () => {
  it('stays side-effect-free at import and call time (never loads core env/Redis)', () => {
    //? `@luckystack/core` evaluates `bootstrapEnv()` on import and throws when
    //? `REDIS_PORT` is non-numeric. Importing `@luckystack/devkit/bundle` with
    //? an invalid `REDIS_PORT` proves core is never imported.
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { bundleServer } from ${JSON.stringify(pathToFileURL(BUILT_BUNDLE).href)}; console.log(typeof bundleServer);`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, REDIS_PORT: 'not-a-port' },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('function');
  });

  it('bundles server with overlay order, excludes test files, bundles router, and supports define/external/entries', () => {
    const dir = makeTempApp();

    //? Overlay files across multiple OVERLAY_ORDER slots + test files that must be excluded.
    const write = (rel: string, content: string): void => {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };

    write('luckystack/cron/jobs.ts', "globalThis.__overlayOrder.push('cron:jobs');\n");
    write('luckystack/cron/jobs.spec.ts', "globalThis.__overlayOrder.push('FORBIDDEN_SPEC');\n");
    write('luckystack/login/index.ts', "globalThis.__overlayOrder.push('login:index');\n");
    write('luckystack/login/fake.tests.ts', "globalThis.__overlayOrder.push('FORBIDDEN_TESTS');\n");
    write('luckystack/core/z.ts', "globalThis.__overlayOrder.push('core:z');\n");
    write('luckystack/core/index.ts', "globalThis.__overlayOrder.push('core:index');\n");
    write('luckystack/core/unit.test.ts', "globalThis.__overlayOrder.push('FORBIDDEN_TEST');\n");
    write('luckystack/core/__tests__/ignored.ts', "globalThis.__overlayOrder.push('FORBIDDEN_DIR');\n");

    write(
      'server/server.ts',
      [
        "import type { ExternalPkg } from 'extra-external-pkg';",
        'declare const __BUILD_STAMP__: string;',
        "export const keepExternal = async (): Promise<ExternalPkg> => (await import('extra-external-pkg')) as ExternalPkg;",
        'console.log(JSON.stringify({ stamp: __BUILD_STAMP__ }));',
        '',
      ].join('\n'),
    );

    write('deploy.config.ts', "export default { environments: { local: { bindings: {} } }, resources: {} };\n");
    write('services.config.ts', "export default { services: { system: { source: 'root' } }, presets: { default: { services: ['system'] } } };\n");

    write(
      'scripts/migrate.ts',
      [
        'declare const __BUILD_STAMP__: string;',
        'console.log(JSON.stringify({ script: "migrate", stamp: __BUILD_STAMP__ }));',
        '',
      ].join('\n'),
    );
    write(
      'scripts/docWorker.ts',
      [
        'declare const __BUILD_STAMP__: string;',
        'console.log(JSON.stringify({ script: "docWorker", stamp: __BUILD_STAMP__ }));',
        '',
      ].join('\n'),
    );

    write(
      'scripts/bundleServer.mjs',
      [
        "import { bundleServer } from '@luckystack/devkit/bundle';",
        'await bundleServer({',
        "  define: { __BUILD_STAMP__: JSON.stringify('release-1.2.3') },",
        "  external: ['extra-external-pkg'],",
        "  entries: { migrate: 'scripts/migrate.ts', 'workers/doc.js': 'scripts/docWorker.ts' },",
        '});',
        '',
      ].join('\n'),
    );

    //? Run with invalid REDIS_PORT too: `@luckystack/server/overlay` is side-effect-free,
    //? so even executing `bundleServer()` never triggers `@luckystack/core`'s env bootstrap.
    const buildRes = spawnSync(process.execPath, ['scripts/bundleServer.mjs'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, REDIS_PORT: 'not-a-port' },
    });
    expect(buildRes.status, `${buildRes.stdout}\n${buildRes.stderr}`).toBe(0);

    const serverBundle = fs.readFileSync(path.join(dir, 'dist', 'server.js'), 'utf8');
    expect(serverBundle).toContain('release-1.2.3');
    expect(serverBundle).toContain('extra-external-pkg');
    expect(serverBundle).not.toContain('FORBIDDEN_TEST');
    expect(serverBundle).not.toContain('FORBIDDEN_TESTS');
    expect(serverBundle).not.toContain('FORBIDDEN_SPEC');
    expect(serverBundle).not.toContain('FORBIDDEN_DIR');

    //? Generated overlay entry must preserve OVERLAY_ORDER + index-first + alphabetical.
    const generatedEntry = fs.readFileSync(path.join(dir, 'node_modules', '.luckystack', 'bundleServerEntry.mjs'), 'utf8');
    const coreIndexPos = generatedEntry.indexOf('luckystack/core/index.ts');
    const coreZPos = generatedEntry.indexOf('luckystack/core/z.ts');
    const loginIndexPos = generatedEntry.indexOf('luckystack/login/index.ts');
    const cronJobsPos = generatedEntry.indexOf('luckystack/cron/jobs.ts');
    expect(coreIndexPos).toBeGreaterThan(-1);
    expect(coreZPos).toBeGreaterThan(coreIndexPos);
    expect(loginIndexPos).toBeGreaterThan(coreZPos);
    expect(cronJobsPos).toBeGreaterThan(loginIndexPos);

    //? Router bundles emitted
    expect(fs.existsSync(path.join(dir, 'dist', 'router', 'deploy.config.js'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'dist', 'router', 'services.config.js'))).toBe(true);

    //? Extra entries emitted with the same `define` settings and runnable under plain Node
    const migrateRun = spawnSync(process.execPath, [path.join(dir, 'dist', 'migrate.js')], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(migrateRun.status, migrateRun.stderr).toBe(0);
    expect(JSON.parse(migrateRun.stdout.trim())).toEqual({ script: 'migrate', stamp: 'release-1.2.3' });

    const workerRun = spawnSync(process.execPath, [path.join(dir, 'dist', 'workers', 'doc.js')], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(workerRun.status, workerRun.stderr).toBe(0);
    expect(JSON.parse(workerRun.stdout.trim())).toEqual({ script: 'docWorker', stamp: 'release-1.2.3' });
  }, 30_000);

  it('names the missing package when the installed server has no overlay subpath', () => {
    const dir = makeTempApp();
    fs.rmSync(path.join(dir, 'node_modules', '@luckystack', 'server'));
    const serverDir = path.join(dir, 'node_modules', '@luckystack', 'server');
    fs.mkdirSync(serverDir);
    fs.writeFileSync(path.join(serverDir, 'package.json'), JSON.stringify({ name: '@luckystack/server', exports: { '.': './index.js' } }));
    fs.writeFileSync(path.join(serverDir, 'index.js'), "console.log('BARREL_LOADED');\n");

    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "import { bundleServer } from '@luckystack/devkit/bundle'; await bundleServer();"],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('same version as `@luckystack/devkit`');
    expect(result.stdout).not.toContain('BARREL_LOADED');
  });
});
