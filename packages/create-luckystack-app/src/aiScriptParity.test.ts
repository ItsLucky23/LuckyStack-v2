//? Guards the AI-context delivery boundary between the framework repo,
//? `@luckystack/mcp` (`luckystack-ai`), and `create-luckystack-app` scaffolds
//? (both with and without `aiInstructions`).

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, it, expect } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const TEMPLATE = path.join(REPO_ROOT, 'packages', 'create-luckystack-app', 'template');
const SCAFFOLD_DIST = path.join(REPO_ROOT, 'packages', 'create-luckystack-app', 'dist', 'index.js');

const read = (rel: string): string => readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const readT = (rel: string): string => readFileSync(path.join(TEMPLATE, rel), 'utf8');

const tempDirs: string[] = [];
const makeTempRoot = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ls-ai-scaffold-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

//? Scripts moved into `@luckystack/mcp/ai/` — must NOT exist in root scripts/
//? or template/scripts/.
const MOVED_SCRIPTS = [
  'aiRefresh.mjs',
  'generateAiCapabilities.mjs',
  'generateProjectIndex.mjs',
  'generateDecisionsIndex.mjs',
  'generateLessonsIndex.mjs',
  'generateGraph.mjs',
  'checkDocStaleness.mjs',
];

//? Scripts no longer delivered to consumer scaffolds (kept framework-only or
//? deleted outright).
const REMOVED_FROM_TEMPLATE = [
  ...MOVED_SCRIPTS,
  'lintInvariants.mjs',
  'checkRecordIds.mjs',
  'generateProductOverview.mjs',
  'help.mjs',
];

const scaffold = (name: string, extraFlags: string[]): string => {
  const root = makeTempRoot();
  const result = spawnSync(
    process.execPath,
    [SCAFFOLD_DIST, name, '--no-prompt', '--no-install', ...extraFlags],
    { cwd: root, encoding: 'utf8' },
  );
  expect(result.status, result.stderr + result.stdout).toBe(0);
  return path.join(root, name);
};

describe('AI-context script/doc parity (root ↔ scaffold template)', () => {
  it('eval/scoreEval.mjs is byte-identical in the template', () => {
    expect(readT('eval/scoreEval.mjs')).toBe(read('eval/scoreEval.mjs'));
  });

  it('keeps one copy of moved AI scripts in packages/mcp/ai/ (absent from root and template scripts/)', () => {
    for (const file of MOVED_SCRIPTS) {
      expect(existsSync(path.join(REPO_ROOT, 'packages', 'mcp', 'ai', file)), `mcp/ai/${file}`).toBe(true);
      expect(existsSync(path.join(REPO_ROOT, 'scripts', file)), `scripts/${file}`).toBe(false);
    }
    for (const file of REMOVED_FROM_TEMPLATE) {
      expect(existsSync(path.join(TEMPLATE, 'scripts', file)), `template/scripts/${file}`).toBe(false);
    }
    expect(existsSync(path.join(TEMPLATE, 'luckystack.invariants.json'))).toBe(false);
    expect(existsSync(path.join(REPO_ROOT, 'scripts', 'generateProductOverview.mjs'))).toBe(false);
  });

  it('template package.json does not ship ai:*, help, postinstall, or prepare scripts by default', () => {
    const pkg = JSON.parse(readT('package.json')) as { scripts?: Record<string, string> };
    const scripts = pkg.scripts ?? {};
    for (const key of Object.keys(scripts)) {
      expect(key.startsWith('ai:'), `unexpected template script ${key}`).toBe(false);
    }
    for (const removed of ['help', 'postinstall', 'prepare']) {
      expect(scripts).not.toHaveProperty(removed);
    }
  });
});

describe('create-luckystack-app aiInstructions toggle', () => {
  it('wires @luckystack/mcp and luckystack-ai commands when aiInstructions is ON', () => {
    const dir = scaffold('with-ai', ['--ai-docs']);
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};

    expect(pkg.devDependencies?.['@luckystack/mcp']).toMatch(/^\^\d+\.\d+\.\d+/);
    expect(scripts['ai:refresh']).toBe('luckystack-ai refresh');
    expect(scripts['ai:capabilities']).toBe('luckystack-ai capabilities');
    expect(scripts['ai:project-index']).toBe('luckystack-ai project-index');
    expect(scripts['ai:decisions']).toBe('luckystack-ai decisions');
    expect(scripts['ai:lessons']).toBe('luckystack-ai lessons');
    expect(scripts['ai:graph']).toBe('luckystack-ai graph');
    expect(scripts['ai:doc-staleness']).toBe('luckystack-ai doc-staleness');
    expect(scripts['ai:eval']).toBe('node eval/scoreEval.mjs');

    for (const removed of ['ai:lint', 'ai:check-ids', 'ai:product', 'help', 'postinstall', 'prepare']) {
      expect(scripts).not.toHaveProperty(removed);
    }

    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(true);
    expect(existsSync(path.join(dir, 'AGENTS.md'))).toBe(true);
    expect(existsSync(path.join(dir, 'docs', 'luckystack', 'AGENTS.md'))).toBe(true);
    expect(existsSync(path.join(dir, 'eval', 'scoreEval.mjs'))).toBe(true);
    expect(existsSync(path.join(dir, 'luckystack.ai.json'))).toBe(true);
    expect(existsSync(path.join(dir, 'docs', 'decisions', '0000-template.md'))).toBe(true);
    expect(existsSync(path.join(dir, 'docs', 'lessons', '0000-template.md'))).toBe(true);

    expect(existsSync(path.join(dir, '.githooks'))).toBe(false);
    expect(existsSync(path.join(dir, 'luckystack.invariants.json'))).toBe(false);

    const agentsContract = readFileSync(path.join(dir, 'docs', 'luckystack', 'AGENTS.md'), 'utf8');
    expect(agentsContract).not.toContain('ai:lint');
    expect(agentsContract).not.toContain('ai:check-ids');
    expect(agentsContract).not.toContain('generated product overview');
  });

  it('produces a clean project without AI tooling when aiInstructions is OFF (--no-ai-docs)', () => {
    const dir = scaffold('without-ai', ['--no-ai-docs']);
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};

    expect(pkg.devDependencies?.['@luckystack/mcp']).toBeUndefined();
    for (const key of Object.keys(scripts)) {
      expect(key.startsWith('ai:'), `unexpected script ${key}`).toBe(false);
    }
    for (const removed of ['help', 'postinstall', 'prepare']) {
      expect(scripts).not.toHaveProperty(removed);
    }

    for (const absent of [
      '.mcp.json',
      'AGENTS.md',
      'docs/luckystack',
      'skills',
      '.claude/commands',
      'branch-logs',
      '.githooks',
      'eval',
      'luckystack.ai.json',
      'luckystack.invariants.json',
      'docs/decisions',
      'docs/lessons',
    ]) {
      expect(existsSync(path.join(dir, absent)), `expected ${absent} to be omitted`).toBe(false);
    }

    //? General project docs remain even without AI instructions.
    expect(existsSync(path.join(dir, 'docs', 'PRODUCT.md'))).toBe(true);
    expect(existsSync(path.join(dir, 'docs', 'DOCKER.md'))).toBe(true);
  });
});
