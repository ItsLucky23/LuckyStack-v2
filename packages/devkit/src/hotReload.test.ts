import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

//? Drives the real watcher handlers from `setupWatchers` with chokidar, the
//? loader, the generator and the dependency graph replaced, so each case
//? asserts what a file event actually triggers.

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-hot-reload-'));
const SRC = path.join(ROOT, 'src');

const { watchers } = vi.hoisted(() => ({
  watchers: new Map<string, Record<string, (filePath: string) => void>>(),
}));

vi.mock('chokidar', () => ({
  watch: (target: string) => {
    const handlers: Record<string, (filePath: string) => void> = {};
    watchers.set(String(target), handlers);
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
  return { ...actual, ROOT_DIR: ROOT, getSrcDir: () => SRC, isProductionRuntime: () => false };
});

vi.mock('./loader', () => ({
  initializeFunctions: vi.fn(),
  upsertApiFromFile: vi.fn(),
  removeApiFromFile: vi.fn(),
  upsertSyncFromFile: vi.fn(),
  removeSyncFromFile: vi.fn(),
}));

vi.mock('./typeMapGenerator.js', () => ({ generateTypeMapFile: vi.fn() }));
vi.mock('./prismaClientCheck', () => ({ isPrismaClientMissing: () => false, runPrismaGenerate: vi.fn() }));
vi.mock('./importDependencyGraph', () => ({
  findAffectedTargets: vi.fn(),
  hasSourceChangedSince: () => false,
  invalidateGraphForFile: vi.fn(),
  isTestPath: (filePath: string) => filePath.endsWith('.test.ts'),
}));
vi.mock('./devServerRestart', () => ({ requestDevServerRestart: vi.fn(() => false) }));

vi.mock('./templateInjector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./templateInjector')>();
  return {
    ...actual,
    extractClientInputFromGeneratedTypes: vi.fn(() => '{ message: string }'),
    updateClientFileForDeletedServer: vi.fn(() => Promise.resolve(true)),
  };
});

const { getGeneratedApiSchemasPath } = await import('@luckystack/core');
const { setupWatchers } = await import('./hotReload');
const loader = await import('./loader');
const { generateTypeMapFile } = await import('./typeMapGenerator.js');
const { findAffectedTargets } = await import('./importDependencyGraph');
const { requestDevServerRestart } = await import('./devServerRestart');
const templateInjector = await import('./templateInjector');

const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

const writeFile = (relative: string, content: string): string => {
  const file = path.join(SRC, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file.replaceAll('\\', '/');
};

const eventsOf = (dir: string): Record<string, (filePath: string) => void> => {
  const handlers = watchers.get(dir);
  if (!handlers) throw new Error(`setupWatchers did not watch the ${dir} dir`);
  return handlers;
};
const srcEvents = (): Record<string, (filePath: string) => void> => eventsOf('src');

const affects = (routes: string[], typeMapAffected = routes.length > 0): void => {
  vi.mocked(findAffectedTargets).mockReturnValue({ routes: new Set(routes), typeMapAffected });
};

//? Debounce (120ms default) plus slack for the coalesced follow-up tasks.
const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(1000);
};

const logged = (): string => logSpy.mock.calls.map((call) => String(call[0])).join('\n');

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate'] });
  setupWatchers();
  await settle(); //? let the boot-time generation run before the cases start
});

afterAll(() => {
  vi.useRealTimers();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  affects([]);
  vi.mocked(requestDevServerRestart).mockReturnValue(false);
});

describe('deleting a sync server', () => {
  it('still migrates the client when another sync event lands in the debounce window', async () => {
    const clientPath = writeFile('chat/_sync/x_client_v1.ts', 'export const main = () => ({});\n');
    const serverPath = path.join(SRC, 'chat/_sync/x_server_v1.ts').replaceAll('\\', '/');
    const otherSync = writeFile('chat/_sync/y_server_v1.ts', 'export const main = () => ({});\n');

    srcEvents().unlink?.(serverPath);
    await vi.advanceTimersByTimeAsync(30);
    //? Reschedules the 'sync' task, which used to drop the client rewrite.
    srcEvents().change?.(otherSync);
    await settle();

    expect(templateInjector.extractClientInputFromGeneratedTypes).toHaveBeenCalledWith('chat', 'x', 'v1');
    expect(templateInjector.updateClientFileForDeletedServer).toHaveBeenCalledWith(clientPath, '{ message: string }');
  });

  it('leaves the client alone when the server is back before the task runs', async () => {
    writeFile('chat/_sync/z_client_v1.ts', 'export const main = () => ({});\n');
    const serverPath = writeFile('chat/_sync/z_server_v1.ts', 'export const main = () => ({});\n');

    srcEvents().unlink?.(serverPath);
    await settle();

    expect(templateInjector.updateClientFileForDeletedServer).not.toHaveBeenCalled();
  });
});

describe('generated outputs', () => {
  it('a write to the Zod schema file does not start another generation run', async () => {
    const schemasPath = path.resolve(getGeneratedApiSchemasPath()).replaceAll('\\', '/');

    srcEvents().change?.(schemasPath);
    await settle();

    expect(generateTypeMapFile).not.toHaveBeenCalled();
    expect(findAffectedTargets).not.toHaveBeenCalled();
  });
});

describe('files under a marker that are not routes', () => {
  it('a helper edit regenerates types and cascades to dependent routes', async () => {
    const helper = writeFile('chat/_api/_lib/helpers.ts', 'export const greet = () => "hi";\n');
    const route = path.join(SRC, 'chat/_api/send_v1.ts').replaceAll('\\', '/');
    affects([route]);

    srcEvents().change?.(helper);
    await settle();

    expect(logged()).not.toContain('Invalid API filename');
    expect(findAffectedTargets).toHaveBeenCalledWith(new Set([helper]));
    expect(generateTypeMapFile).toHaveBeenCalled();
    expect(vi.mocked(loader.upsertApiFromFile).mock.calls.map(([file]) => file)).toEqual([route]);
  });

  it('a new empty helper is not overwritten with route guidance', async () => {
    const helper = writeFile('chat/_api/_lib/empty.ts', '');

    srcEvents().add?.(helper);
    await settle();

    expect(fs.readFileSync(helper, 'utf8')).toBe('');
    expect(loader.upsertApiFromFile).not.toHaveBeenCalled();
  });

  it('a co-located test file is not treated as a misnamed route', async () => {
    const testFile = writeFile('chat/_api/send.test.ts', 'export {};\n');

    srcEvents().change?.(testFile);
    await settle();

    expect(logged()).not.toContain('Invalid API filename');
    expect(generateTypeMapFile).not.toHaveBeenCalled();
  });
});

describe('a dependency of a route changes', () => {
  it('asks the supervisor to restart instead of re-importing the route', async () => {
    const helper = writeFile('chat/helpers.ts', 'export const x = 1;\n');
    const route = path.join(SRC, 'chat/_api/send_v1.ts').replaceAll('\\', '/');
    affects([route]);
    vi.mocked(requestDevServerRestart).mockReturnValue(true);

    srcEvents().change?.(helper);
    await settle();

    expect(requestDevServerRestart).toHaveBeenCalledWith(helper);
    expect(loader.upsertApiFromFile).not.toHaveBeenCalled();
    //? The restarted server generates on boot; a run here only delays it.
    expect(generateTypeMapFile).not.toHaveBeenCalled();
  });

  it('without a supervisor it reloads the routes and says a restart is needed', async () => {
    const helper = writeFile('chat/helpers.ts', 'export const x = 2;\n');
    const route = path.join(SRC, 'chat/_api/send_v1.ts').replaceAll('\\', '/');
    affects([route]);

    srcEvents().change?.(helper);
    await settle();

    expect(loader.upsertApiFromFile).toHaveBeenCalledWith(route, { reuseProgram: true });
    expect(logged()).toContain('keep running its old code until you restart the dev server');
  });

  it('a burst of changes gets one lookup and one restart', async () => {
    const files = ['a', 'b', 'c'].map((name) => writeFile(`chat/${name}.ts`, 'export {};\n'));
    affects([path.join(SRC, 'chat/_api/send_v1.ts').replaceAll('\\', '/')]);
    vi.mocked(requestDevServerRestart).mockReturnValue(true);

    for (const file of [...files, ...files]) srcEvents().change?.(file);
    await settle();

    expect(vi.mocked(findAffectedTargets).mock.calls).toEqual([[new Set(files)]]);
    expect(requestDevServerRestart).toHaveBeenCalledTimes(1);
  });

  it('migrates the client of a deleted sync server before it restarts', async () => {
    //? The restarted server generates types without the deleted route, so the
    //? input type the client needs is only available before the restart.
    const clientPath = writeFile('chat/_sync/gone_client_v1.ts', 'export const main = () => ({});\n');
    const helper = writeFile('chat/helpers.ts', 'export const x = 3;\n');
    affects([path.join(SRC, 'chat/_api/send_v1.ts').replaceAll('\\', '/')]);
    vi.mocked(requestDevServerRestart).mockReturnValue(true);

    srcEvents().unlink?.(path.join(SRC, 'chat/_sync/gone_server_v1.ts'));
    srcEvents().change?.(helper);
    await settle();

    expect(templateInjector.updateClientFileForDeletedServer).toHaveBeenCalledWith(clientPath, '{ message: string }');
    expect(requestDevServerRestart).toHaveBeenCalledTimes(1);
  });
});

describe('when the type map is regenerated', () => {
  const changes: [string, () => void, boolean][] = [
    ['a UI file nothing generated depends on', () => { srcEvents().change?.(writeFile('chat/Panel.tsx', 'export {};\n')); }, false],
    ['a test file next to a route', () => { srcEvents().change?.(writeFile('chat/_api/send.test.ts', 'export {};\n')); }, false],
    ['a test file in a function dir', () => { eventsOf('functions').change?.(path.join(ROOT, 'functions/db.test.ts')); }, false],
    ['a file the lookup calls relevant', () => { affects([], true); srcEvents().change?.(writeFile('chat/model.ts', 'export {};\n')); }, true],
    ['a new file, which can take over an import', () => { srcEvents().add?.(writeFile('chat/fresh.ts', 'export {};\n')); }, true],
    ['a new empty page, once its template is written', () => {
      const page = writeFile('fresh/page.tsx', '');
      srcEvents().add?.(page);
      setTimeout(() => { srcEvents().change?.(page); }, 100);
    }, true],
    ['a new file in a function dir', () => { eventsOf('functions').add?.(path.join(ROOT, 'functions/fresh.ts')); }, true],
    ['a new test file', () => { srcEvents().add?.(writeFile('chat/fresh.test.ts', 'export {};\n')); }, false],
    ['an added route', () => { srcEvents().add?.(writeFile('chat/_api/fresh_v1.ts', 'export const main = () => ({});\n')); }, true],
    ['a deleted route', () => { srcEvents().unlink?.(path.join(SRC, 'chat/_api/old_v1.ts')); }, true],
    ['a non-script file in a function dir', () => { eventsOf('functions').change?.(path.join(ROOT, 'functions/data.json')); }, true],
  ];

  it.each(changes)('%s', async (_label, change, regenerates) => {
    change();
    await settle();
    expect(generateTypeMapFile).toHaveBeenCalledTimes(regenerates ? 1 : 0);
  });
});

describe('one failing step', () => {
  it('does not drop the rest of the round', async () => {
    const badRoute = writeFile('items/_api/bad_v1.ts', 'export const main = () => 1;\n');
    const goodRoute = writeFile('items/_sync/good_server_v1.ts', 'export const main = () => 1;\n');
    vi.mocked(loader.upsertApiFromFile).mockRejectedValueOnce(new Error('unsupported input type'));

    srcEvents().change?.(badRoute);
    srcEvents().change?.(goodRoute);
    await settle();

    expect(loader.upsertSyncFromFile).toHaveBeenCalledTimes(1);
    expect(generateTypeMapFile).toHaveBeenCalledTimes(1);
    expect(logged()).toContain('unsupported input type');
  });
});

describe('blocking work is visible', () => {
  it('logs how long type-map regeneration took', async () => {
    const route = writeFile('chat/_api/send_v1.ts', 'export const main = () => ({});\n');

    srcEvents().change?.(route);
    await settle();

    expect(logged()).toMatch(/type map regenerated in \d+ms/);
    expect(logged()).toMatch(/API reloaded in \d+ms/);
  });
});
