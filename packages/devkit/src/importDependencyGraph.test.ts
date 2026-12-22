import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

//? The dependency cascade decides which routes reload after a helper edit. It
//? must recognise routes the way the rest of devkit does: by the configured
//? srcDir and route markers, not by a literal `/src/`, `/_api/` or `/_sync/`.

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-dep-graph-'));
const SRC = path.join(ROOT, 'app');
fs.mkdirSync(path.join(ROOT, 'node_modules/react'), { recursive: true });

vi.mock('@luckystack/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@luckystack/core')>();
  return {
    ...actual,
    ROOT_DIR: ROOT,
    getSrcDir: () => SRC,
    getSharedDir: () => path.join(ROOT, 'shared'),
    getServerFunctionDirs: () => [path.join(ROOT, 'functions')],
    getGeneratedSocketTypesPath: () => path.join(SRC, '_sockets/apiTypes.generated.ts'),
    getGeneratedApiSchemasPath: () => path.join(SRC, '_sockets/apiInputSchemas.generated.ts'),
  };
});

vi.mock('./typeMap/tsApi', () => ({ getServerProgramFiles: vi.fn(() => new Set()) }));

const { extractImportSpecifiers, findAffectedTargets, hasSourceChangedSince, invalidateGraphForFile } = await import('./importDependencyGraph');
const { registerRoutingRules } = await import('./routingRules');
const { getServerProgramFiles } = await import('./typeMap/tsApi');

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

afterEach(() => {
  registerRoutingRules({}); //? restore defaults
});

const writeFile = (relative: string, content: string): string => {
  const file = path.join(SRC, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  invalidateGraphForFile(file);
  return path.resolve(file).replaceAll('\\', '/');
};

const writeOutsideSrc = (relative: string, content: string): string => writeFile(path.join('..', relative), content);

const routesOf = (...changed: string[]): string[] => [...findAffectedTargets(changed).routes].toSorted();
const affectsTypeMap = (...changed: string[]): boolean => findAffectedTargets(changed).typeMapAffected;

describe('affected routes', () => {
  it('honours a custom srcDir and API marker, and walks through private helpers', () => {
    registerRoutingRules({ apiMarker: '_routes' });
    const helper = writeFile('chat/helpers.ts', 'export const x = 1;\n');
    const direct = writeFile('chat/_routes/get_v1.ts', "import { x } from '../helpers';\nexport const main = () => x;\n");
    writeFile('chat/_routes/_lib/wrap.ts', "import { x } from 'app/chat/helpers';\nexport const wrap = () => x;\n");
    const viaLib = writeFile('chat/_routes/list_v1.ts', "import { wrap } from './_lib/wrap';\nexport const main = wrap;\n");

    expect(routesOf(helper)).toEqual([direct, viaLib].toSorted());
  });

  it('still finds sync routes with the default markers', () => {
    const helper = writeFile('feed/format.ts', 'export const f = (s: string) => s;\n');
    const sync = writeFile('feed/_sync/push_server_v1.ts', "import { f } from '@/feed/format';\nexport const main = f;\n");

    expect(routesOf(helper)).toEqual([sync]);
  });

  it('answers for a whole burst at once', () => {
    const first = writeFile('burst/first.ts', 'export const a = 1;\n');
    const second = writeFile('burst/second.ts', 'export const b = 2;\n');
    const one = writeFile('burst/_api/one_v1.ts', "import { a } from '../first';\nexport const main = () => a;\n");
    const two = writeFile('burst/_api/two_v1.ts', "import { b } from '../second';\nexport const main = () => b;\n");

    expect(routesOf(first, second)).toEqual([one, two]);
  });

  it('does not link files to routes through the generated type map', () => {
    const unrelated = writeFile('map/unrelated.ts', 'export interface Row { id: string }\n');
    writeFile('_sockets/apiTypes.generated.ts', "import type { Row } from '../map/unrelated';\nexport type Functions = Row;\n");
    writeFile('map/_api/get_v1.ts', "import type { Functions } from '../../_sockets/apiTypes.generated';\nexport const main = (f: Functions) => f;\n");

    expect(routesOf(unrelated)).toEqual([]);
    expect(affectsTypeMap(unrelated)).toBe(false);
  });

  it('follows imports through files outside the watched dirs', () => {
    const model = writeFile('bridge/model.ts', 'export interface Model { id: string }\n');
    writeOutsideSrc('server/bridge.ts', "export type { Model } from '../app/bridge/model';\n");
    const route = writeFile('bridge/_api/use_v1.ts', "import type { Model } from 'server/bridge.js';\nexport const main = (m: Model) => m;\n");

    expect(routesOf(model)).toEqual([route]);
  });
});

describe('whether the type map is affected', () => {
  it('not by a file only UI imports', () => {
    const text = writeFile('ui/text.ts', "export const text = 'a';\n");
    writeFile('ui/Panel.tsx', "import { useState } from 'react';\nimport { text } from './text';\nexport const Panel = () => useState(text);\n");
    writeFile('ui/text.test.ts', "import { text } from './text';\nconsole.log(text);\n");

    expect(affectsTypeMap(text)).toBe(false);
  });

  it('by a dependency of a server function', () => {
    const label = writeFile('fn/label.ts', "export const label = 'a';\n");
    writeOutsideSrc('functions/greet.ts', "import { label } from '../app/fn/label';\nexport const greet = () => label;\n");

    expect(affectsTypeMap(label)).toBe(true);
  });

  it.each([
    ['a declaration file', 'types/env.d.ts', 'declare const VERSION: string;\n'],
    ['a declare global block', 'types/global.ts', 'export {};\ndeclare global { var flag: boolean }\n'],
    ['a module augmentation', 'types/augment.ts', "import 'react';\ndeclare module 'react' { interface Extra { x: 1 } }\n"],
    ['a script without imports or exports', 'types/script.ts', 'interface Everywhere { id: string }\n'],
    ['config.ts', 'config.ts', 'export default {};\n'],
  ])('by %s, which nothing imports', (_label, relative, content) => {
    expect(affectsTypeMap(writeFile(relative, content))).toBe(true);
  });

  it('by any file the server Program read, whatever path its types take to a route', () => {
    const model = writeFile('ambient/model.ts', 'export interface Model { id: string }\n');
    writeOutsideSrc('server/global.d.ts', "import type { Model } from '../app/ambient/model';\ndeclare global { interface Session extends Model {} }\n");
    //? Its `declare global` was just removed: only the Program knows it had one.
    const entry = writeFile('ambient/app_server.tsx', 'export {};\n');
    expect(affectsTypeMap(model)).toBe(false);
    expect(affectsTypeMap(entry)).toBe(false);

    vi.mocked(getServerProgramFiles).mockReturnValue(new Set([model, entry]));
    expect(affectsTypeMap(model)).toBe(true);
    expect(affectsTypeMap(entry)).toBe(true);
    vi.mocked(getServerProgramFiles).mockReturnValue(new Set());
  });

  it('by a new file that a file of the Program was already importing', () => {
    const declaration = writeFile('ambient/late.d.ts', "import type { Late } from './late-model';\ndeclare global { type Later = Late }\n");
    vi.mocked(getServerProgramFiles).mockReturnValue(new Set([declaration]));
    expect(affectsTypeMap(writeFile('ambient/late-model.ts', 'export interface Late { id: string }\n'))).toBe(true);
    vi.mocked(getServerProgramFiles).mockReturnValue(new Set());
  });

  it('by every file until a server Program was built', () => {
    const panel = writeFile('ui/Early.tsx', 'export const Early = () => null;\n');
    vi.mocked(getServerProgramFiles).mockReturnValue(null);
    expect(affectsTypeMap(panel)).toBe(true);
    vi.mocked(getServerProgramFiles).mockReturnValue(new Set());
    expect(affectsTypeMap(panel)).toBe(false);
  });

  it('by a real import that looks like it is in a comment', () => {
    const model = writeFile('prose/model.ts', 'export interface X { id: string }\n');
    writeFile('prose/_api/get_v1.ts', "const x = ' // '; type X = import('../model').X;\nexport const main = (): X => ({ id: x });\n");
    expect(affectsTypeMap(model)).toBe(true);
  });

  it('by a deleted file, whose old content is unknown', () => {
    const file = writeFile('ui/deleted.ts', 'export const x = 1;\n');
    fs.rmSync(file);
    invalidateGraphForFile(file);

    expect(affectsTypeMap(file)).toBe(true);
  });

  it('not by every file because of text in a route or test that only looks like an import', () => {
    const panel = writeFile('text/Panel.tsx', 'export const Panel = () => null;\n');
    writeFile('text/_api/get_v1.ts', "export const main = () => ['cut from', ')', `url from 'https://x.y/b.css'`, `import ')'`];\n");
    writeFile('text/_api/get.test.ts', "import { x } from '~nowhere/x';\nconsole.log(x);\n");
    expect(affectsTypeMap(panel)).toBe(false);
  });

  it('by every file while a route has an import nobody can resolve', () => {
    const panel = writeFile('alias/Panel.tsx', 'export const Panel = () => null;\n');
    const route = writeFile('alias/_api/get_v1.ts', "import { x } from '~lib/x';\nexport const main = () => x;\n");
    expect(affectsTypeMap(panel)).toBe(true);

    fs.rmSync(route);
    invalidateGraphForFile(route);
    expect(affectsTypeMap(panel)).toBe(false);
  });
});

describe('hasSourceChangedSince', () => {
  it('sees a new script, and a changed or deleted file the Program read outside the watched dirs', () => {
    const outside = writeOutsideSrc('server/limits.ts', 'export const limit = 1;\n');
    const future = Date.now() + 60_000;
    expect(hasSourceChangedSince(future, [outside])).toBe(false);

    fs.utimesSync(outside, new Date(future), new Date(future));
    expect(hasSourceChangedSince(future, [outside])).toBe(true);
    fs.rmSync(outside);
    expect(hasSourceChangedSince(future, [outside])).toBe(true);

    expect(hasSourceChangedSince(future, [])).toBe(false);
    const added = writeFile('late/new.ts', 'export {};\n');
    fs.utimesSync(added, new Date(future), new Date(future));
    expect(hasSourceChangedSince(future, [])).toBe(true);
    fs.rmSync(added);
  });
});

describe('extractImportSpecifiers', () => {
  it.each([
    ["import value from './a';"],
    ["import { x } from './a';"],
    ["import {\n  x, // from './b'\n  type Y,\n} from './a';"],
    ["import * as ns from './a';"],
    ["import\n  * as ns from './a';"],
    ["import type { X } from './a';"],
    ["import'./a';"],
    ["import{x}from'./a';"],
    ["export { x } from './a';"],
    ["export * from './a';"],
    ["export\n* from './a';"],
    ["export * as ns from './a';"],
    ["export type { X } from './a';"],
    ["import x = require('./a');"],
    ["const x = await import('./a');"],
    ["const x = await import(\n  /* @vite-ignore */\n  './a'\n);"],
    ['const x = await import(`./a`);'],
    ["type X = typeof import('./a').x;"],
    ["type X = import /* model */ ('./a').X;"],
    ["const x = require // note\n  ('./a');"],
    ["import data from './a' with { type: 'json' };"],
    ["/* note */ export const u = 'https://x.y'; import x from './a';"],
  ])('finds the module in %j', (source) => {
    expect(extractImportSpecifiers(source).specifiers).toContain('./a');
  });

  it('sets prose in comments apart and skips computed imports', () => {
    const source = [
      "// the id comes from 'session'",
      "/** reads it from 'cache'",
      " * or from 'disk' */",
      'const x = 1; // not from "here"',
      '// taken from `there`',
      'const y = await import(`./locales/${name}.ts`);',
    ].join('\n');
    expect(extractImportSpecifiers(source)).toEqual({ specifiers: [], possibleProse: ['session', 'cache', 'disk', 'here'] });
  });

  it('reads a large export-heavy file without rescanning it per export', () => {
    //? The previous pattern needed seconds here, this one a few ms. The limit
    //? leaves room for a busy machine.
    const source = Array.from({ length: 20_000 }, (_, i) => `export const value${i} = ${i};`).join('\n');
    const startedAt = performance.now();
    extractImportSpecifiers(source);
    extractImportSpecifiers("import'./a';".repeat(20_000)); //? one line, as in a minified file
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });
});
