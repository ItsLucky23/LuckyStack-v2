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

const runBuiltCli = (args: string[], cwd: string) => {
  const env: NodeJS.ProcessEnv = { ...process.env };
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
});
