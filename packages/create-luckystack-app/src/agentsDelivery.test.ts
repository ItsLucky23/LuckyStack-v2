import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { copyAiDocs, isTextFile, rewriteFrameworkDocPaths, stripFrameworkOnlyBlocks } from './index';
import { collectFileHashes, hashFileContent, writeScaffoldManifest } from './scaffoldManifest';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const temporary: string[] = [];
const temp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-agents-delivery-'));
  temporary.push(dir);
  return dir;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('AGENTS-only AI instruction delivery', () => {
  it('bundles the framework contract next to the framework docs', () => {
    const root = temp();
    const packageDir = path.join(root, 'packages', 'create-luckystack-app');
    const script = path.join(packageDir, 'scripts', 'bundleFrameworkDocs.mjs');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'packages', 'create-luckystack-app', 'scripts', 'bundleFrameworkDocs.mjs'), script);
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Design guidance\n');
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'legacy rules\n');
    fs.mkdirSync(path.join(root, 'docs', 'findings', '2026-01-01-audit'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'PRODUCT.md'), 'framework identity');
    fs.writeFileSync(path.join(root, 'docs', 'ROADMAP.md'), 'framework roadmap');
    fs.writeFileSync(path.join(root, 'docs', 'findings', 'README.md'), 'framework findings ledger');
    fs.writeFileSync(path.join(root, 'docs', 'findings', '2026-01-01-audit', 'README.md'), 'framework historical findings');
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const bundle = path.join(packageDir, 'framework-docs');
    expect(fs.readFileSync(path.join(bundle, 'docs', 'AGENTS.md'), 'utf8')).toBe('# Design guidance\n');
    expect(fs.existsSync(path.join(bundle, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(bundle, 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(bundle, 'docs', 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(bundle, 'docs', 'PRODUCT.md'))).toBe(false);
    expect(fs.existsSync(path.join(bundle, 'docs', 'ROADMAP.md'))).toBe(false);
    expect(fs.existsSync(path.join(bundle, 'docs', 'findings', '2026-01-01-audit'))).toBe(false);
    expect(fs.existsSync(path.join(bundle, 'docs', 'findings'))).toBe(false);
  });

  it('refuses to bundle when the canonical AGENTS.md is absent', () => {
    const root = temp();
    const script = path.join(root, 'packages', 'create-luckystack-app', 'scripts', 'bundleFrameworkDocs.mjs');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'packages', 'create-luckystack-app', 'scripts', 'bundleFrameworkDocs.mjs'), script);
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'old instructions\n');
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('missing required AGENTS.md');
  });

  it('rejects a stale generated bundle rather than delivering legacy instructions', () => {
    const bundle = path.join(REPO_ROOT, 'packages', 'create-luckystack-app', 'framework-docs');
    const exists = fs.existsSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => {
      if (candidate === bundle) return true;
      if (candidate === path.join(bundle, 'docs', 'AGENTS.md')) return false;
      return exists(candidate);
    });
    expect(() => copyAiDocs(temp(), {}, '0.9.0')).toThrow('AGENTS.md is missing');
  });

  it('scaffolds an app-owned starter and tracks only the framework contract', () => {
    // Test the source fallback independently of an ignored generated bundle.
    const bundle = path.join(REPO_ROOT, 'packages', 'create-luckystack-app', 'framework-docs');
    const exists = fs.existsSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => candidate === bundle ? false : exists(candidate));
    const target = temp();
    copyAiDocs(target, { PROJECT_TITLE: 'My App' }, '0.9.0');
    const starter = fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8');
    expect(starter).toBe([
      '# My App',
      '',
      'Read `docs/luckystack/AGENTS.md` first for the framework contract. `luckystack update` maintains it, so do not edit it.',
      'Keep uncommitted local rules in `AGENTS.local.md`.',
      '',
      '## Project Rules',
      '',
    ].join('\n'));
    const contract = 'docs/luckystack/AGENTS.md';
    const agents = path.join(target, contract);
    expect(fs.existsSync(path.join(target, 'CLAUDE.md'))).toBe(false);
    for (const ownDoc of ['PRODUCT.md', 'ROADMAP.md']) {
      expect(fs.existsSync(path.join(target, 'docs', 'luckystack', ownDoc))).toBe(false);
    }
    expect(fs.existsSync(path.join(target, 'docs', 'luckystack', 'findings'))).toBe(false);
    const config = fs.readFileSync(path.join(REPO_ROOT, 'packages', 'create-luckystack-app', 'template', 'luckystack.ai.json'), 'utf8');
    expect(config).toContain('AGENTS.md');
    expect(config).not.toContain('CLAUDE.md');
    const source = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    const expected = stripFrameworkOnlyBlocks(rewriteFrameworkDocPaths(
      source,
      fs.readdirSync(path.join(REPO_ROOT, 'docs')),
    ));
    const rendered = fs.readFileSync(agents, 'utf8');
    expect(rendered).toBe(expected);
    expect(rendered).toContain('`docs/luckystack/PACKAGE_OVERVIEW.md`');
    expect(rendered).toContain('`docs/PRODUCT.md`');
    expect(rendered).toContain('Follow `docs/luckystack/UPGRADING.md`.');
    expect(rendered).not.toContain('Follow `docs/UPGRADING.md`');
    for (const reference of ['PACKAGE_OVERVIEW.md', 'UPGRADING.md', 'AGENTS.md']) {
      expect(fs.existsSync(path.join(target, 'docs', 'luckystack', reference))).toBe(true);
    }
    const manifest = writeScaffoldManifest(target, {
      luckystackVersion: '0.9.0', projectName: 'my-app', choices: {}, isTextFile,
    });
    const entry = manifest.files.find((file) => file.path === contract);
    expect(entry?.sha256).toBe(hashFileContent(fs.readFileSync(agents), true));
    expect(manifest.files.some((file) => file.path === 'AGENTS.md')).toBe(false);
    expect(manifest.files.some((file) => file.path === 'CLAUDE.md')).toBe(false);
    expect(collectFileHashes(target, isTextFile).find((file) => file.path === contract)).toEqual(entry);
  });
});
