import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  applyUpdate,
  choicesToFlags,
  createIgnoreMatcher,
  describeScaffolderExit,
  hashFileContent,
  isSafeSurfacePath,
  isUpdatablePath,
  planUpdate,
  readScaffoldIgnore,
  readScaffoldManifest,
  runUpdate,
  IGNORE_FILE_NAME,
  MANIFEST_RELATIVE_PATH,
  type ScaffoldManifest,
} from './update';
import type { ConsumerProject } from '../lib/project';

let consumerDir: string;
let freshDir: string;

beforeEach(() => {
  consumerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-upd-consumer-'));
  freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-upd-fresh-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(consumerDir, { recursive: true, force: true });
  fs.rmSync(freshDir, { recursive: true, force: true });
});

const write = (root: string, relative: string, content: string): void => {
  const absolute = path.join(root, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
};

const sha = (content: string): string => hashFileContent(Buffer.from(content), true);

const manifestFor = (
  root: string,
  files: Record<string, string>,
  overrides: Partial<ScaffoldManifest> = {},
): ScaffoldManifest => {
  const manifest: ScaffoldManifest = {
    schemaVersion: 1,
    luckystackVersion: '0.4.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    projectName: 'app',
    choices: { dbProvider: 'mongodb' },
    files: Object.entries(files)
      .map(([p, content]) => ({ path: p, sha256: sha(content) }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    ...overrides,
  };
  write(root, MANIFEST_RELATIVE_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
};

//? The old version cannot be rendered, so edited files take the `.new` fallback.
const freshOnly = (version: string) => ({ cliVersion }: { cliVersion: string }) =>
  cliVersion === version ? { projectDir: freshDir, cleanup: () => undefined } : null;

const project = (): ConsumerProject => ({
  root: consumerDir,
  pkg: {},
  pkgPath: path.join(consumerDir, 'package.json'),
});

describe('isSafeSurfacePath', () => {
  it('accepts the framework-owned bucket and rejects user code', () => {
    expect(isSafeSurfacePath('AGENTS.md')).toBe(false);
    expect(isSafeSurfacePath('CLAUDE.md')).toBe(false);
    expect(isSafeSurfacePath('scripts/bundleServer.mjs')).toBe(false);
    expect(isSafeSurfacePath('scripts/testAll.ts')).toBe(false);
    expect(isSafeSurfacePath('docs/luckystack/AGENTS.md')).toBe(true);
    expect(isSafeSurfacePath('docs/luckystack/ARCHITECTURE_API.md')).toBe(true);
    expect(isSafeSurfacePath('skills/custom/foo.md')).toBe(true);
    expect(isSafeSurfacePath('.claude/commands/save.md')).toBe(true);
    expect(isSafeSurfacePath('scripts/generateTypeMaps.ts')).toBe(true);
    expect(isSafeSurfacePath('.luckystack/templates/page.tsx')).toBe(true);

    expect(isSafeSurfacePath('src/login/page.tsx')).toBe(false);
    expect(isSafeSurfacePath('functions/db.ts')).toBe(false);
    expect(isSafeSurfacePath('config.ts')).toBe(false);
    expect(isSafeSurfacePath('prisma/schema.prisma')).toBe(false);
    expect(isSafeSurfacePath('docs/PRODUCT.md')).toBe(false);
    expect(isSafeSurfacePath('.env.local')).toBe(false);
  });
});

describe('isUpdatablePath (ADR 0025 --app scope)', () => {
  it('framework scope = bucket B only (never src/ or config)', () => {
    expect(isUpdatablePath('AGENTS.md', 'framework')).toBe(false);
    expect(isUpdatablePath('CLAUDE.md', 'framework')).toBe(false);
    expect(isUpdatablePath('docs/luckystack/AGENTS.md', 'framework')).toBe(true);
    expect(isUpdatablePath('scripts/generateTypeMaps.ts', 'framework')).toBe(true);
    expect(isUpdatablePath('src/_components/LoginForm.tsx', 'framework')).toBe(false);
    expect(isUpdatablePath('config.ts', 'framework')).toBe(false);
  });

  it('app scope ALSO updates framework-authored app files', () => {
    expect(isUpdatablePath('src/_components/LoginForm.tsx', 'app')).toBe(true);
    expect(isUpdatablePath('src/settings/_components/TwoFactorSection.tsx', 'app')).toBe(true);
    expect(isUpdatablePath('functions/session.ts', 'app')).toBe(true);
    expect(isUpdatablePath('config.ts', 'app')).toBe(true);
    expect(isUpdatablePath('tsconfig.server.json', 'app')).toBe(true);
    expect(isUpdatablePath('docs/luckystack/AGENTS.md', 'app')).toBe(true);
  });

  it('app scope STILL never touches schema / deps / secrets / manifest', () => {
    expect(isUpdatablePath('AGENTS.md', 'app')).toBe(false);
    expect(isUpdatablePath('CLAUDE.md', 'app')).toBe(false);
    expect(isUpdatablePath('prisma/schema.prisma', 'app')).toBe(false);
    expect(isUpdatablePath('package.json', 'app')).toBe(false);
    expect(isUpdatablePath('package-lock.json', 'app')).toBe(false);
    expect(isUpdatablePath('.env', 'app')).toBe(false);
    expect(isUpdatablePath('.env.local', 'app')).toBe(false);
    expect(isUpdatablePath('.luckystack/scaffold.json', 'app')).toBe(false);
  });

  it.each(['framework', 'app'] as const)(
    'treats CI, Docker, and scripts/testAll.ts as app-owned after delivery in %s scope',
    (scope) => {
      for (const appOwned of [
        '.github/workflows/ci.yml',
        '.gitlab-ci.yml',
        'Dockerfile',
        'docker/start.sh',
        'docker/nginx.conf',
        'compose.yaml',
        'compose.yml',
        '.dockerignore',
        '.env.docker_template',
        'scripts/bundleServer.mjs',
        'scripts/testAll.ts',
      ]) {
        expect(isUpdatablePath(appOwned, scope), appOwned).toBe(false);
      }
    },
  );
});

describe('choicesToFlags', () => {
  it('maps recorded choices onto scaffolder flags', () => {
    expect(
      choicesToFlags({
        orm: 'prisma',
        dbProvider: 'postgresql',
        authMode: 'credentials+oauth',
        oauthProviders: ['google', 'github'],
        emailProvider: 'resend',
        monitoringProvider: 'sentry',
        presence: true,
        errorTracking: true,
        docsUi: false,
        secretManager: false,
        router: true,
        cron: true,
        aiInstructions: true,
        aiBrowserTooling: 'agent-browser',
      }),
    ).toEqual([
      '--orm=prisma',
      '--db=postgresql',
      '--auth=credentials+oauth',
      '--oauth=google,github',
      '--email=resend',
      '--monitoring=sentry',
      '--presence',
      '--error-tracking',
      '--router',
      '--cron',
      '--ai-browser=agent-browser',
    ]);
  });

  it('is tolerant of missing/unknown keys and maps aiInstructions=false', () => {
    expect(choicesToFlags({ aiInstructions: false, mysteryFutureChoice: 'x' })).toEqual([
      '--no-ai-docs',
    ]);
  });
});

describe.each(['framework', 'app'] as const)('root instruction ownership (%s scope)', (scope) => {
  const contract = 'docs/luckystack/AGENTS.md';
  const note = 'The framework contract now lives in docs/luckystack/AGENTS.md. Root AGENTS.md and CLAUDE.md are app-owned and luckystack update never touches them. Consider replacing any framework sections in your root AGENTS.md with a pointer to docs/luckystack/AGENTS.md.';

  it.each([
    ['AGENTS.md', ['AGENTS.md']],
    ['CLAUDE.md', ['CLAUDE.md']],
    ['both files', ['AGENTS.md', 'CLAUDE.md']],
  ] as const)('migrates the baseline for %s and reports the change once', (_, tracked) => {
    const rootFiles = ['AGENTS.md', 'CLAUDE.md'];
    const localRules = 'my project rules\r\n';
    const upstream = 'new framework contract\n';
    for (const file of tracked) write(consumerDir, file, localRules);
    manifestFor(consumerDir, Object.fromEntries(tracked.map((file) => [file, 'old framework instructions\n'])));
    write(freshDir, contract, upstream);
    //? Even a render that still records the root starter must never deliver it.
    write(freshDir, 'AGENTS.md', 'new starter\n');
    manifestFor(freshDir, { [contract]: upstream, 'AGENTS.md': 'new starter\n' }, { luckystackVersion: '0.19.0' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const options = { scope, cliVersion: '0.19.0', renderFreshScaffold: freshOnly('0.19.0') };

    expect(runUpdate(project(), options).ok).toBe(true);
    for (const file of rootFiles) {
      if (tracked.some((entry) => entry === file)) {
        expect(fs.readFileSync(path.join(consumerDir, file), 'utf8')).toBe(localRules);
      } else {
        expect(fs.existsSync(path.join(consumerDir, file))).toBe(false);
      }
      expect(fs.existsSync(path.join(consumerDir, `${file}.new`))).toBe(false);
      expect(fs.existsSync(path.join(consumerDir, `${file}.removed`))).toBe(false);
    }
    expect(fs.readFileSync(path.join(consumerDir, contract), 'utf8')).toBe(upstream);
    expect(readScaffoldManifest(consumerDir)?.files).toEqual([{ path: contract, sha256: sha(upstream) }]);
    const dump = path.join(consumerDir, 'dump');
    const reports = fs.readdirSync(dump);
    expect(reports).toEqual([expect.stringMatching(/\.log$/)]);
    expect(fs.readFileSync(path.join(dump, String(reports[0])), 'utf8')).toContain(note);
    expect(log).toHaveBeenCalledWith(note);

    log.mockClear();
    expect(runUpdate(project(), options).ok).toBe(true);
    expect(log).not.toHaveBeenCalledWith(note);
    const latestReport = log.mock.calls.flat().find((line) => String(line).startsWith('Report: '));
    expect(fs.readFileSync(path.join(consumerDir, String(latestReport).slice('Report: '.length)), 'utf8')).not.toContain(note);
  });
});

describe('planUpdate', () => {
  it('classifies add / unchanged / overwrite (pristine) / sidecar (modified)', () => {
    //? Consumer state: one pristine file, one user-modified file, one missing.
    write(consumerDir, 'docs/luckystack/CONTRACT.md', 'old contract\n');
    write(consumerDir, 'docs/luckystack/GUIDE.md', 'USER EDITED\n');
    const consumerManifest = manifestFor(consumerDir, {
      'docs/luckystack/CONTRACT.md': 'old contract\n',
      'docs/luckystack/GUIDE.md': 'old guide\n',
    });

    //? Fresh render: docs/luckystack/CONTRACT.md changed upstream, GUIDE.md changed upstream,
    //? one brand-new file, one file identical to the consumer's copy.
    write(freshDir, 'docs/luckystack/CONTRACT.md', 'new contract\n');
    write(freshDir, 'docs/luckystack/GUIDE.md', 'new guide\n');
    write(freshDir, 'skills/custom/new-skill.md', 'skill\n');
    write(consumerDir, '.claude/commands/save.md', 'same\n');
    write(freshDir, '.claude/commands/save.md', 'same\n');
    //? Out-of-surface fresh file must be ignored entirely.
    write(freshDir, 'src/page.tsx', 'export {}\n');
    const freshManifest = manifestFor(freshDir, {
      'docs/luckystack/CONTRACT.md': 'new contract\n',
      'docs/luckystack/GUIDE.md': 'new guide\n',
      'skills/custom/new-skill.md': 'skill\n',
      '.claude/commands/save.md': 'same\n',
      'src/page.tsx': 'export {}\n',
    }, { luckystackVersion: '0.5.0' });

    const plan = planUpdate(consumerDir, consumerManifest, freshManifest);
    const byPath = Object.fromEntries(plan.entries.map((e) => [e.path, e.action]));
    expect(byPath).toEqual({
      'docs/luckystack/CONTRACT.md': 'overwrite',
      'docs/luckystack/GUIDE.md': 'sidecar',
      'skills/custom/new-skill.md': 'add',
      '.claude/commands/save.md': 'unchanged',
    });
  });

  it('keeps an edited file without a sidecar when the framework did not change it', () => {
    //? Regression: every project edit used to get a `.new` on every run, even
    //? when the fresh render equalled the baseline — pure noise to merge.
    write(consumerDir, 'scripts/generateServerRequests.ts', '// LOCAL DELTA\nlocal\n');
    write(consumerDir, 'docs/luckystack/GUIDE.md', 'USER EDITED\n');
    const consumerManifest = manifestFor(consumerDir, {
      'scripts/generateServerRequests.ts': 'template\n',
      'docs/luckystack/GUIDE.md': 'old guide\n',
    });
    write(freshDir, 'scripts/generateServerRequests.ts', 'template\n');
    write(freshDir, 'docs/luckystack/GUIDE.md', 'new guide\n');
    const freshManifest = manifestFor(freshDir, {
      'scripts/generateServerRequests.ts': 'template\n',
      'docs/luckystack/GUIDE.md': 'new guide\n',
    }, { luckystackVersion: '0.5.0' });

    const plan = planUpdate(consumerDir, consumerManifest, freshManifest);
    const byPath = Object.fromEntries(plan.entries.map((e) => [e.path, e.action]));
    expect(byPath).toEqual({
      'scripts/generateServerRequests.ts': 'kept',
      //? Edited AND changed upstream: still a merge.
      'docs/luckystack/GUIDE.md': 'sidecar',
    });
  });

  it('without a manifest, differing files are sidecar-only (never overwrite)', () => {
    write(consumerDir, 'docs/luckystack/CONTRACT.md', 'old contract\n');
    write(freshDir, 'docs/luckystack/CONTRACT.md', 'new contract\n');
    const freshManifest = manifestFor(freshDir, { 'docs/luckystack/CONTRACT.md': 'new contract\n' });

    const plan = planUpdate(consumerDir, null, freshManifest);
    expect(plan.manifestPresent).toBe(false);
    expect(plan.entries).toEqual([
      { path: 'docs/luckystack/CONTRACT.md', action: 'sidecar', freshSha256: sha('new contract\n') },
    ]);
  });

  it('treats CRLF-only differences as unchanged (git autocrlf survival)', () => {
    write(consumerDir, 'docs/luckystack/CONTRACT.md', 'line one\r\nline two\r\n');
    write(freshDir, 'docs/luckystack/CONTRACT.md', 'line one\nline two\n');
    const consumerManifest = manifestFor(consumerDir, { 'docs/luckystack/CONTRACT.md': 'line one\nline two\n' });
    const freshManifest = manifestFor(freshDir, { 'docs/luckystack/CONTRACT.md': 'line one\nline two\n' });

    const plan = planUpdate(consumerDir, consumerManifest, freshManifest);
    expect(plan.entries[0]?.action).toBe('unchanged');
  });
});

describe('applyUpdate + runUpdate (injected fresh render)', () => {
  it('overwrites pristine, sidecars modified, adds new, refreshes the manifest, writes a report', () => {
    write(consumerDir, 'docs/luckystack/CONTRACT.md', 'old contract\n');
    write(consumerDir, 'docs/luckystack/GUIDE.md', 'USER EDITED\n');
    manifestFor(consumerDir, {
      'docs/luckystack/CONTRACT.md': 'old contract\n',
      'docs/luckystack/GUIDE.md': 'old guide\n',
    });

    write(freshDir, 'docs/luckystack/CONTRACT.md', 'new contract\n');
    write(freshDir, 'docs/luckystack/GUIDE.md', 'new guide\n');
    write(freshDir, 'skills/custom/new-skill.md', 'skill\n');
    manifestFor(freshDir, {
      'docs/luckystack/CONTRACT.md': 'new contract\n',
      'docs/luckystack/GUIDE.md': 'new guide\n',
      'skills/custom/new-skill.md': 'skill\n',
    }, { luckystackVersion: '0.5.0' });

    const result = runUpdate(project(), {
      cliVersion: '0.5.0',
      renderFreshScaffold: freshOnly('0.5.0'),
    });
    expect(result.ok).toBe(true);

    //? Pristine file replaced; modified file untouched but has a .new twin.
    expect(fs.readFileSync(path.join(consumerDir, 'docs/luckystack/CONTRACT.md'), 'utf8')).toBe('new contract\n');
    expect(fs.readFileSync(path.join(consumerDir, 'docs/luckystack/GUIDE.md'), 'utf8')).toBe('USER EDITED\n');
    expect(fs.readFileSync(path.join(consumerDir, 'docs/luckystack/GUIDE.md.new'), 'utf8')).toBe('new guide\n');
    expect(fs.readFileSync(path.join(consumerDir, 'skills/custom/new-skill.md'), 'utf8')).toBe('skill\n');

    //? Manifest refreshed: written files get the new hash, sidecarred keeps old baseline.
    const updated = readScaffoldManifest(consumerDir);
    expect(updated?.luckystackVersion).toBe('0.5.0');
    expect(updated?.updatedAt).toBeDefined();
    const hashes = Object.fromEntries((updated?.files ?? []).map((f) => [f.path, f.sha256]));
    expect(hashes['docs/luckystack/CONTRACT.md']).toBe(sha('new contract\n'));
    expect(hashes['skills/custom/new-skill.md']).toBe(sha('skill\n'));
    expect(hashes['docs/luckystack/GUIDE.md']).toBe(sha('old guide\n'));

    //? Report written under dump/ and mentions the sidecar.
    const dumpDir = path.join(consumerDir, 'dump');
    const reports = fs.readdirSync(dumpDir).filter((f) => f.startsWith('UPDATE_'));
    expect(reports).toHaveLength(1);
    const report = fs.readFileSync(path.join(dumpDir, String(reports[0])), 'utf8');
    expect(report).toContain('docs/luckystack/GUIDE.md');
    expect(report).toContain('AI merge instruction');
  });

  it('flags a file the new version no longer ships with a .removed marker, never deleting it', () => {
    //? Two retired framework files the consumer still has on disk: one the
    //? developer edited, one pristine. Neither may be deleted by the update.
    write(consumerDir, 'docs/luckystack/CONTRACT.md', 'old contract\n');
    write(consumerDir, 'scripts/generateRunbooks.mjs', 'retired generator\n');
    write(consumerDir, 'docs/luckystack/AI_RUNBOOKS.md', 'USER EDITED runbooks\n');
    manifestFor(consumerDir, {
      'docs/luckystack/CONTRACT.md': 'old contract\n',
      'scripts/generateRunbooks.mjs': 'retired generator\n',
      'docs/luckystack/AI_RUNBOOKS.md': 'old runbooks\n',
    });

    //? The fresh render no longer contains either retired file.
    write(freshDir, 'docs/luckystack/CONTRACT.md', 'new contract\n');
    manifestFor(freshDir, { 'docs/luckystack/CONTRACT.md': 'new contract\n' }, { luckystackVersion: '0.8.6' });

    const result = runUpdate(project(), {
      cliVersion: '0.8.6',
      renderFreshScaffold: () => ({ projectDir: freshDir, cleanup: () => undefined }),
    });
    expect(result.ok).toBe(true);

    //? The files themselves survive — an update never removes anything.
    expect(fs.readFileSync(path.join(consumerDir, 'scripts/generateRunbooks.mjs'), 'utf8')).toBe('retired generator\n');
    expect(fs.readFileSync(path.join(consumerDir, 'docs/luckystack/AI_RUNBOOKS.md'), 'utf8')).toBe('USER EDITED runbooks\n');

    //? Each gets a marker beside it, naming itself as a marker and not content.
    const marker = fs.readFileSync(path.join(consumerDir, 'scripts/generateRunbooks.mjs.removed'), 'utf8');
    expect(marker).toContain('0.8.6');
    expect(marker).toContain('scripts/generateRunbooks.mjs');
    expect(marker).toContain('THIS IS A REMOVAL MARKER, NOT FILE CONTENT');
    expect(marker).toContain('First change the package.json commands that use `scripts/generateRunbooks.mjs`');
    expect(marker).toContain('then delete it');
    const docMarker = fs.readFileSync(path.join(consumerDir, 'docs/luckystack/AI_RUNBOOKS.md.removed'), 'utf8');
    expect(docMarker).not.toContain('First change the package.json commands');

    //? The marker must never read as an order to delete — removing a file is
    //? user-gated (AGENTS.md), so it has to route through the developer.
    expect(marker).toContain('AGENTS.md');
    expect(marker).toMatch(/propose|recommendation/i);

    //? A retired file must never also get a `.new` twin — that is the exact
    //? confusion the separate extension exists to prevent.
    expect(fs.existsSync(path.join(consumerDir, 'scripts/generateRunbooks.mjs.new'))).toBe(false);
    expect(fs.existsSync(path.join(consumerDir, 'docs/luckystack/AI_RUNBOOKS.md.new'))).toBe(false);

    //? Report lists both and carries the cleanup instruction.
    const dumpDir = path.join(consumerDir, 'dump');
    const report = fs.readFileSync(
      path.join(dumpDir, String(fs.readdirSync(dumpDir).filter((f) => f.startsWith('UPDATE_'))[0])),
      'utf8',
    );
    expect(report).toContain('No longer shipped by this framework version');
    expect(report).toContain('scripts/generateRunbooks.mjs');
    expect(report).toContain('AI cleanup instruction');
    //? The instruction must send the AI to the developer, batched, before any
    //? deletion — not tell it to clean up on its own.
    expect(report).toContain('WAIT for their decision');
    expect(report).toContain('ONE batch');
    expect(report).toContain('AGENTS.md');
  });

  it('flags the retired sync_client template with a .removed marker and keeps updating its siblings', () => {
    //? 0.16 stops shipping `.luckystack/templates/sync_client.template.ts`: no
    //? selection rule ever chose it. A project scaffolded earlier still has it.
    const retired = '.luckystack/templates/sync_client.template.ts';
    const sibling = '.luckystack/templates/sync_client_paired.template.ts';
    write(consumerDir, retired, 'legacy client template\n');
    write(consumerDir, sibling, 'old paired\n');
    manifestFor(consumerDir, { [retired]: 'legacy client template\n', [sibling]: 'old paired\n' });
    write(freshDir, sibling, 'new paired\n');
    manifestFor(freshDir, { [sibling]: 'new paired\n' }, { luckystackVersion: '0.16.0' });

    const result = runUpdate(project(), {
      cliVersion: '0.16.0',
      renderFreshScaffold: () => ({ projectDir: freshDir, cleanup: () => undefined }),
    });
    expect(result.ok).toBe(true);

    expect(fs.readFileSync(path.join(consumerDir, retired), 'utf8')).toBe('legacy client template\n');
    expect(fs.readFileSync(path.join(consumerDir, `${retired}.removed`), 'utf8')).toContain(retired);
    expect(fs.readFileSync(path.join(consumerDir, sibling), 'utf8')).toBe('new paired\n');
  });

  it('re-flags an ignored removal on the next update, and stops once the file is gone', () => {
    write(consumerDir, 'scripts/generateRunbooks.mjs', 'retired generator\n');
    manifestFor(consumerDir, { 'scripts/generateRunbooks.mjs': 'retired generator\n' });
    manifestFor(freshDir, {}, { luckystackVersion: '0.8.6' });

    const opts = {
      cliVersion: '0.8.6',
      renderFreshScaffold: () => ({ projectDir: freshDir, cleanup: () => undefined }),
    };
    expect(runUpdate(project(), opts).ok).toBe(true);
    expect(fs.existsSync(path.join(consumerDir, 'scripts/generateRunbooks.mjs.removed'))).toBe(true);

    //? Developer ignores it: the manifest keeps the entry, so a later update
    //? flags it again rather than forgetting about it.
    fs.rmSync(path.join(consumerDir, 'scripts/generateRunbooks.mjs.removed'));
    expect(runUpdate(project(), opts).ok).toBe(true);
    expect(fs.existsSync(path.join(consumerDir, 'scripts/generateRunbooks.mjs.removed'))).toBe(true);

    //? Developer acts on it: file gone -> nothing left to flag.
    fs.rmSync(path.join(consumerDir, 'scripts/generateRunbooks.mjs'));
    fs.rmSync(path.join(consumerDir, 'scripts/generateRunbooks.mjs.removed'));
    expect(runUpdate(project(), opts).ok).toBe(true);
    expect(fs.existsSync(path.join(consumerDir, 'scripts/generateRunbooks.mjs.removed'))).toBe(false);
  });

  it('stamp-less mode: nothing overwritten, no manifest fabricated', () => {
    write(consumerDir, 'docs/luckystack/CONTRACT.md', 'old contract\n');
    write(freshDir, 'docs/luckystack/CONTRACT.md', 'new contract\n');
    manifestFor(freshDir, { 'docs/luckystack/CONTRACT.md': 'new contract\n' });

    const result = runUpdate(project(), {
      cliVersion: '0.5.0',
      renderFreshScaffold: () => ({ projectDir: freshDir, cleanup: () => undefined }),
    });
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(consumerDir, 'docs/luckystack/CONTRACT.md'), 'utf8')).toBe('old contract\n');
    expect(fs.existsSync(path.join(consumerDir, 'docs/luckystack/CONTRACT.md.new'))).toBe(true);
    expect(fs.existsSync(path.join(consumerDir, MANIFEST_RELATIVE_PATH))).toBe(false);
  });

  it('fails cleanly when the fresh render cannot be produced', () => {
    manifestFor(consumerDir, {});
    const result = runUpdate(project(), {
      cliVersion: '0.5.0',
      renderFreshScaffold: () => null,
    });
    expect(result.ok).toBe(false);
  });

  //? ADR 0025: the --app scenario that motivated the feature — a feature
  //? release ships a NEW framework src/ file + CHANGES an existing one, while
  //? the developer has edited some framework files and has their own app code.
  it('--app scope: delivers new framework src/ files, sidecars edited ones, never touches user code / schema', () => {
    //? Consumer: edited LoginForm (framework file), pristine page.tsx (framework
    //? file), their OWN component, an edited prisma schema.
    write(consumerDir, 'src/_components/LoginForm.tsx', 'USER-EDITED FORM\n');
    write(consumerDir, 'src/login/page.tsx', 'old page\n');
    write(consumerDir, 'src/_components/MyOwnThing.tsx', 'my code\n');
    write(consumerDir, 'prisma/schema.prisma', 'model User { many fields }\n');
    manifestFor(consumerDir, {
      'src/_components/LoginForm.tsx': 'old form\n',
      'src/login/page.tsx': 'old page\n',
      'prisma/schema.prisma': 'model User { }\n',
    });

    //? Fresh render (new version): LoginForm changed, page.tsx changed, a
    //? brand-new TwoFactorSection, and a changed schema.
    write(freshDir, 'src/_components/LoginForm.tsx', 'new form with 2fa\n');
    write(freshDir, 'src/login/page.tsx', 'new page\n');
    write(freshDir, 'src/settings/_components/TwoFactorSection.tsx', 'new 2fa section\n');
    write(freshDir, 'prisma/schema.prisma', 'model User { + twoFactor fields }\n');
    manifestFor(freshDir, {
      'src/_components/LoginForm.tsx': 'new form with 2fa\n',
      'src/login/page.tsx': 'new page\n',
      'src/settings/_components/TwoFactorSection.tsx': 'new 2fa section\n',
      'prisma/schema.prisma': 'model User { + twoFactor fields }\n',
    }, { luckystackVersion: '0.6.0' });

    const result = runUpdate(project(), {
      cliVersion: '0.6.0',
      scope: 'app',
      renderFreshScaffold: freshOnly('0.6.0'),
    });
    expect(result.ok).toBe(true);

    //? New framework file delivered.
    expect(fs.readFileSync(path.join(consumerDir, 'src/settings/_components/TwoFactorSection.tsx'), 'utf8')).toBe('new 2fa section\n');
    //? Edited framework file: NOT overwritten, gets a `.new` sidecar.
    expect(fs.readFileSync(path.join(consumerDir, 'src/_components/LoginForm.tsx'), 'utf8')).toBe('USER-EDITED FORM\n');
    expect(fs.readFileSync(path.join(consumerDir, 'src/_components/LoginForm.tsx.new'), 'utf8')).toBe('new form with 2fa\n');
    //? Pristine framework file: refreshed to the new version.
    expect(fs.readFileSync(path.join(consumerDir, 'src/login/page.tsx'), 'utf8')).toBe('new page\n');
    //? The developer's OWN file (never in the fresh render) is untouched, no sidecar.
    expect(fs.readFileSync(path.join(consumerDir, 'src/_components/MyOwnThing.tsx'), 'utf8')).toBe('my code\n');
    expect(fs.existsSync(path.join(consumerDir, 'src/_components/MyOwnThing.tsx.new'))).toBe(false);
    //? Deny-listed schema: NEVER touched, even in app scope (no overwrite, no `.new`).
    expect(fs.readFileSync(path.join(consumerDir, 'prisma/schema.prisma'), 'utf8')).toBe('model User { many fields }\n');
    expect(fs.existsSync(path.join(consumerDir, 'prisma/schema.prisma.new'))).toBe(false);

    //? Report lists the new file + the merge sidecar.
    const dumpDir = path.join(consumerDir, 'dump');
    const report = fs.readFileSync(path.join(dumpDir, String(fs.readdirSync(dumpDir).find((f) => f.startsWith('UPDATE_')))), 'utf8');
    expect(report).toContain('New framework files delivered');
    expect(report).toContain('src/settings/_components/TwoFactorSection.tsx');
    expect(report).toContain('src/_components/LoginForm.tsx');
    expect(report).toContain('AI merge instruction');
  });

  it('framework scope leaves src/ untouched even when the render changed it', () => {
    write(consumerDir, 'src/login/page.tsx', 'old page\n');
    manifestFor(consumerDir, { 'src/login/page.tsx': 'old page\n' });
    write(freshDir, 'src/login/page.tsx', 'new page\n');
    manifestFor(freshDir, { 'src/login/page.tsx': 'new page\n' }, { luckystackVersion: '0.6.0' });

    const result = runUpdate(project(), {
      cliVersion: '0.6.0',
      //? default scope = framework
      renderFreshScaffold: () => ({ projectDir: freshDir, cleanup: () => undefined }),
    });
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(consumerDir, 'src/login/page.tsx'), 'utf8')).toBe('old page\n');
    expect(fs.existsSync(path.join(consumerDir, 'src/login/page.tsx.new'))).toBe(false);
  });
});

//? The opt-out exists because "just delete the file" does not work: a file
//? missing locally plans as ADD, so the next update delivers it again. The
//? real case was a project with its own `compose.yml` receiving the scaffold's
//? `compose.yaml` — different name, no collision, no sidecar, and Docker
//? Compose silently preferring the new one.
describe('.luckystackignore opt-out', () => {
  it('matches exact paths, directory subtrees, and single-segment globs', () => {
    const matches = createIgnoreMatcher(['compose.yaml', 'docker/', '*.Dockerfile', 'docs/**/draft.md']);
    expect(matches('compose.yaml')).toBe(true);
    expect(matches('compose.yml')).toBe(false); //? a near-miss name must NOT match
    expect(matches('docker/nginx.conf')).toBe(true);
    expect(matches('docker')).toBe(false); //? `docker/` covers the subtree, not the entry itself
    expect(matches('App.Dockerfile')).toBe(true);
    expect(matches('build/App.Dockerfile')).toBe(false); //? `*` stays inside one segment
    expect(matches('docs/a/b/draft.md')).toBe(true);
    expect(matches('docs/draft.md')).toBe(false); //? `**` needs at least one segment here
  });

  it('reads patterns, skipping blanks and comments, and tolerates a missing file', () => {
    expect(readScaffoldIgnore(consumerDir)).toEqual([]);
    write(consumerDir, IGNORE_FILE_NAME, '# ours lives at compose.yml\ncompose.yaml\n\n  Dockerfile  \n');
    expect(readScaffoldIgnore(consumerDir)).toEqual(['compose.yaml', 'Dockerfile']);
  });

  it('plans an ignored file as `ignored` instead of `add`, and writes nothing for it', () => {
    write(consumerDir, IGNORE_FILE_NAME, 'src/dashboard/page.tsx\n');
    write(consumerDir, 'docs/luckystack/CONTRACT.md', 'old contract\n');
    const consumerManifest = manifestFor(consumerDir, { 'docs/luckystack/CONTRACT.md': 'old contract\n' });

    write(freshDir, 'docs/luckystack/CONTRACT.md', 'new contract\n');
    write(freshDir, 'src/dashboard/page.tsx', 'export default function Dashboard() { return null; }\n');
    const freshManifest = manifestFor(freshDir, {
      'docs/luckystack/CONTRACT.md': 'new contract\n',
      'src/dashboard/page.tsx': 'export default function Dashboard() { return null; }\n',
    }, { luckystackVersion: '0.9.0' });

    const plan = planUpdate(consumerDir, consumerManifest, freshManifest, 'app');
    expect(Object.fromEntries(plan.entries.map((e) => [e.path, e.action]))).toEqual({
      'docs/luckystack/CONTRACT.md': 'overwrite',
      'src/dashboard/page.tsx': 'ignored',
    });

    const { counts, reportPath } = applyUpdate(project(), plan, consumerManifest, freshDir, freshManifest, 'app');
    expect(counts.ignored).toBe(1);
    //? The whole point: not the file, and not a sidecar either.
    expect(fs.existsSync(path.join(consumerDir, 'src/dashboard/page.tsx'))).toBe(false);
    expect(fs.existsSync(path.join(consumerDir, 'src/dashboard/page.tsx.new'))).toBe(false);
    //? But it must be visible in the report — a silent skip is indistinguishable
    //? from the framework having dropped the file.
    //? `writeDumpLog` returns the path relative to the project root.
    expect(fs.readFileSync(path.join(consumerDir, reportPath), 'utf8')).toContain('src/dashboard/page.tsx');
  });

  it('keeps an ignored path out of the manifest baseline so it never re-plans as unchanged', () => {
    write(consumerDir, IGNORE_FILE_NAME, 'src/dashboard/page.tsx\n');
    const consumerManifest = manifestFor(consumerDir, {});
    write(freshDir, 'src/dashboard/page.tsx', 'export default function Dashboard() { return null; }\n');
    const freshManifest = manifestFor(freshDir, { 'src/dashboard/page.tsx': 'export default function Dashboard() { return null; }\n' });

    const plan = planUpdate(consumerDir, consumerManifest, freshManifest, 'app');
    applyUpdate(project(), plan, consumerManifest, freshDir, freshManifest, 'app');

    const written = readScaffoldManifest(consumerDir);
    expect(written?.files.some((entry) => entry.path === 'src/dashboard/page.tsx')).toBe(false);
  });
});

describe('baseline refresh for files already at the new version (finding 020)', () => {
  it('records the fresh hash for an unchanged file whose recorded hash is older, so the next release overwrites it', () => {
    //? v1 recorded; the user took the v2 `.new` as-is, so local == v2 render.
    write(consumerDir, 'docs/luckystack/AGENTS.md', 'v2 guidance\n');
    manifestFor(consumerDir, { 'docs/luckystack/AGENTS.md': 'v1 guidance\n' });
    write(freshDir, 'docs/luckystack/AGENTS.md', 'v2 guidance\n');
    manifestFor(freshDir, { 'docs/luckystack/AGENTS.md': 'v2 guidance\n' }, { luckystackVersion: '0.5.0' });

    expect(runUpdate(project(), {
      cliVersion: '0.5.0',
      renderFreshScaffold: () => ({ projectDir: freshDir, cleanup: () => undefined }),
    }).ok).toBe(true);
    const hashes = Object.fromEntries((readScaffoldManifest(consumerDir)?.files ?? []).map((f) => [f.path, f.sha256]));
    expect(hashes['docs/luckystack/AGENTS.md']).toBe(sha('v2 guidance\n'));

    //? The v3 release must now see a pristine file, not a user edit.
    const v3Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-upd-v3-'));
    try {
      write(v3Dir, 'docs/luckystack/AGENTS.md', 'v3 guidance\n');
      const v3Manifest = manifestFor(v3Dir, { 'docs/luckystack/AGENTS.md': 'v3 guidance\n' }, { luckystackVersion: '0.6.0' });
      const plan = planUpdate(consumerDir, readScaffoldManifest(consumerDir), v3Manifest);
      expect(plan.entries).toEqual([{ path: 'docs/luckystack/AGENTS.md', action: 'overwrite', freshSha256: sha('v3 guidance\n') }]);
    } finally {
      fs.rmSync(v3Dir, { recursive: true, force: true });
    }
  });
});

describe('orm none + auth replay (finding 004)', () => {
  it('leaves --auth/--oauth out when the recorded orm is none, because the scaffolder rejects that pair', () => {
    const flags = choicesToFlags({ orm: 'none', authMode: 'credentials+oauth', oauthProviders: ['google'] });
    expect(flags).toContain('--orm=none');
    expect(flags.some((flag) => flag.startsWith('--auth=') || flag.startsWith('--oauth='))).toBe(false);
  });

  it('names the scaffolder rejection instead of blaming the network', () => {
    expect(describeScaffolderExit(0)).toBeNull();
    expect(describeScaffolderExit(2)).toContain('rejected the recorded choices');
    expect(describeScaffolderExit(2)).not.toContain('network');
    expect(describeScaffolderExit(1)).toContain('network');
  });
});

//? Review 1 finding 6: a 0.14 project recorded {monitoringProvider:'sentry',
//? errorTracking:false}. The 0.15 scaffolder implies error-tracking from the
//? backend, so the fresh render ships functions/sentry.ts; adding it without the
//? package in package.json broke dev boot and typecheck.
describe('a file that imports an optional package the project does not have', () => {
  const SHIM = "export * from '@luckystack/error-tracking';\n";
  const setUp = (dependencies: Record<string, string>): { consumerManifest: ScaffoldManifest; freshManifest: ScaffoldManifest } => {
    write(consumerDir, 'package.json', JSON.stringify({ dependencies }));
    const consumerManifest = manifestFor(consumerDir, {}, {
      choices: { dbProvider: 'mongodb', monitoringProvider: 'sentry', errorTracking: false },
    });
    write(freshDir, 'functions/sentry.ts', SHIM);
    const freshManifest = manifestFor(freshDir, { 'functions/sentry.ts': SHIM }, { luckystackVersion: '0.15.0' });
    return { consumerManifest, freshManifest };
  };

  it('is held back with an `add` hint instead of added', () => {
    const { consumerManifest, freshManifest } = setUp({ '@luckystack/core': '^0.14.0', '@sentry/node': '^9.0.0' });

    const plan = planUpdate(consumerDir, consumerManifest, freshManifest, 'app');
    expect(plan.entries).toEqual([
      expect.objectContaining({ path: 'functions/sentry.ts', action: 'needsPackage', requiredPackage: '@luckystack/error-tracking' }),
    ]);

    const { counts, reportPath } = applyUpdate(project(), plan, consumerManifest, freshDir, freshManifest, 'app');
    expect(counts.needsPackage).toBe(1);
    expect(fs.existsSync(path.join(consumerDir, 'functions/sentry.ts'))).toBe(false);
    expect(readScaffoldManifest(consumerDir)?.files.some((entry) => entry.path === 'functions/sentry.ts')).toBe(false);
    expect(fs.readFileSync(path.join(consumerDir, reportPath), 'utf8')).toContain('npx luckystack add error-tracking');
  });

  it('is added as usual once the package is a dependency', () => {
    const { consumerManifest, freshManifest } = setUp({ '@luckystack/error-tracking': '^0.15.0' });

    const plan = planUpdate(consumerDir, consumerManifest, freshManifest, 'app');
    expect(plan.entries.map((entry) => entry.action)).toEqual(['add']);
  });
});

//? Edited files are compared framework-to-framework: the render of the version
//? the last update used (base) against the new render (fresh).
describe('version-jump merge for edited files', () => {
  const FILE = 'scripts/generateServerRequests.ts';
  let baseDir: string;
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-upd-base-'));
  });
  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  const renders = ({ cliVersion }: { cliVersion: string }) => {
    if (cliVersion === '0.5.0') return { projectDir: baseDir, cleanup: () => undefined };
    if (cliVersion === '0.6.0') return { projectDir: freshDir, cleanup: () => undefined };
    return null;
  };
  //? `recorded` stands for a baseline that never moved since the first
  //? scaffold — the state that used to produce a sidecar on every run.
  const setup = (local: string, base: string, fresh: string, recorded = 'ancient template\n'): void => {
    write(consumerDir, FILE, local);
    manifestFor(consumerDir, { [FILE]: recorded }, { luckystackVersion: '0.5.0' });
    write(baseDir, FILE, base);
    manifestFor(baseDir, { [FILE]: base }, { luckystackVersion: '0.5.0' });
    write(freshDir, FILE, fresh);
    manifestFor(freshDir, { [FILE]: fresh }, { luckystackVersion: '0.6.0' });
  };
  const update = (): void => {
    expect(runUpdate(project(), { cliVersion: '0.6.0', renderFreshScaffold: renders }).ok).toBe(true);
  };
  const latestReport = (): string => {
    const dumpDir = path.join(consumerDir, 'dump');
    const reports = fs.readdirSync(dumpDir)
      .filter((f) => f.startsWith('UPDATE_') && f.endsWith('.log'))
      .map((f) => path.join(dumpDir, f))
      .toSorted((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
    return fs.readFileSync(String(reports.at(-1)), 'utf8');
  };
  const local = (): string => fs.readFileSync(path.join(consumerDir, FILE), 'utf8');
  const recordedHash = (): string | undefined =>
    readScaffoldManifest(consumerDir)?.files.find((entry) => entry.path === FILE)?.sha256;

  it('writes nothing when the framework did not change the file, even with an old baseline', () => {
    setup('// LOCAL DELTA\ntemplate\n', 'template\n', 'template\n');
    update();
    expect(local()).toBe('// LOCAL DELTA\ntemplate\n');
    expect(fs.existsSync(path.join(consumerDir, `${FILE}.new`))).toBe(false);
    expect(latestReport()).toContain('kept:        1');
    expect(recordedHash()).toBe(sha('template\n'));
  });

  it('merges a framework change that does not overlap the edit into the file', () => {
    setup('a LOCAL\nb\nc\nd\ne\n', 'a\nb\nc\nd\ne\n', 'a\nb\nc\nd\ne NEW\n');
    update();
    expect(local()).toBe('a LOCAL\nb\nc\nd\ne NEW\n');
    expect(fs.existsSync(path.join(consumerDir, `${FILE}.new`))).toBe(false);
    const report = latestReport();
    expect(report).toContain('merged:      1');
    expect(report).toContain(`  - ${FILE}`);
    expect(readScaffoldManifest(consumerDir)?.luckystackVersion).toBe('0.6.0');

    //? Running the same jump again changes nothing: the base is now 0.6.0.
    update();
    expect(local()).toBe('a LOCAL\nb\nc\nd\ne NEW\n');
    expect(latestReport()).toContain('kept:        1');
  });

  it('leaves an overlapping change out of the file and writes only the framework diff to a patch', () => {
    setup('a\nb LOCAL\nc\n', 'a\nb\nc\n', 'a\nb NEW\nc\n');
    update();
    expect(local()).toBe('a\nb LOCAL\nc\n');
    expect(fs.existsSync(path.join(consumerDir, `${FILE}.new`))).toBe(false);
    expect(latestReport()).toContain('conflicts:   1');

    const patch = fs.readFileSync(path.join(consumerDir, 'dump/UPDATE_0.5.0_to_0.6.0.patch'), 'utf8');
    expect(patch).toContain(`--- a/${FILE}`);
    expect(patch).toContain(`+++ b/${FILE}`);
    expect(patch).toContain('-b\n+b NEW\n');
    expect(patch).not.toContain('LOCAL');
    //? A real patch: it turns the base render into the new one.
    const applied = spawnSync('git', ['apply', '-'], { cwd: baseDir, input: patch, encoding: 'utf8' });
    expect(applied.status, applied.stderr).toBe(0);
    expect(fs.readFileSync(path.join(baseDir, FILE), 'utf8')).toBe('a\nb NEW\nc\n');
  });

  it('overwrites a file that equals the base render, even when the recorded hash is older', () => {
    setup('template v1\n', 'template v1\n', 'template v2\n');
    update();
    expect(local()).toBe('template v2\n');
  });
});

describe.each(['framework', 'app'] as const)('app-owned CI/Docker/testAll files (%s scope)', (scope) => {
  it('never adds, overwrites, merges, sidecars, or creates .removed markers for them', () => {
    const appOwnedPaths = [
      '.github/workflows/ci.yml',
      '.gitlab-ci.yml',
      'Dockerfile',
      'docker/start.sh',
      'compose.yaml',
      'compose.yml',
      '.dockerignore',
      '.env.docker_template',
      'scripts/bundleServer.mjs',
      'scripts/testAll.ts',
    ];
    //? Consumer keeps custom Dockerfile + scripts/bundleServer.mjs + scripts/testAll.ts + compose.yml (and
    //? deleted compose.yaml / .gitlab-ci.yml). Legacy manifest tracked all of them.
    write(consumerDir, 'Dockerfile', 'FROM custom:1\n');
    write(consumerDir, 'scripts/bundleServer.mjs', '// custom bundler\n');
    write(consumerDir, 'scripts/testAll.ts', '// custom test runner\n');
    write(consumerDir, 'compose.yml', 'services: { own: {} }\n');
    manifestFor(
      consumerDir,
      Object.fromEntries(appOwnedPaths.map((file) => [file, 'old shipped\n'])),
      { luckystackVersion: '0.20.0' },
    );
    //? Fresh render has updated versions of most, and dropped compose.yml.
    for (const file of appOwnedPaths.filter((p) => p !== 'compose.yml')) {
      write(freshDir, file, 'new shipped\n');
    }
    manifestFor(
      freshDir,
      Object.fromEntries(appOwnedPaths.filter((p) => p !== 'compose.yml').map((file) => [file, 'new shipped\n'])),
      { luckystackVersion: '0.21.0' },
    );

    const res = runUpdate(project(), {
      scope,
      cliVersion: '0.21.0',
      renderFreshScaffold: freshOnly('0.21.0'),
    });
    expect(res.ok).toBe(true);

    //? Existing custom files untouched, deleted files NOT re-added, no .new / .removed markers
    expect(fs.readFileSync(path.join(consumerDir, 'Dockerfile'), 'utf8')).toBe('FROM custom:1\n');
    expect(fs.readFileSync(path.join(consumerDir, 'scripts/bundleServer.mjs'), 'utf8')).toBe('// custom bundler\n');
    expect(fs.readFileSync(path.join(consumerDir, 'scripts/testAll.ts'), 'utf8')).toBe('// custom test runner\n');
    expect(fs.readFileSync(path.join(consumerDir, 'compose.yml'), 'utf8')).toBe('services: { own: {} }\n');
    expect(fs.existsSync(path.join(consumerDir, 'compose.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(consumerDir, '.gitlab-ci.yml'))).toBe(false);
    for (const file of appOwnedPaths) {
      expect(fs.existsSync(path.join(consumerDir, `${file}.new`)), `${file}.new`).toBe(false);
      expect(fs.existsSync(path.join(consumerDir, `${file}.removed`)), `${file}.removed`).toBe(false);
    }
    //? Legacy entries pruned from the manifest
    expect(readScaffoldManifest(consumerDir)?.files).toEqual([]);
  });
});

describe('package.json change reporting', () => {
  let baseDir: string;
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-upd-pkg-base-'));
  });
  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  const latestReport = (): string => {
    const dumpDir = path.join(consumerDir, 'dump');
    const reports = fs.readdirSync(dumpDir)
      .filter((f) => f.startsWith('UPDATE_') && f.endsWith('.log'))
      .map((f) => path.join(dumpDir, f))
      .toSorted((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
    return fs.readFileSync(String(reports.at(-1)), 'utf8');
  };

  it('reports changed, new, and dropped entries using base + fresh renders and skips @luckystack/* caret bumps', () => {
    const appPkg = {
      name: 'app',
      scripts: {
        'scaffold:page': 'node scripts/scaffoldPage.mjs',
        'scaffold:test': 'node scripts/scaffoldRouteTest.mjs --custom',
        legacy: 'node scripts/legacy.mjs',
      },
      dependencies: {
        '@luckystack/core': '^0.20.0',
        zod: '^3.24.0',
      },
      devDependencies: {
        '@luckystack/devkit': '^0.20.0',
        prettier: '^3.0.0',
      },
    };
    const basePkg = {
      name: 'app',
      scripts: {
        'scaffold:page': 'node scripts/scaffoldPage.mjs',
        'scaffold:test': 'node scripts/scaffoldRouteTest.mjs',
        legacy: 'node scripts/legacy.mjs',
      },
      dependencies: {
        '@luckystack/core': '^0.20.0',
        zod: '^3.24.0',
      },
      devDependencies: {
        '@luckystack/devkit': '^0.20.0',
        prettier: '^3.0.0',
      },
    };
    const freshPkg = {
      name: 'app',
      scripts: {
        'scaffold:page': 'luckystack-devkit scaffold-page',
        'scaffold:test': 'luckystack-devkit scaffold-test',
        'check:new': 'luckystack-devkit check',
      },
      dependencies: {
        '@luckystack/core': '^0.21.0',
        '@luckystack/new-pkg': '^0.21.0',
        zod: '^4.0.0',
      },
      devDependencies: {
        '@luckystack/devkit': '^0.21.0',
      },
    };

    write(consumerDir, 'package.json', JSON.stringify(appPkg, null, 2));
    write(baseDir, 'package.json', JSON.stringify(basePkg, null, 2));
    write(freshDir, 'package.json', JSON.stringify(freshPkg, null, 2));
    manifestFor(consumerDir, {}, { luckystackVersion: '0.20.0' });
    manifestFor(baseDir, {}, { luckystackVersion: '0.20.0' });
    manifestFor(freshDir, {}, { luckystackVersion: '0.21.0' });

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });

    const result = runUpdate(project(), {
      cliVersion: '0.21.0',
      renderFreshScaffold: ({ cliVersion }) => {
        if (cliVersion === '0.20.0') return { projectDir: baseDir, cleanup: () => undefined };
        if (cliVersion === '0.21.0') return { projectDir: freshDir, cleanup: () => undefined };
        return null;
      },
    });
    expect(result.ok).toBe(true);

    //? package.json itself is NEVER modified by update
    expect(JSON.parse(fs.readFileSync(path.join(consumerDir, 'package.json'), 'utf8'))).toEqual(appPkg);

    const report = latestReport();
    //? Changed script matching old value -> replace it
    expect(report).toContain('scaffold:page:');
    expect(report).toContain('old: "node scripts/scaffoldPage.mjs"');
    expect(report).toContain('new: "luckystack-devkit scaffold-page"');
    expect(report).toContain('still has old value — replace it');
    //? Changed script customized by app -> review it
    expect(report).toContain('scaffold:test:');
    expect(report).toContain('has your own value ("node scripts/scaffoldRouteTest.mjs --custom") — review it');
    //? New & dropped keys across scripts, dependencies, devDependencies
    expect(report).toContain('check:new (new):');
    expect(report).toContain('legacy (dropped):');
    expect(report).toContain('@luckystack/new-pkg (new):');
    expect(report).toContain('zod:');
    expect(report).toContain('prettier (dropped):');
    //? `@luckystack/*` caret version bumps MUST NOT be reported
    expect(report).not.toContain('@luckystack/core');
    expect(report).not.toContain('@luckystack/devkit');

    //? Console summary lists sections and keys
    const consoleOut = logs.join('\n');
    expect(consoleOut).toContain('package.json changes');
    expect(consoleOut).toContain('scaffold:page');
    expect(consoleOut).toContain('prettier');
    expect(consoleOut).not.toContain('@luckystack/core');
  });

  it('without a base render, flags app scripts referencing removed framework scripts', () => {
    const appPkg = {
      name: 'app',
      scripts: {
        'scaffold:page': 'node scripts/scaffoldPage.mjs',
        test: 'tsx --tsconfig tsconfig.server.json scripts/testAll.ts',
        'my:seed': 'node scripts/mySeed.mjs',
      },
    };
    const freshPkg = {
      name: 'app',
      scripts: {
        'scaffold:page': 'luckystack-devkit scaffold-page',
        test: 'tsx --tsconfig tsconfig.server.json scripts/testAll.ts',
      },
    };
    write(consumerDir, 'package.json', JSON.stringify(appPkg, null, 2));
    write(freshDir, 'package.json', JSON.stringify(freshPkg, null, 2));
    //? `scripts/testAll.ts` exists on disk in freshDir (delivered once, omitted from manifest).
    write(freshDir, 'scripts/testAll.ts', 'export {};\n');
    manifestFor(consumerDir, { 'scripts/scaffoldPage.mjs': 'old\n' }, { luckystackVersion: '0.20.0' });
    manifestFor(freshDir, {}, { luckystackVersion: '0.21.0' });

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });

    const result = runUpdate(project(), {
      cliVersion: '0.21.0',
      renderFreshScaffold: freshOnly('0.21.0'),
    });
    expect(result.ok).toBe(true);

    const report = latestReport();
    expect(report).toContain('scaffold:page:');
    expect(report).toContain('scripts/scaffoldPage.mjs');
    expect(report).toContain('luckystack-devkit scaffold-page');
    //? App-owned `scripts/testAll.ts` (still delivered) and custom `scripts/mySeed.mjs` are NOT flagged
    expect(report).not.toContain('scripts/testAll.ts');
    expect(report).not.toContain('my:seed');
    expect(logs.join('\n')).toContain('scaffold:page');
  });
});
