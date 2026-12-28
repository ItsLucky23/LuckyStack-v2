//? Regression test for `scripts/generateServerRequests.ts` (root + template):
//?   a. `syncs` map types and emits `_client` sync entries cleanly so `tsc --noEmit`
//?      passes when a project has client sync handlers.
//?   b. Test files (`.test.ts`, `.tests.ts`, `.spec.ts`) and test directories
//?      (`__tests__`, `__mocks__`, both below and above route markers) are excluded,
//?      matching the dev loader and type-map discovery.
//?   c. Helpers below `_api/` (`_api/_lib/*`) and non-versioned files are never
//?      imported into the generated production map.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const TEMPLATE = path.join(REPO_ROOT, 'packages', 'create-luckystack-app', 'template');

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

const FIXTURE: Record<string, string> = {
  'package.json': '{ "name": "generate-server-requests-fixture", "private": true, "type": "module" }\n',
  'tsconfig.server.json': JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ES2022',
      moduleResolution: 'bundler',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
      lib: ['ES2023'],
    },
    include: ['functions/**/*', 'server/prod/**/*', 'src/**/_api/**/*', 'src/**/_sync/**/*'],
  }),
  'functions/greeting.ts': 'export const hello = (name: string): string => `hi ${name}`;\n',
  //? Valid API route + private helper under `_api/_lib/` (must NOT be imported)
  'src/items/_api/_lib/helper.ts': 'export const formatItem = (id: string): string => id.trim();\n',
  'src/items/_api/_lib/helper_v1.ts': 'export const main = () => ({ status: "error" });\n',
  'src/items/_api/save_v1.ts': [
    "import { formatItem } from './_lib/helper';",
    'export interface ApiParams { data: { id: string }; user: null }',
    "export const main = ({ data }: ApiParams) => ({ status: 'success' as const, id: formatItem(data.id) });",
    '',
  ].join('\n'),
  //? Co-located test files (must NOT be imported)
  'src/items/_api/save_v1.test.ts': 'throw new Error("should never be imported");\n',
  'src/items/_api/save_v1.tests.ts': 'throw new Error("should never be imported");\n',
  'src/items/_api/save_v1.spec.ts': 'throw new Error("should never be imported");\n',
  //? Test directories below and above markers (must NOT be imported)
  'src/items/_api/__tests__/fixture_v1.ts': 'export const main = () => ({ status: "error" });\n',
  'src/items/_api/__mocks__/mock_v1.ts': 'export const main = () => ({ status: "error" });\n',
  'src/items/__tests__/_api/fake_v1.ts': 'export const main = () => ({ status: "error" });\n',
  //? Non-marker folder whose name merely contains `_api` (must NOT be imported)
  'src/items/my_api/notARoute_v1.ts': 'export const main = () => ({ status: "error" });\n',
  //? Dev-only playground (excluded from prod)
  'src/playground/_api/demo_v1.ts': 'export const main = () => ({ status: "success" });\n',
  //? Paired sync server + typed sync client (`_client` emitted as bare `main` fn)
  'src/items/_sync/moved_server_v1.ts': [
    'export interface SyncParams { clientInput: { id: string }; user: null }',
    "export const main = ({ clientInput }: SyncParams) => ({ status: 'success' as const, id: clientInput.id });",
    '',
  ].join('\n'),
  'src/items/_sync/moved_client_v1.ts': [
    'export interface SyncParams { clientInput: { id: string }; serverOutput: { status: "success"; id: string } }',
    "export const main = ({ clientInput }: SyncParams) => ({ status: 'success' as const, echoed: clientInput.id });",
    '',
  ].join('\n'),
  'src/items/_sync/moved_server_v1.test.ts': 'throw new Error("should never be imported");\n',
  'src/items/_sync/_lib/syncHelper.ts': 'export const noop = (): void => {};\n',
};

const runGenerateServerRequests = async (): Promise<number> => {
  vi.resetModules();
  const exited = new Promise<number>((resolve) => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      resolve(Number(code ?? 0));
      return undefined as never;
    });
  });
  await import(/* @vite-ignore */ path.join(TEMPLATE, 'scripts', 'generateServerRequests.ts'));
  return exited;
};

beforeAll(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-gen-server-req-')));
  for (const [file, content] of Object.entries(FIXTURE)) {
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    fs.writeFileSync(path.join(workspace, file), content);
  }
  fs.mkdirSync(path.join(workspace, 'server/prod'), { recursive: true });
  vi.spyOn(process, 'cwd').mockReturnValue(workspace);
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'generateServerRequests.ts']);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('generateServerRequests', () => {
  it('emits valid typed output for sync clients and excludes helpers, test files, and test directories', async () => {
    expect(await runGenerateServerRequests()).toBe(0);

    const generatedPath = path.join(workspace, 'server', 'prod', 'generatedApis.default.ts');
    const output = fs.readFileSync(generatedPath, 'utf8');

    //? Valid routes are emitted
    expect(output).toContain('"api/items/save/v1"');
    expect(output).toContain('"sync/items/moved/v1_server"');
    expect(output).toContain('"sync/items/moved/v1_client"');
    expect(output).toContain('| ((...args: unknown[]) => unknown)');
    expect(output).toContain('as Record<string, unknown>).main as (...args: unknown[]) => unknown');

    //? Helpers, test files, test directories, non-marker folders, and playground are absent
    for (const forbidden of [
      '_lib/helper',
      'helper_v1',
      'syncHelper',
      '.test',
      '.tests',
      '.spec',
      '__tests__',
      '__mocks__',
      'my_api',
      'playground',
    ]) {
      expect(output, `unexpected reference to ${forbidden}`).not.toContain(forbidden);
    }

    //? Generated file must pass strict TypeScript typechecking with a typed `_client` sync handler
    const tscBin = path.join(REPO_ROOT, 'node_modules', '@typescript', 'native', 'bin', 'tsc');
    const check = spawnSync(process.execPath, [tscBin, '-p', path.join(workspace, 'tsconfig.server.json'), '--noEmit'], {
      cwd: workspace,
      encoding: 'utf8',
    });
    expect(check.status, `${check.stdout}\n${check.stderr}`).toBe(0);
  }, 60_000);

  it('matches dev route discovery and naming validation exclusions', async () => {
    const devkit = await import('@luckystack/devkit');
    const srcDir = path.join(workspace, 'src');

    //? Route naming validation must not complain about helpers, test files, or test dirs
    expect(() => devkit.assertValidRouteNaming({ srcDir, context: 'test' })).not.toThrow();

    //? Dev loader must load the exact same non-playground routes
    await devkit.initializeApis();
    await devkit.initializeSyncs();
    expect(Object.keys(devkit.devApis).filter((k) => !k.startsWith('api/playground/'))).toEqual(['api/items/save/v1']);
    expect(Object.keys(devkit.devSyncs).toSorted()).toEqual([
      'sync/items/moved/v1_client',
      'sync/items/moved/v1_server',
    ]);
  });
});
