//? CLI-level tests for `luckystack-devkit` (`scaffold-page`, `scaffold-test`,
//? command dispatch, and plain-Node -> tsx re-exec). Runs the built bin under
//? plain Node against throwaway temp projects so every path (re-exec,
//? consumer TypeScript rules, template overrides, exclusive creation, exit
//? codes) is exercised end-to-end.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildTsxReexecSpec, isRunningUnderTsx, TSX_ACTIVE_ENV } from './reexecWithTsx';
import { buildPrismaSpawnSpec, quoteWindowsCmdArg } from './prisma';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEVKIT_DIR = path.resolve(HERE, '..', '..');
const REPO_ROOT = path.resolve(DEVKIT_DIR, '..', '..');
const BUILT_BIN = path.join(DEVKIT_DIR, 'dist', 'cli', 'devkit.js');

const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const makeTempProject = (options: { linkPackages?: boolean } = {}): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-devkit-cli-')));
  createdDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'temp-app', type: 'module' }, null, 2));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  if (options.linkPackages) {
    fs.mkdirSync(path.join(dir, 'node_modules', '@luckystack'), { recursive: true });
    fs.symlinkSync(DEVKIT_DIR, path.join(dir, 'node_modules', '@luckystack', 'devkit'), 'junction');
    fs.symlinkSync(path.join(REPO_ROOT, 'packages', 'core'), path.join(dir, 'node_modules', '@luckystack', 'core'), 'junction');
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules', 'tsx'), path.join(dir, 'node_modules', 'tsx'), 'junction');
  }
  return dir;
};

const runBuiltCli = (args: string[], cwd: string, extraEnv: Record<string, string | undefined> = {}) => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  delete env[TSX_ACTIVE_ENV];
  return spawnSync(process.execPath, [BUILT_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
};

describe('reexecWithTsx helpers', () => {
  it('detects tsx from env sentinel or execArgv', () => {
    expect(isRunningUnderTsx([], {})).toBe(false);
    expect(isRunningUnderTsx([], { [TSX_ACTIVE_ENV]: '1' })).toBe(true);
    expect(isRunningUnderTsx(['--import', 'file:///app/node_modules/tsx/dist/loader.mjs'], {})).toBe(true);
  });

  it('includes --tsconfig tsconfig.server.json only when present', () => {
    const withTsconfig = buildTsxReexecSpec({
      tsxCliPath: '/app/node_modules/tsx/dist/cli.mjs',
      cwd: '/app',
      entryScript: '/app/bin/devkit.js',
      argv: ['scaffold-page', 'about'],
      execPath: '/usr/bin/node',
      fileExists: () => true,
    });
    expect(withTsconfig.args).toEqual([
      '/app/node_modules/tsx/dist/cli.mjs',
      '--tsconfig',
      'tsconfig.server.json',
      path.resolve('/app/bin/devkit.js'),
      'scaffold-page',
      'about',
    ]);

    const withoutTsconfig = buildTsxReexecSpec({
      tsxCliPath: '/app/node_modules/tsx/dist/cli.mjs',
      cwd: '/app',
      entryScript: '/app/bin/devkit.js',
      argv: ['scaffold-page', 'about'],
      execPath: '/usr/bin/node',
      fileExists: () => false,
    });
    expect(withoutTsconfig.args).not.toContain('--tsconfig');
  });
});

describe('luckystack-devkit CLI', () => {
  it('prints usage and exits 2 on missing or unknown command', () => {
    const dir = makeTempProject();
    const missing = runBuiltCli([], dir);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('Usage:');

    const unknown = runBuiltCli(['no-such-command'], dir);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('Unknown command: no-such-command');
    expect(unknown.stderr).toContain('Usage:');
  });

  it('scaffolds a valid page using bundled fallback, strips lint header, and refuses overwrite', () => {
    const dir = makeTempProject();

    const first = runBuiltCli(['scaffold-page', 'housing/renting'], dir);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain('src/housing/renting/page.tsx');
    expect(first.stdout).toContain('/housing/renting');
    expect(first.stdout).toContain('page_plain');

    const createdPath = path.join(dir, 'src', 'housing', 'renting', 'page.tsx');
    const content = fs.readFileSync(createdPath, 'utf8');
    expect(content).toContain("export const template = 'plain';");
    expect(content).toContain("'../../../config'");
    expect(content).not.toContain('{{REL_PATH}}');
    expect(content).not.toContain('eslint-disable');

    //? Existing page must fail clearly and leave contents untouched.
    fs.writeFileSync(createdPath, '// custom user content\n');
    const second = runBuiltCli(['scaffold-page', 'housing/renting'], dir);
    expect(second.status).toBe(1);
    expect(second.stderr).toContain('already exists');
    expect(fs.readFileSync(createdPath, 'utf8')).toBe('// custom user content\n');
  });

  it('accepts trailing page.tsx / page.jsx and rejects reserved folders and dot segments', () => {
    const dir = makeTempProject();

    const tsxRes = runBuiltCli(['scaffold-page', '_marketing/landing/page.tsx'], dir);
    expect(tsxRes.status, tsxRes.stderr).toBe(0);
    expect(tsxRes.stdout).toContain('route: /landing');
    expect(fs.existsSync(path.join(dir, 'src', '_marketing', 'landing', 'page.tsx'))).toBe(true);

    const jsxRes = runBuiltCli(['scaffold-page', 'legacy/page.jsx'], dir);
    expect(jsxRes.status, jsxRes.stderr).toBe(0);
    expect(fs.existsSync(path.join(dir, 'src', 'legacy', 'page.jsx'))).toBe(true);

    const reserved = runBuiltCli(['scaffold-page', '_api/secret'], dir);
    expect(reserved.status).toBe(1);
    expect(reserved.stderr).toContain('reserved folder _api');
    expect(fs.existsSync(path.join(dir, 'src', '_api', 'secret'))).toBe(false);

    const invisibleOnly = runBuiltCli(['scaffold-page', '_marketing'], dir);
    expect(invisibleOnly.status).toBe(1);
    expect(invisibleOnly.stderr).toContain('no URL segment left');

    for (const badPath of ['../escape', 'foo/../bar', './foo', 'foo/./bar']) {
      const res = runBuiltCli(['scaffold-page', badPath], dir);
      expect(res.status, badPath).toBe(1);
      expect(res.stderr, badPath).toContain('not allowed');
    }
  });

  it('honours consumer template overrides in .luckystack/templates/', () => {
    const dir = makeTempProject();
    const templatesDir = path.join(dir, '.luckystack', 'templates');
    fs.mkdirSync(templatesDir, { recursive: true });
    fs.writeFileSync(
      path.join(templatesDir, 'page_dashboard.template.tsx'),
      [
        '/* eslint-disable unicorn/no-abusive-eslint-disable */',
        '/* eslint-disable */',
        '',
        "//@ts-ignore placeholder",
        "import type { SessionLayout } from '{{REL_PATH}}config';",
        "export const template = 'home';",
        'export default function CustomDashboard() { return null; }',
        '',
      ].join('\n'),
    );

    const res = runBuiltCli(['scaffold-page', 'admin/users'], dir);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('route: /admin/users');
    expect(res.stdout).toContain('page_dashboard');

    const content = fs.readFileSync(path.join(dir, 'src', 'admin', 'users', 'page.tsx'), 'utf8');
    expect(content).toContain("export const template = 'home';");
    expect(content).toContain("import type { SessionLayout } from '../../../config';");
    expect(content).not.toContain('eslint-disable');
    expect(content).not.toContain('@ts-ignore');
  });

  it('loads consumer TypeScript templateRules.ts under plain Node via tsx re-exec', () => {
    const dir = makeTempProject({ linkPackages: true });
    const templatesDir = path.join(dir, '.luckystack', 'templates');
    fs.mkdirSync(templatesDir, { recursive: true });

    fs.writeFileSync(
      path.join(templatesDir, 'page_marketing.template.tsx'),
      [
        '/* eslint-disable */',
        '',
        "export const template = 'marketing';",
        "export const rel = '{{REL_PATH}}';",
        'export default function MarketingPage() { return null; }',
        '',
      ].join('\n'),
    );

    //? Uses TypeScript syntax (`type`, parameter annotation) so plain Node without
    //? tsx cannot load it — proves the plain-Node bin re-execs through tsx.
    fs.writeFileSync(
      path.join(templatesDir, 'templateRules.ts'),
      [
        "import { registerRoutingRules, registerTemplateKind, type TemplateMatchContext } from '@luckystack/devkit';",
        '',
        "registerRoutingRules({ scaffoldIgnoredFolders: ['_api', '_forbidden'] });",
        "registerTemplateKind('page_marketing', {",
        '  priority: 50,',
        "  match: (ctx: TemplateMatchContext): boolean => ctx.fileKind === 'page' && ctx.filePath.replaceAll('\\\\', '/').includes('/campaigns/'),",
        '});',
        '',
      ].join('\n'),
    );

    const okRes = runBuiltCli(['scaffold-page', 'campaigns/spring'], dir);
    expect(okRes.status, okRes.stderr).toBe(0);
    expect(okRes.stdout).toContain('route: /campaigns/spring');
    expect(okRes.stdout).toContain('page_marketing');

    const content = fs.readFileSync(path.join(dir, 'src', 'campaigns', 'spring', 'page.tsx'), 'utf8');
    expect(content).toContain("export const template = 'marketing';");
    expect(content).toContain("export const rel = '../../../';");
    expect(content).not.toContain('eslint-disable');

    //? Custom routing rule registered in templateRules.ts must also apply.
    const blocked = runBuiltCli(['scaffold-page', '_forbidden/page'], dir);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain('reserved folder _forbidden');
  });

  it('scaffolds per-route tests for page API, sync, and root-level routes', () => {
    const dir = makeTempProject();
    fs.mkdirSync(path.join(dir, 'src', '_api'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', 'settings', '_api'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', 'chat', '_sync'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', '_sockets'), { recursive: true });

    fs.writeFileSync(path.join(dir, 'src', '_api', 'logout_v1.ts'), 'export const main = () => ({ status: "success" });\n');
    fs.writeFileSync(path.join(dir, 'src', 'settings', '_api', 'revokeSession_v1.ts'), 'export const main = () => ({ status: "success" });\n');
    fs.writeFileSync(path.join(dir, 'src', 'chat', '_sync', 'typing_server_v1.ts'), 'export const main = () => ({ status: "success" });\n');
    fs.writeFileSync(
      path.join(dir, 'src', '_sockets', 'apiTypes.generated.ts'),
      [
        'type _ProjectApiTypeMap = {',
        "  'system': {",
        "    'logout': {",
        "      'v1': {",
        '        input: {',
        '          allDevices?: boolean;',
        '        };',
        '      };',
        '    };',
        '  };',
        "  'settings': {",
        "    'revokeSession': {",
        "      'v1': {",
        '        input: {',
        '          sessionId: string;',
        '        };',
        '      };',
        '    };',
        '  };',
        '};',
        '',
        'type _ProjectSyncTypeMap = {',
        "  'chat': {",
        "    'typing': {",
        "      'v1': {",
        '        clientInput: {',
        '          roomId: string;',
        '        };',
        '      };',
        '    };',
        '  };',
        '};',
        '',
      ].join('\n'),
    );

    //? Root-level API route (`logout/v1`)
    const rootRes = runBuiltCli(['scaffold-test', 'logout/v1'], dir);
    expect(rootRes.status, rootRes.stderr).toBe(0);
    const rootTestFile = path.join(dir, 'src', '_api', 'logout_v1.tests.ts');
    const rootTestContent = fs.readFileSync(rootTestFile, 'utf8');
    expect(rootTestContent).toContain('Per-route tests for `logout/v1`');
    expect(rootTestContent).toContain('allDevices?: boolean;');
    expect(rootTestContent).toContain('ctx.callApi');

    //? Refuses overwrite on second run
    const dupRes = runBuiltCli(['scaffold-test', 'logout/v1'], dir);
    expect(dupRes.status).toBe(1);
    expect(dupRes.stderr).toContain('already exists');

    //? Page API route
    const pageRes = runBuiltCli(['scaffold-test', 'settings/revokeSession/v1'], dir);
    expect(pageRes.status, pageRes.stderr).toBe(0);
    const pageTestContent = fs.readFileSync(path.join(dir, 'src', 'settings', '_api', 'revokeSession_v1.tests.ts'), 'utf8');
    expect(pageTestContent).toContain('sessionId: string;');

    //? Sync route
    const syncRes = runBuiltCli(['scaffold-test', 'chat/typing/v1'], dir);
    expect(syncRes.status, syncRes.stderr).toBe(0);
    const syncTestContent = fs.readFileSync(path.join(dir, 'src', 'chat', '_sync', 'typing_server_v1.tests.ts'), 'utf8');
    expect(syncTestContent).toContain('roomId: string;');
    expect(syncTestContent).toContain('ctx.callSync');

    //? Rejects `..` and invalid version
    expect(runBuiltCli(['scaffold-test', '../logout/v1'], dir).status).toBe(1);
    expect(runBuiltCli(['scaffold-test', 'logout/badver'], dir).status).toBe(1);
  });

  it('generates type maps and server request maps from a temp project without router config', () => {
    const dir = makeTempProject({ linkPackages: true });
    const write = (rel: string, content: string): void => {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };

    write(
      'tsconfig.server.json',
      JSON.stringify({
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
        include: ['functions/**/*', 'src/**/_api/**/*', 'src/**/_sync/**/*'],
      }),
    );
    write('functions/echo.ts', 'export const shout = (s: string): string => s.toUpperCase();\n');
    write(
      'src/items/_api/save_v1.ts',
      [
        'export interface ApiParams { data: { id: string }; user: null }',
        "export const main = ({ data }: ApiParams) => ({ status: 'success' as const, id: data.id });",
        '',
      ].join('\n'),
    );

    const res = runBuiltCli(['generate-artifacts'], dir);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'src', '_sockets', 'apiTypes.generated.ts'), 'utf8')).toContain("'save'");
    expect(fs.readFileSync(path.join(dir, 'server', 'prod', 'generatedApis.default.ts'), 'utf8')).toContain('"api/items/save/v1"');

    //? Separate commands work on their own too.
    fs.rmSync(path.join(dir, 'src', '_sockets', 'apiTypes.generated.ts'));
    fs.rmSync(path.join(dir, 'server', 'prod', 'generatedApis.default.ts'));
    expect(runBuiltCli(['generate-type-maps'], dir).status).toBe(0);
    expect(fs.existsSync(path.join(dir, 'src', '_sockets', 'apiTypes.generated.ts'))).toBe(true);
    expect(runBuiltCli(['generate-server-requests'], dir).status).toBe(0);
    expect(fs.existsSync(path.join(dir, 'server', 'prod', 'generatedApis.default.ts'))).toBe(true);
  }, 60_000);

  it('generates per-preset server request maps with router config and honours preset arguments', () => {
    const dir = makeTempProject({ linkPackages: true });
    const write = (rel: string, content: string): void => {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };

    write(
      'tsconfig.server.json',
      JSON.stringify({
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
        include: ['functions/**/*', 'src/**/_api/**/*', 'src/**/_sync/**/*'],
      }),
    );
    write('src/_api/health_v1.ts', "export const main = () => ({ status: 'success' as const });\n");
    write('src/billing/_api/list_v1.ts', "export const main = () => ({ status: 'success' as const, items: [] as string[] });\n");
    write(
      'services.config.ts',
      [
        'export interface ServiceDefinition { source: string }',
        'export interface PresetDefinition { services: string[] }',
        'export interface ServicesConfig { services: Record<string, ServiceDefinition>; presets: Record<string, PresetDefinition> }',
        'const servicesConfig: ServicesConfig = {',
        "  services: { system: { source: 'root' }, billing: { source: 'billing' } },",
        "  presets: { core: { services: ['system'] }, finance: { services: ['billing'] } },",
        '};',
        'export default servicesConfig;',
        '',
      ].join('\n'),
    );
    write(
      'server/config/presetLoader.ts',
      [
        "import servicesConfig, { type ServicesConfig } from '../../services.config';",
        'export interface BuildConfig { services: ServicesConfig }',
        'export const loadBuildConfig = (): BuildConfig => ({ services: servicesConfig });',
        'export const validatePresetsAndServices = (_config: BuildConfig): void => {};',
        'export const resolveRequestedPresets = (requested: string[], config: BuildConfig): string[] => {',
        '  const available = Object.keys(config.services.presets);',
        '  if (requested.length === 0) return available;',
        '  for (const name of requested) {',
        '    if (!available.includes(name)) throw new Error(`Unknown preset ${name}`);',
        '  }',
        '  return requested;',
        '};',
        'export const getServicesForPreset = (name: string, config: BuildConfig): string[] => config.services.presets[name]?.services ?? [];',
        '',
      ].join('\n'),
    );

    const allRes = runBuiltCli(['generate-artifacts'], dir);
    expect(allRes.status, `${allRes.stdout}\n${allRes.stderr}`).toBe(0);
    const coreMap = fs.readFileSync(path.join(dir, 'server', 'prod', 'generatedApis.core.ts'), 'utf8');
    const financeMap = fs.readFileSync(path.join(dir, 'server', 'prod', 'generatedApis.finance.ts'), 'utf8');
    expect(coreMap).toContain('"api/system/health/v1"');
    expect(coreMap).not.toContain('"api/billing/list/v1"');
    expect(financeMap).toContain('"api/billing/list/v1"');
    expect(financeMap).not.toContain('"api/system/health/v1"');

    //? Filtering by preset name only emits the requested preset.
    fs.rmSync(path.join(dir, 'server', 'prod', 'generatedApis.core.ts'));
    fs.rmSync(path.join(dir, 'server', 'prod', 'generatedApis.finance.ts'));
    const filteredRes = runBuiltCli(['generate-artifacts', 'finance'], dir);
    expect(filteredRes.status, `${filteredRes.stdout}\n${filteredRes.stderr}`).toBe(0);
    expect(fs.existsSync(path.join(dir, 'server', 'prod', 'generatedApis.finance.ts'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'server', 'prod', 'generatedApis.core.ts'))).toBe(false);

    //? Unknown preset fails non-zero.
    const badRes = runBuiltCli(['generate-artifacts', 'no-such-preset'], dir);
    expect(badRes.status).toBe(1);
    expect(badRes.stderr).toContain('Unknown preset no-such-preset');
  }, 60_000);

  it('runs prisma with env files, handles missing and installed @luckystack/secret-manager, and forwards exit code', () => {
    const dir = makeTempProject({ linkPackages: true });
    const binDir = path.join(dir, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    const stubBin = path.join(binDir, process.platform === 'win32' ? 'prisma.cmd' : 'prisma');
    if (process.platform === 'win32') {
      fs.writeFileSync(
        stubBin,
        '@echo off\r\nnode -e "console.log(JSON.stringify({ argv: process.argv.slice(1), db: process.env.DATABASE_URL })); process.exit(Number(process.env.STUB_EXIT || 0))" %*\r\n',
      );
    } else {
      fs.writeFileSync(
        stubBin,
        `#!${process.execPath}\nconsole.log(JSON.stringify({ argv: process.argv.slice(2), db: process.env.DATABASE_URL }));\nprocess.exit(Number(process.env.STUB_EXIT || 0));\n`,
      );
      fs.chmodSync(stubBin, 0o755);
    }

    //? 1. Without secretManager.url: loads temp .env + .env.local, passes args verbatim, forwards exit code.
    fs.writeFileSync(path.join(dir, '.env'), 'DATABASE_URL=postgres://from-env\n');
    fs.writeFileSync(path.join(dir, '.env.local'), 'DATABASE_URL=postgres://from-env-local\n');
    fs.writeFileSync(
      path.join(dir, 'config.ts'),
      'export default { secretManager: { url: process.env.LUCKYSTACK_SECRET_MANAGER_URL ?? "" } };\n',
    );

    const plainRes = runBuiltCli(['prisma', 'migrate', 'dev', '--name', 'add users & roles'], dir, {
      DATABASE_URL: undefined,
      LUCKYSTACK_SECRET_MANAGER_URL: '',
    });
    expect(plainRes.status, `${plainRes.stdout}\n${plainRes.stderr}`).toBe(0);
    const plainLine = plainRes.stdout.trim().split('\n').at(-1) ?? '';
    expect(JSON.parse(plainLine)).toEqual({
      argv: ['migrate', 'dev', '--name', 'add users & roles'],
      db: 'postgres://from-env-local',
    });

    const failRes = runBuiltCli(['prisma', 'db', 'push'], dir, {
      DATABASE_URL: undefined,
      LUCKYSTACK_SECRET_MANAGER_URL: '',
      STUB_EXIT: '42',
    });
    expect(failRes.status).toBe(42);

    //? 2. With secretManager.url set but @luckystack/secret-manager NOT installed: clear error, exit 1.
    const missingSmRes = runBuiltCli(['prisma', 'generate'], dir, {
      DATABASE_URL: undefined,
      LUCKYSTACK_SECRET_MANAGER_URL: 'https://secrets.example.test',
    });
    expect(missingSmRes.status).toBe(1);
    expect(missingSmRes.stderr).toContain('@luckystack/secret-manager');
    expect(missingSmRes.stderr).toContain('not installed');

    //? 3. With secretManager.url set AND @luckystack/secret-manager installed: resolves pointers before prisma runs.
    const smDir = path.join(dir, 'node_modules', '@luckystack', 'secret-manager');
    fs.mkdirSync(smDir, { recursive: true });
    fs.writeFileSync(
      path.join(smDir, 'package.json'),
      JSON.stringify({
        name: '@luckystack/secret-manager',
        type: 'module',
        exports: { '.': { import: './index.js' } },
      }),
    );
    fs.writeFileSync(
      path.join(smDir, 'index.js'),
      'export const initSecretManager = async (opts) => { process.env.DATABASE_URL = `resolved-via:${opts.url}:${opts.source}`; };\n',
    );

    const withSmRes = runBuiltCli(['prisma', 'db', 'push'], dir, {
      DATABASE_URL: undefined,
      LUCKYSTACK_SECRET_MANAGER_URL: 'https://secrets.example.test',
    });
    expect(withSmRes.status, `${withSmRes.stdout}\n${withSmRes.stderr}`).toBe(0);
    const withSmLine = withSmRes.stdout.trim().split('\n').at(-1) ?? '';
    expect(JSON.parse(withSmLine)).toEqual({
      argv: ['db', 'push'],
      db: 'resolved-via:https://secrets.example.test:remote',
    });
  }, 30_000);

  it('runs run-parallel and with-threads from an outside temp project without loading core', () => {
    const dir = makeTempProject();
    //? Invalid REDIS_PORT would make `@luckystack/core`'s eager `bootstrapEnv()`
    //? throw — proves neither command touches core or tsx.
    const okRes = runBuiltCli(['run-parallel', 'node -e "console.log(\'ok-a\')"', 'node -e "console.log(\'ok-b\')"'], dir, {
      REDIS_PORT: 'invalid-port',
    });
    expect(okRes.status, okRes.stderr).toBe(0);
    expect(okRes.stdout).toContain('ok-a');
    expect(okRes.stdout).toContain('ok-b');
    expect(okRes.stdout).toContain('2/2 succeeded');

    const failRes = runBuiltCli(['run-parallel', 'node -e "0"', 'node -e "process.exit(3)"'], dir, {
      REDIS_PORT: 'invalid-port',
    });
    expect(failRes.status).toBe(1);
    expect(failRes.stdout).toContain('1 failed');

    const wtRes = runBuiltCli(['with-threads', '--max-threads', '2', 'node', '-e', 'console.log(process.argv[1])', '{threads}'], dir, {
      REDIS_PORT: 'invalid-port',
      LUCKYSTACK_MAX_THREADS: '6',
    });
    expect(wtRes.status, wtRes.stderr).toBe(0);
    expect(wtRes.stdout.trim()).toBe('2');
  });
});

describe('prisma Windows .cmd shim argument safety', () => {
  it('quotes spaces, quotes, and % without shell interpolation, and rejects newlines', () => {
    expect(quoteWindowsCmdArg('db')).toBe('"db"');
    expect(quoteWindowsCmdArg('my schema & calc.prisma')).toBe('"my schema & calc.prisma"');
    expect(quoteWindowsCmdArg('a"b')).toBe('"a\\"b"');
    expect(quoteWindowsCmdArg('%PATH%')).toBe('""^%"PATH"^%""');
    expect(() => quoteWindowsCmdArg('bad\narg')).toThrow(/newline/);
    expect(() => quoteWindowsCmdArg('bad\rarg')).toThrow(/newline/);
  });

  it('spawns prisma JS bin directly under Node when sibling prisma/package.json exists on win32', () => {
    const spec = buildPrismaSpawnSpec({
      resolvedBinary: '/app/node_modules/.bin/prisma.cmd',
      prismaArgs: ['migrate', 'dev', '--name', 'add users & roles'],
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      fileExists: (candidate) =>
        candidate.endsWith(path.join('prisma', 'package.json'))
        || candidate.endsWith(path.join('prisma', 'build', 'index.js')),
      readFile: () => JSON.stringify({ bin: { prisma: 'build/index.js' } }),
    });
    expect(spec.command).toBe('C:\\Program Files\\nodejs\\node.exe');
    expect(spec.args[0]).toContain(path.join('prisma', 'build', 'index.js'));
    expect(spec.args.slice(1)).toEqual(['migrate', 'dev', '--name', 'add users & roles']);
    expect(spec.options.shell).toBe(false);
  });

  it('falls back to comspec with verbatim outer+inner quoting for standalone .cmd shims on win32', () => {
    const spec = buildPrismaSpawnSpec({
      resolvedBinary: 'C:\\My Tools\\prisma.cmd',
      prismaArgs: ['db', 'push', '--schema', 'my schema & test.prisma'],
      platform: 'win32',
      comspec: 'C:\\Windows\\System32\\cmd.exe',
      fileExists: () => false,
    });
    expect(spec.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(spec.options.shell).toBe(false);
    expect(spec.options.windowsVerbatimArguments).toBe(true);
    expect(spec.args).toEqual([
      '/d',
      '/s',
      '/c',
      '""C:\\My Tools\\prisma.cmd" "db" "push" "--schema" "my schema & test.prisma""',
    ]);
  });
});
