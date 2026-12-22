import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

//? One save round shares one TypeScript Program. Rebuilding it per reloaded
//? route once froze a 417-route dev server for 15 minutes after one save, and
//? every result was still correct, so only counting the builds catches it.
//? Everything but the file watcher is real, compiler process included.

let workspace = '';

const { watchers, compiler } = vi.hoisted(() => ({
  watchers: new Map<string, Record<string, (filePath: string) => void>>(),
  compiler: { programBuilds: 0, running: 0 },
}));

//? Counts at the compiler library, so the numbers do not depend on how devkit
//? caches. A Proxy, because the library defines its methods on first use.
vi.mock('typescript-7-api/sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('typescript-7-api/sync')>();
  const createCountingApi = (...args: ConstructorParameters<typeof actual.API>) => {
    compiler.running += 1;
    return new Proxy(new actual.API(...args), {
      get: (api, property): unknown => {
        if (property === 'createSnapshot') compiler.programBuilds += 1;
        if (property === 'close') compiler.running -= 1;
        const member: unknown = Reflect.get(api, property, api);
        return typeof member === 'function' ? member.bind(api) as unknown : member;
      },
    });
  };
  return { ...actual, API: vi.fn(function API(...args: ConstructorParameters<typeof actual.API>) { return createCountingApi(...args); }) };
});

vi.mock('chokidar', () => ({
  watch: (target: string) => {
    const handlers: Record<string, (filePath: string) => void> = {};
    watchers.set(target, handlers);
    const watcher = {
      on: (event: string, handler: (filePath: string) => void) => {
        handlers[event] = handler;
        return watcher;
      },
    };
    return watcher;
  },
}));

vi.mock('@luckystack/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@luckystack/core')>();
  return {
    ...actual,
    get ROOT_DIR() { return workspace; },
    getSrcDir: () => path.join(workspace, 'src'),
    getSharedDir: () => path.join(workspace, 'shared'),
    getServerFunctionDirs: () => [path.join(workspace, 'functions'), path.join(workspace, 'shared')],
    getGeneratedSocketTypesPath: () => path.join(workspace, 'src/_sockets/apiTypes.generated.ts'),
    getGeneratedApiSchemasPath: () => path.join(workspace, 'src/_sockets/apiInputSchemas.generated.ts'),
    getGeneratedApiDocsPath: () => path.join(workspace, 'src/docs/apiDocs.generated.json'),
    isProductionRuntime: () => false,
  };
});

vi.mock('./prismaClientCheck', () => ({ isPrismaClientMissing: () => false, runPrismaGenerate: vi.fn() }));
vi.mock('./devServerRestart', () => ({ requestDevServerRestart: () => false }));

import { registerProjectConfig } from '@luckystack/core';
import { setupWatchers } from './hotReload';
import { devApis, devSyncs, initializeAll, upsertApiFromFile, upsertSyncFromFile } from './loader';
import { resolveRuntimeTypeText } from './runtimeTypeResolver';
import { generateTypeMapFile } from './typeMapGenerator';
import { getServerProgram } from './typeMap/tsApi';

let logged: string[] = [];
let onLog: ((line: string) => void) | undefined;

const write = (relative: string, lines: string[]): string => {
  const file = path.join(workspace, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
};

const emitChange = (filePath: string, watchedDir = 'src'): void => {
  watchers.get(watchedDir)?.change?.(filePath);
};

const countLogged = (text: string): number => logged.filter((line) => line.includes(text)).length;

const waitForLog = async (text: string, times = 1): Promise<void> => {
  await vi.waitFor(() => { expect(countLogged(text), logged.join('\n')).toBeGreaterThanOrEqual(times); }, { timeout: 25_000, interval: 20 });
};

//? The compiler stops as the last act of a round.
const roundEnd = async (): Promise<void> => {
  await vi.waitFor(() => { expect(compiler.running).toBe(0); }, { timeout: 5000, interval: 5 });
};

const writePayload = (field: string): string =>
  write('src/items/model.ts', [`export interface Payload { ${field} }`]);

const apiRoute = (imports: string, input: string): string[] => [
  imports,
  `export interface ApiParams { data: { payload: ${input} }; user: null }`,
  "export const main = ({ data }: ApiParams) => ({ status: 'success' as const, payload: data.payload });",
];

const syncRoute = (input: string): string[] => [
  "import type { Payload } from '../model';",
  `export interface SyncParams { clientInput: { payload: ${input} }; user: null }`,
  "export const main = ({ clientInput }: SyncParams) => ({ status: 'success' as const, payload: clientInput.payload });",
];

const PAYLOAD_IMPORT = "import type { Payload } from '../model';";
const API_ROUTE = 'src/items/_api/a_v1.ts';
const SYNC_ROUTE = 'src/items/_sync/push_server_v1.ts';

const inputTypeOf = (registry: Record<string, unknown>, key: string): string =>
  (registry[key] as { inputType: string }).inputType;

const everyInputType = (): string[] => [
  inputTypeOf(devApis, 'api/items/a/v1'),
  inputTypeOf(devApis, 'api/items/b/v1'),
  inputTypeOf(devSyncs, 'sync/items/push/v1_server'),
  fs.readFileSync(path.join(workspace, 'src/_sockets/apiTypes.generated.ts'), 'utf8'),
];

const resetCounters = (): void => {
  logged = [];
  compiler.programBuilds = 0;
};

beforeAll(async () => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-one-program-')));
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    const line = args.map(String).join(' ');
    logged.push(line);
    onLog?.(line);
  });
  registerProjectConfig({ dev: { hotReloadDebounceMs: 20 } });

  write('package.json', ['{ "name": "one-program-fixture", "private": true, "type": "module" }']);
  write('tsconfig.server.json', [JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'ES2022', moduleResolution: 'bundler',
      strict: true, noEmit: true, skipLibCheck: true, types: [], lib: ['ES2023'],
    },
    include: ['functions/**/*', 'shared/**/*', 'src/**/_api/**/*', 'src/**/_sync/**/*'],
  })]);
  writePayload('id: string');
  write('src/items/label.ts', ['export const label = { text: "a" };']);
  write('functions/greet.ts', ["import { label } from '../src/items/label';", 'export const greeting = label;']);
  write(API_ROUTE, apiRoute(PAYLOAD_IMPORT, 'Payload'));
  write('src/items/_api/b_v1.ts', apiRoute(PAYLOAD_IMPORT, 'Payload[]'));
  write(SYNC_ROUTE, syncRoute('Payload'));
  write('src/items/_sync/pull_server_v1.ts', syncRoute('Payload[]'));
  write('src/items/Button.tsx', ['export const Button = () => null;']);
  fs.mkdirSync(path.join(workspace, 'src/_sockets'), { recursive: true });

  //? Boot of a project whose generated types are current, the common case.
  generateTypeMapFile({ quiet: true });
  resetCounters();
  await initializeAll();
  setupWatchers();
  await waitForLog('type map ready in background');
  await roundEnd();
}, 60_000);

afterAll(() => {
  registerProjectConfig({});
  fs.rmSync(workspace, { recursive: true });
});

beforeEach((context) => {
  onLog = undefined;
  if (context.task.name !== BOOT_CASE) resetCounters();
});

const BOOT_CASE = 'boot: the initial type map reads the Program that loading the routes built';

describe('one Program per save round', () => {
  it(BOOT_CASE, () => {
    expect(compiler.programBuilds).toBe(1);
  });

  it('four reloaded routes and the type map share one build', async () => {
    const model = writePayload('id: string; count: number');
    emitChange(model);
    emitChange(model);
    await waitForLog('type map regenerated');
    await waitForLog('reloaded in', 4);

    expect(compiler.programBuilds).toBe(1);
    await roundEnd();
    for (const types of everyInputType()) expect(types).toContain('count: number');
  });

  it('a save during a round gets its own round with a new Program', async () => {
    const model = writePayload('first: string');
    onLog = (line) => {
      if (!line.includes('API reloaded')) return;
      onLog = undefined;
      emitChange(writePayload('second: string'));
    };
    emitChange(model);
    await waitForLog('type map regenerated', 2);

    expect(compiler.programBuilds).toBe(2);
    await roundEnd();
    for (const types of everyInputType()) expect(types).toContain('second: string');
  });

  it('a changed Functions interface costs one extra build, for the bootstrap', async () => {
    emitChange(write('src/items/label.ts', ['export const label = { text: "a", size: 1 };']));
    await waitForLog('type map regenerated');

    expect(compiler.programBuilds).toBe(2);
    expect(everyInputType().at(-1)).toContain('size: number');
  });

  it('stops the compiler when generation throws', async () => {
    const misnamed = write('src/items/_api/misnamed.ts', ['export const main = () => ({});']);
    emitChange(path.join(workspace, API_ROUTE));
    await waitForLog('type map regeneration failed');
    fs.rmSync(misnamed);

    expect(compiler.programBuilds).toBe(1);
    await roundEnd();
  });

  it('builds nothing for a UI file, and stops a compiler a request had started', async () => {
    getServerProgram();
    expect(compiler.running).toBe(1);
    resetCounters();
    const button = write('src/items/Button.tsx', ['export const Button = () => "x";']);
    emitChange(button);
    await waitForLog('No API/Sync routes depend on');

    await roundEnd();
    expect(compiler.programBuilds).toBe(0);
    expect(countLogged('type map regenerated')).toBe(0);
  });
});

describe('a save during startup', () => {
  it('reaches the generated types although no watcher saw it', async () => {
    await initializeAll();
    writePayload('savedDuringBoot: string');
    setupWatchers();
    await waitForLog('type map ready in background');
    await roundEnd();

    expect(compiler.programBuilds).toBe(2);
    expect(everyInputType().at(-1)).toContain('savedDuringBoot: string');
  });
});

describe('current types outside a round', () => {
  it('direct loader and generator calls read the files as they are on disk', async () => {
    getServerProgram();
    writePayload('direct: boolean');
    await upsertApiFromFile(path.join(workspace, API_ROUTE));
    expect(inputTypeOf(devApis, 'api/items/a/v1')).toContain('direct: boolean');

    writePayload('directSync: boolean');
    await upsertSyncFromFile(path.join(workspace, SYNC_ROUTE));
    expect(inputTypeOf(devSyncs, 'sync/items/push/v1_server')).toContain('directSync: boolean');

    writePayload('directMap: boolean');
    generateTypeMapFile({ quiet: true });
    expect(everyInputType().at(-1)).toContain('directMap: boolean');
  });

  it('a resolved runtime type does not outlive the Program it was read from', async () => {
    const request = { typeText: 'Payload', filePath: path.join(workspace, API_ROUTE) };
    writePayload('before: string');
    expect(resolveRuntimeTypeText(request)).toMatchObject({ typeText: expect.stringContaining('before') as string });

    emitChange(writePayload('after: string'));
    await waitForLog('type map regenerated');
    expect(resolveRuntimeTypeText(request)).toMatchObject({ typeText: expect.stringContaining('after') as string });
  });
});
