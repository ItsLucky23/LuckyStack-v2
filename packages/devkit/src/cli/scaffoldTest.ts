//? `luckystack-devkit scaffold-test <page>/<name>/<version>` — creates a
//? per-route business-logic test stub alongside an existing API or sync route.
//? Refuses to overwrite (`flag: 'wx'`). Pure Node (no `@luckystack/core`
//? import, so no env/Redis side effects).

import fs from 'node:fs';
import path from 'node:path';

const USAGE = `Usage: luckystack-devkit scaffold-test <page>/<name>/<version>
Examples:
  npm run scaffold:test settings/revokeSession/v1
  npm run scaffold:test admin/users/list/v1
  npm run scaffold:test logout/v1`;

const isErrnoException = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && 'code' in error;

export interface ParsedRouteSpec {
  /** Empty string for root-level routes under `src/_api/` or `src/_sync/`. */
  page: string;
  name: string;
  version: string;
  versionNumber: string;
  routeLabel: string;
}

export type ParseRouteSpecResult =
  | { ok: true; spec: ParsedRouteSpec }
  | { ok: false; reason: string };

export const parseScaffoldTestArg = (rawArg: string): ParseRouteSpecResult => {
  const normalized = rawArg.trim().replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+$/, '');
  const parts = normalized.split('/').filter((segment) => segment.length > 0);
  if (parts.length < 2) {
    return {
      ok: false,
      reason: `Invalid route path "${rawArg}". Expected format: <page>/<name>/<version> (e.g. settings/revokeSession/v1). Nested pages are supported: admin/users/list/v1. Root-level routes (no page folder) use <name>/<version>, e.g. logout/v1.`,
    };
  }

  for (const part of parts) {
    if (part === '.' || part === '..') {
      return { ok: false, reason: `Invalid route path "${rawArg}": "${part}" segments are not allowed.` };
    }
  }

  const version = parts.at(-1) ?? '';
  const name = parts.at(-2) ?? '';
  //? Empty `page` is intentional for root-level routes that live at
  //? `src/_api/<name>_v<n>.ts` instead of `src/<page>/_api/...`.
  const page = parts.slice(0, -2).join('/');
  const versionMatch = /^v(\d+)$/.exec(version);
  if (!versionMatch?.[1]) {
    return { ok: false, reason: `Version "${version}" should look like "v1", "v2", …` };
  }

  const routeLabel = page ? `${page}/${name}/${version}` : `${name}/${version}`;
  return {
    ok: true,
    spec: {
      page,
      name,
      version,
      versionNumber: versionMatch[1],
      routeLabel,
    },
  };
};

//? Extract the route's input block from `src/_sockets/apiTypes.generated.ts` so
//? the generated stub shows the expected payload shape inline.
const extractInputShape = (
  generatedTypesFile: string,
  kind: 'api' | 'sync',
  page: string,
  name: string,
  version: string,
): string | null => {
  let source: string;
  try {
    source = fs.readFileSync(generatedTypesFile, 'utf8');
  } catch {
    return null;
  }

  const mapAlias = kind === 'api' ? '_ProjectApiTypeMap' : '_ProjectSyncTypeMap';
  const inputField = kind === 'api' ? 'input' : 'clientInput';
  //? Root-level routes (`src/_api/logout_v1.ts`) are emitted under `'system'`
  //? in the generated type map.
  const lookupPage = page || 'system';

  const aliasMatch = new RegExp(String.raw`type\s+${mapAlias}\s*=\s*\{`).exec(source);
  if (!aliasMatch) return null;

  let depth = 1;
  let index = aliasMatch.index + aliasMatch[0].length;
  const bodyStart = index;
  while (index < source.length && depth > 0) {
    const ch = source[index];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    if (depth === 0) break;
    index += 1;
  }
  const body = source.slice(bodyStart, index);

  const lines = body.split(/\r?\n/);
  let curPage: string | null = null;
  let curName: string | null = null;
  let curVersion: string | null = null;
  let inLeaf = false;
  let leafDepth = 0;
  let leafLines: string[] = [];

  const keyPattern = (indent: number): RegExp =>
    new RegExp(String.raw`^ {${String(indent)}}(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*)):\s*\{$`);
  const pageRe = keyPattern(2);
  const nameRe = keyPattern(4);
  const versionRe = keyPattern(6);

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (inLeaf) {
      leafLines.push(line);
      for (const ch of line) {
        if (ch === '{') leafDepth += 1;
        else if (ch === '}') leafDepth -= 1;
      }
      if (leafDepth === 0) {
        if (curPage === lookupPage && curName === name && curVersion === version) {
          const leafBody = leafLines.join('\n');
          const inputMatch = new RegExp(String.raw`^(\s*)${inputField}:\s*\{`, 'm').exec(leafBody);
          if (!inputMatch) return null;
          let d = 1;
          let j = inputMatch.index + inputMatch[0].length;
          const start = j;
          while (j < leafBody.length && d > 0) {
            const ch = leafBody[j];
            if (ch === '{') d += 1;
            else if (ch === '}') d -= 1;
            if (d === 0) break;
            j += 1;
          }
          return `{${leafBody.slice(start, j)}}`;
        }
        leafLines = [];
        inLeaf = false;
        curVersion = null;
      }
      continue;
    }

    const pageMatch = pageRe.exec(line);
    if (pageMatch) {
      curPage = pageMatch[1] ?? pageMatch[2] ?? pageMatch[3] ?? null;
      continue;
    }
    const nameMatch = nameRe.exec(line);
    if (nameMatch) {
      curName = nameMatch[1] ?? nameMatch[2] ?? nameMatch[3] ?? null;
      continue;
    }
    const versionMatch = versionRe.exec(line);
    if (versionMatch) {
      curVersion = versionMatch[1] ?? versionMatch[2] ?? versionMatch[3] ?? null;
      inLeaf = true;
      leafDepth = 1;
      leafLines = [];
    }
  }

  return null;
};

export const runScaffoldTest = (
  args: readonly string[],
  options: { cwd?: string } = {},
): number => {
  const arg = args[0];
  if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    return 0;
  }

  if (!arg) {
    console.error(`[scaffold:test] ${USAGE}`);
    return 2;
  }

  const parsed = parseScaffoldTestArg(arg);
  if (!parsed.ok) {
    console.error(`[scaffold:test] ${parsed.reason}`);
    return 1;
  }

  const { page, name, version, versionNumber, routeLabel } = parsed.spec;
  const projectRoot = path.resolve(options.cwd ?? process.cwd());
  const srcDir = path.join(projectRoot, 'src');
  const generatedTypesFile = path.join(srcDir, '_sockets', 'apiTypes.generated.ts');

  const apiSourcePath = path.join(srcDir, page, '_api', `${name}_v${versionNumber}.ts`);
  const syncSourcePath = path.join(srcDir, page, '_sync', `${name}_server_v${versionNumber}.ts`);

  let kind: 'api' | 'sync';
  let testPath: string;
  if (fs.existsSync(apiSourcePath)) {
    kind = 'api';
    testPath = path.join(srcDir, page, '_api', `${name}_v${versionNumber}.tests.ts`);
  } else if (fs.existsSync(syncSourcePath)) {
    kind = 'sync';
    testPath = path.join(srcDir, page, '_sync', `${name}_server_v${versionNumber}.tests.ts`);
  } else {
    console.error(
      `[scaffold:test] No route found at \`${routeLabel}\`. Tried:\n`
      + `  - ${path.relative(projectRoot, apiSourcePath).replaceAll('\\', '/')}\n`
      + `  - ${path.relative(projectRoot, syncSourcePath).replaceAll('\\', '/')}`,
    );
    return 1;
  }

  const inputShape = extractInputShape(generatedTypesFile, kind, page, name, version);
  const inputShapeComment = inputShape
    ? inputShape.split('\n').map((line) => `//?   ${line}`).join('\n')
    : '//?   (shape not detected — open the route source for reference)';

  const callFnName = kind === 'api' ? 'callApi' : 'callSync';
  const stub = `import type { CustomTestCase, TestContext } from '@luckystack/test-runner';

//? Per-route tests for \`${routeLabel}\`.
//? The auto-sweep already covers: contract validation, auth enforcement,
//? rate-limit clamp, fuzz crash-resistance. Add cases below for the
//? business-logic assertions the sweep can't reach.
//?
//? Suggested scenarios — replace placeholders with real assertions:
//? [ ] Happy path with valid input → expected output shape + side effects
//? [ ] Authenticated user A cannot affect user B's data
//? [ ] Post-conditions: did the expected hook fire? row inserted? cache invalidated?
//? [ ] Edge case: missing optional field, boundary values, unusual but valid input
//? [ ] Idempotency: calling twice with the same input is safe (if applicable)
//?
//? Input shape (from \`src/_sockets/apiTypes.generated.ts\`):
${inputShapeComment}

export const customTests: CustomTestCase[] = [
  {
    name: 'happy path returns success',
    run: async (ctx: TestContext) => {
      await ctx.session.login();
      // const result = await ctx.${callFnName}({ /* TODO: fill in valid input */ });
      // ctx.expect.eq(result.status, 'success');
      throw new Error('TODO: implement this test case');
    },
  },
];
`;

  const relTestPath = path.relative(projectRoot, testPath).replaceAll('\\', '/');
  try {
    fs.writeFileSync(testPath, stub, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'EEXIST') {
      console.error(
        `[scaffold:test] Test file already exists at \`${relTestPath}\`. Delete it first if you want to regenerate.`,
      );
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[scaffold:test] Could not write \`${relTestPath}\`: ${message}`);
    return 1;
  }

  console.log(`[scaffold:test] created ${relTestPath}`);
  console.log(`[scaffold:test] next: open the file and replace the placeholder with real assertions, then run \`npm run test\` with TEST_FILTER=${routeLabel}`);
  return 0;
};
