//? `luckystack-devkit generate-artifacts` runs the type map and the server
//? request map in one process, the second step on the first one's TypeScript
//? Program. The result must equal running both commands on their own.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let workspace = '';
vi.mock('@luckystack/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@luckystack/core')>();
  return {
    ...actual,
    get ROOT_DIR() { return workspace; },
    getSrcDir: () => path.join(workspace, 'src'),
    getSharedDir: () => path.join(workspace, 'shared'),
    getServerDir: () => path.join(workspace, 'server'),
    getServerFunctionDirs: () => [path.join(workspace, 'functions')],
    getGeneratedSocketTypesPath: () => path.join(workspace, 'src/_sockets/apiTypes.generated.ts'),
    getGeneratedApiSchemasPath: () => path.join(workspace, 'src/_sockets/apiInputSchemas.generated.ts'),
    getGeneratedApiDocsPath: () => path.join(workspace, 'src/docs/apiDocs.generated.json'),
  };
});

const compiler = vi.hoisted(() => ({ programBuilds: 0 }));
vi.mock('typescript-7-api/sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('typescript-7-api/sync')>();
  return {
    ...actual,
    API: vi.fn(function API(...args: ConstructorParameters<typeof actual.API>) {
      return new Proxy(new actual.API(...args), {
        get: (api, property): unknown => {
          if (property === 'createSnapshot') compiler.programBuilds += 1;
          const member: unknown = Reflect.get(api, property, api);
          return typeof member === 'function' ? member.bind(api) as unknown : member;
        },
      });
    }),
  };
});

const FIXTURE: Record<string, string> = {
  'package.json': '{ "name": "generate-artifacts-fixture", "private": true, "type": "module" }\n',
  'tsconfig.server.json': JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'ES2022', moduleResolution: 'bundler',
      strict: true, noEmit: true, skipLibCheck: true, types: [], lib: ['ES2023'],
    },
    include: ['functions/**/*', 'src/**/_api/**/*', 'src/**/_sync/**/*'],
  }),
  'functions/greeting.ts': [
    'export interface Greeting { message: string; length: number }',
    'export const build = (name: string): Greeting => ({ message: name, length: name.length });',
    '',
  ].join('\n'),
  'src/items/model.ts': "export interface Item { id: string; tags: ('a' | 'b')[]; owner?: { name: string } }\n",
  'src/items/_api/save_v1.ts': [
    "import type { Functions } from '../../_sockets/apiTypes.generated';",
    "import type { Item } from '../model';",
    'export interface ApiParams { data: { item: Item }; user: null; functions: Functions }',
    "export const main = ({ functions }: ApiParams) => ({ status: 'success' as const, greeting: functions.greeting.build('x') });",
    '',
  ].join('\n'),
  'src/items/_sync/moved_server_v1.ts': [
    "import type { Item } from '../model';",
    "export interface SyncParams { clientInput: Pick<Item, 'id'>; user: null }",
    "export const main = ({ clientInput }: SyncParams) => ({ status: 'success' as const, id: clientInput.id });",
    '',
  ].join('\n'),
};

const readOutputs = (): Record<string, string> => Object.fromEntries([
  'src/_sockets/apiTypes.generated.ts',
  'src/_sockets/apiInputSchemas.generated.ts',
  'src/docs/apiDocs.generated.json',
  ...fs.readdirSync(path.join(workspace, 'server/prod')).map((file) => `server/prod/${file}`),
].map((file) => [file, fs.readFileSync(path.join(workspace, file), 'utf8')]));

const runCommand = async (kind: 'generateArtifacts' | 'generateTypeMaps' | 'generateServerRequests'): Promise<number> => {
  vi.resetModules();
  compiler.programBuilds = 0;
  if (kind === 'generateTypeMaps') {
    const { runGenerateTypeMaps } = await import('./generateTypeMaps');
    return runGenerateTypeMaps([]);
  }
  if (kind === 'generateServerRequests') {
    const { runGenerateServerRequests } = await import('./generateServerRequests');
    return runGenerateServerRequests([]);
  }
  const { runGenerateArtifacts } = await import('./generateArtifacts');
  return runGenerateArtifacts([]);
};

beforeAll(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-generate-artifacts-')));
  for (const [file, content] of Object.entries(FIXTURE)) {
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    fs.writeFileSync(path.join(workspace, file), content);
  }
  for (const dir of ['src/_sockets', 'server/prod']) fs.mkdirSync(path.join(workspace, dir), { recursive: true });
  vi.spyOn(process, 'cwd').mockReturnValue(workspace);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(workspace, { recursive: true });
});

describe('generate-artifacts', () => {
  it('writes what the two commands write on their own, with one Program', async () => {
    expect(await runCommand('generateTypeMaps')).toBe(0);
    expect(await runCommand('generateServerRequests')).toBe(0);
    const separate = readOutputs();
    expect(Object.keys(separate).some((file) => file.startsWith('server/prod/'))).toBe(true);
    expect(separate['src/_sockets/apiTypes.generated.ts']).toContain('length: number');
    for (const file of Object.keys(separate)) fs.rmSync(path.join(workspace, file));

    //? From a clean checkout: the bootstrap of the type map costs one build.
    expect(await runCommand('generateArtifacts')).toBe(0);
    expect(compiler.programBuilds).toBe(2);
    expect(readOutputs()).toEqual(separate);

    expect(await runCommand('generateArtifacts')).toBe(0);
    expect(compiler.programBuilds).toBe(1);
    expect(readOutputs()).toEqual(separate);
  }, 60_000);
});
