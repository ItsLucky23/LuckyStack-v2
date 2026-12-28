import { spawn, spawnSync } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_GRAPH_SOURCE_ROOTS } from './artifacts.js';
// @ts-expect-error -- plain Node ESM generator shipped without .d.ts
import { parseFunctionsInterface, parseRouteMap } from '../ai/generateAiCapabilities.mjs';
// @ts-expect-error -- plain Node ESM generator shipped without .d.ts
import { formatRouteSegment, routeFromPageFile } from '../ai/generateProjectIndex.mjs';

const PKG_DIR = path.resolve(import.meta.dirname, '..');
const CLI_BIN = path.join(PKG_DIR, 'ai', 'cli.mjs');
const MCP_BIN = path.join(PKG_DIR, 'dist', 'index.js');

const tempDirs: string[] = [];

const makeTempProject = async (): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'luckystack-ai-test-'));
  tempDirs.push(dir);
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'temp-app', private: true }, null, 2));
  return dir;
};

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('shared graph roots', () => {
  it('loads DEFAULT_GRAPH_SOURCE_ROOTS from ai/graphRoots.json', () => {
    const raw = JSON.parse(readFileSync(path.join(PKG_DIR, 'ai', 'graphRoots.json'), 'utf8')) as {
      dirs: string[];
      files: string[];
    };
    expect(DEFAULT_GRAPH_SOURCE_ROOTS).toEqual(raw);
  });
});

describe('generateProjectIndex dynamic route formatting', () => {
  it('formats [id] as :id and [[id]] as :id?', () => {
    expect(formatRouteSegment('users')).toBe('users');
    expect(formatRouteSegment('[id]')).toBe(':id');
    expect(formatRouteSegment('[[slug]]')).toBe(':slug?');
  });

  it('derives routes with invisible-parent folders and nested dynamic segments', () => {
    expect(routeFromPageFile('page.tsx')).toBe('/');
    expect(routeFromPageFile('users/[id]/page.tsx')).toBe('/users/:id');
    expect(routeFromPageFile('docs/[[slug]]/page.tsx')).toBe('/docs/:slug?');
    expect(routeFromPageFile('_admin/orgs/[orgId]/members/[[memberId]]/page.tsx')).toBe('/orgs/:orgId/members/:memberId?');
  });
});

describe('generateAiCapabilities balanced-brace parsers', () => {
  it('parses nested namespaces, multi-line object signatures, generics, unions, and quoted keys', () => {
    const fixture = `
export interface Functions {
  db: {
    prisma: typeof import('@luckystack/core')['prisma'];
  };
  billing: {
    invoices: {
      create: (input: {
        amount: number;
        meta: { currency: 'EUR' | 'USD' };
      }) => Promise<{
        id: string;
        status: 'paid' | 'open';
      }>;
      format: <T extends { id: string }>(item: T) => {
        label: string;
        item: T;
      };
    };
  };
  'my-utils': {
    result: { ok: true } | { ok: false; reason: string };
    empty: {};
  };
  afterMultiLine: (x: string) => void;
};
`;
    const entries = parseFunctionsInterface(fixture) as { path: string[]; signature: string }[];
    expect(entries).toEqual([
      {
        path: ['db', 'prisma'],
        signature: "typeof import('@luckystack/core')['prisma']",
      },
      {
        path: ['billing', 'invoices', 'create'],
        signature: "(input: { amount: number; meta: { currency: 'EUR' | 'USD' }; }) => Promise<{ id: string; status: 'paid' | 'open'; }>",
      },
      {
        path: ['billing', 'invoices', 'format'],
        signature: '<T extends { id: string }>(item: T) => { label: string; item: T; }',
      },
      {
        path: ['my-utils', 'result'],
        signature: '{ ok: true } | { ok: false; reason: string }',
      },
      {
        path: ['my-utils', 'empty'],
        signature: '{}',
      },
      {
        path: ['afterMultiLine'],
        signature: '(x: string) => void',
      },
    ]);
  });

  it('parses single-line Functions interfaces', () => {
    const fixture = `export interface Functions { session: { getSession: (token: string) => Promise<{ location?: { pathName?: string } } | null> } }`;
    const entries = parseFunctionsInterface(fixture) as { path: string[]; signature: string }[];
    expect(entries).toEqual([
      {
        path: ['session', 'getSession'],
        signature: '(token: string) => Promise<{ location?: { pathName?: string } } | null>',
      },
    ]);
  });

  it('parses _ProjectApiTypeMap and _ProjectSyncTypeMap with single, double, and bare keys', () => {
    const fixture = `
type _ProjectApiTypeMap = {
  'billing': {
    'listInvoices': {
      'v1': {
        input: { method: string };
        output: { status: 'success'; method: 'nested-should-not-win' };
        stream: never;
        method: 'GET';
        rateLimit: 60;
      };
    };
  };
  "reset-password": {
    sendReset: {
      v1: {
        input: { email: string };
        output: { status: 'success' };
        stream: { step: number };
        method: "POST";
        rateLimit: 5;
      };
    };
  };
};

type _ProjectSyncTypeMap = {
  'chat': {
    'send': {
      'v1': {
        clientInput: { text: string };
        serverOutput: { status: 'success' };
        clientOutput: {};
        serverStream: { chunk: string };
        clientStream: never;
      };
    };
  };
};
`;
    const apiRows = parseRouteMap(fixture, '_ProjectApiTypeMap') as {
      page: string;
      name: string;
      version: string;
      fields: Map<string, string>;
    }[];
    expect(apiRows).toHaveLength(2);
    expect(apiRows[0]?.page).toBe('billing');
    expect(apiRows[0]?.name).toBe('listInvoices');
    expect(apiRows[0]?.version).toBe('v1');
    expect(apiRows[0]?.fields.get('method')).toBe("'GET'");
    expect(apiRows[0]?.fields.get('rateLimit')).toBe('60');
    expect(apiRows[0]?.fields.get('stream')).toBe('never');

    expect(apiRows[1]?.page).toBe('reset-password');
    expect(apiRows[1]?.fields.get('method')).toBe('"POST"');
    expect(apiRows[1]?.fields.get('stream')).toBe('{ step: number }');

    const syncRows = parseRouteMap(fixture, '_ProjectSyncTypeMap') as {
      page: string;
      name: string;
      version: string;
      fields: Map<string, string>;
    }[];
    expect(syncRows).toHaveLength(1);
    expect(syncRows[0]?.page).toBe('chat');
    expect(syncRows[0]?.fields.get('serverStream')).toBe('{ chunk: string }');
    expect(syncRows[0]?.fields.get('clientStream')).toBe('never');
  });
});

describe('luckystack-ai CLI in an external temp project', () => {
  it('exits 2 with usage on unknown or missing command', async () => {
    const dir = await makeTempProject();
    const unknown = spawnSync(process.execPath, [CLI_BIN, 'bogus'], { cwd: dir, encoding: 'utf8' });
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('unknown command: bogus');
    expect(unknown.stderr).toContain('Usage: luckystack-ai <command>');

    const missing = spawnSync(process.execPath, [CLI_BIN], { cwd: dir, encoding: 'utf8' });
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('Usage: luckystack-ai <command>');
  });

  it('generates all artifacts against process.cwd() and respects refresh --if-missing', async () => {
    const dir = await makeTempProject();
    await fs.mkdir(path.join(dir, 'src', 'users', '[id]'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src', 'docs', '[[slug]]'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src', '_sockets'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src', '_functions'), { recursive: true });
    await fs.mkdir(path.join(dir, 'docs', 'decisions'), { recursive: true });
    await fs.mkdir(path.join(dir, 'docs', 'lessons'), { recursive: true });

    await fs.writeFile(
      path.join(dir, 'src', '_functions', 'greet.ts'),
      'export const greet = (name: string): string => `hi ${name}`;\n',
    );
    await fs.writeFile(
      path.join(dir, 'src', 'users', '[id]', 'page.tsx'),
      "//? intent: Show one user's profile.\nimport { greet } from '../../_functions/greet';\nexport default function Page() { return greet('a'); }\n",
    );
    await fs.writeFile(
      path.join(dir, 'src', 'docs', '[[slug]]', 'page.tsx'),
      '//? intent: Optional documentation slug page.\nexport default function DocsPage() { return null; }\n',
    );
    await fs.writeFile(
      path.join(dir, 'src', '_sockets', 'apiTypes.generated.ts'),
      `export interface Functions {\n  nested: {\n    run: (opts: {\n      id: string;\n    }) => Promise<{ ok: boolean }>;\n  };\n};\ntype _ProjectApiTypeMap = {\n  'users': {\n    'get': {\n      'v1': {\n        input: { id: string };\n        output: { status: 'success' };\n        stream: never;\n        method: 'GET';\n        rateLimit: 60;\n      };\n    };\n  };\n};\n`,
    );
    await fs.writeFile(
      path.join(dir, 'docs', 'decisions', '0001-sample.md'),
      '---\nname: sample\ntitle: Sample decision\nstatus: accepted\ndate: 2026-01-01\ntags: [core]\n---\n\n## Decision\n\nUse the package CLI.\n',
    );
    await fs.writeFile(
      path.join(dir, 'docs', 'lessons', '0001-pitfall.md'),
      '---\nname: pitfall\ntitle: Sample pitfall\nseverity: medium\narea: cli\ndate: 2026-01-01\ntags: [cli]\n---\n\n## How to avoid\n\nTest outside the monorepo.\n',
    );

    const refresh = spawnSync(process.execPath, [CLI_BIN, 'refresh'], { cwd: dir, encoding: 'utf8' });
    expect(refresh.status, refresh.stderr + refresh.stdout).toBe(0);

    const projectIndex = await fs.readFile(path.join(dir, 'docs', 'AI_PROJECT_INDEX.md'), 'utf8');
    expect(projectIndex).toContain('`/users/:id`');
    expect(projectIndex).toContain('`/docs/:slug?`');

    const capabilities = await fs.readFile(path.join(dir, 'docs', 'AI_CAPABILITIES.md'), 'utf8');
    expect(capabilities).toContain('`users/get/v1` | GET | 60');
    expect(capabilities).toContain('`functions.nested.run`');

    const decisions = await fs.readFile(path.join(dir, 'docs', 'AI_DECISIONS_INDEX.md'), 'utf8');
    expect(decisions).toContain('Sample decision');

    const lessons = await fs.readFile(path.join(dir, 'docs', 'AI_LESSONS_INDEX.md'), 'utf8');
    expect(lessons).toContain('Sample pitfall');

    const graphRaw = await fs.readFile(path.join(dir, 'docs', 'ai-graph.json'), 'utf8');
    const graph = JSON.parse(graphRaw) as { nodes: { id: string }[]; edges: { from: string; to: string }[] };
    expect(graph.nodes.map((n) => n.id)).toContain('src/users/[id]/page.tsx');
    expect(graph.edges).toContainEqual({
      from: 'src/users/[id]/page.tsx',
      to: 'src/_functions/greet.ts',
    });
    //? Without typescript installed in the temp project, graph reports why the
    //? symbol pass was skipped and still emits the import-level graph cleanly.
    expect(refresh.stdout + refresh.stderr).toContain('could not resolve `typescript`');

    //? Verify refresh --if-missing leaves existing artifacts untouched and only
    //? rebuilds missing ones.
    const sentinel = 'SENTINEL_KEEP_ME\n';
    await fs.writeFile(path.join(dir, 'docs', 'AI_LESSONS_INDEX.md'), sentinel);
    await fs.rm(path.join(dir, 'docs', 'AI_DECISIONS_INDEX.md'));

    const ifMissing = spawnSync(process.execPath, [CLI_BIN, 'refresh', '--if-missing'], { cwd: dir, encoding: 'utf8' });
    expect(ifMissing.status, ifMissing.stderr).toBe(0);
    expect(await fs.readFile(path.join(dir, 'docs', 'AI_LESSONS_INDEX.md'), 'utf8')).toBe(sentinel);
    expect(await fs.readFile(path.join(dir, 'docs', 'AI_DECISIONS_INDEX.md'), 'utf8')).toContain('Sample decision');

    //? Second --if-missing with everything present is a clean no-op.
    const noop = spawnSync(process.execPath, [CLI_BIN, 'refresh', '--if-missing'], { cwd: dir, encoding: 'utf8' });
    expect(noop.status).toBe(0);
    expect(noop.stdout).toContain('all artifacts present');
  });

  it('starts refresh --if-missing on MCP boot without polluting stdout', async () => {
    const dir = await makeTempProject();
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src', 'page.tsx'), 'export default function Home() { return null; }\n');

    const child = spawn(process.execPath, [MCP_BIN], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    try {
      const stdoutChunks: string[] = [];
      child.stdout.on('data', (chunk: Buffer | string) => {
        stdoutChunks.push(String(chunk));
      });

      const initRequest = `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'vitest', version: '1.0.0' },
        },
      })}\n`;
      child.stdin.write(initRequest);

      //? Wait for the JSON-RPC initialize response AND background refresh output.
      const deadline = Date.now() + 10_000;
      let gotResponse = false;
      let gotIndex = false;
      while (Date.now() < deadline && (!gotResponse || !gotIndex)) {
        const joined = stdoutChunks.join('');
        if (!gotResponse && joined.includes('\n')) gotResponse = true;
        if (!gotIndex) {
          try {
            await fs.stat(path.join(dir, 'docs', 'AI_PROJECT_INDEX.md'));
            gotIndex = true;
          } catch {
            // still running in background
          }
        }
        if (!gotResponse || !gotIndex) await new Promise((r) => setTimeout(r, 50));
      }

      expect(gotResponse).toBe(true);
      expect(gotIndex).toBe(true);

      //? Every non-empty line on stdout must be valid JSON-RPC — background
      //? refresh output must never leak onto the MCP protocol channel.
      const lines = stdoutChunks.join('').split('\n').filter((line) => line.trim().length > 0);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        const parsed = JSON.parse(line) as { jsonrpc?: string };
        expect(parsed.jsonrpc).toBe('2.0');
      }
    } finally {
      child.kill();
    }
  });
});
