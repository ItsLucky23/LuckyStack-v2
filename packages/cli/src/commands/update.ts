//? `luckystack update` — refresh the FRAMEWORK-OWNED files a scaffold copied
//? into this project (docs/luckystack, skills, .claude/commands,
//? generator scripts, shared eslint configs, route templates) from the current
//? framework version. Implements phase 1a of the scaffold-update decision
//? (ADR 0021); the scaffold-manifest (`.luckystack/scaffold.json`, written by
//? create-luckystack-app since 0.4.1) is the baseline it diffs against.
//? Root AGENTS.md and CLAUDE.md belong to the app in both scopes.
//?
//? Semantics (the whole point — NEVER destroy user edits):
//?   - file missing locally            -> ADD (new framework file)
//?   - local hash == manifest hash     -> PRISTINE -> overwrite with new render
//?   - local hash != manifest hash     -> USER-MODIFIED. Compare the framework
//?     with itself: the render of the version the last update used (the base)
//?     against the new render.
//?       - base == new                   -> KEPT: the framework did not change
//?         this file in this version jump, nothing to merge
//?       - otherwise                     -> three-way merge (local, base, new):
//?         a clean merge is written into the file (review with `git diff`); a
//?         conflict writes nothing and lands in a patch file under dump/ with
//?         only the framework's change, for a manual or AI-assisted merge
//?     Without a base render (old version unavailable, no git) the old rule
//?     applies: a `<file>.new` sidecar holding the whole new file.
//?   - no manifest at all (pre-0.4.1 scaffold) -> sidecar-only mode for
//?     everything that differs; nothing is ever overwritten blind.
//?
//? Template source = the scaffolder itself: we run
//? `npx create-luckystack-app@<cli version> <name> --no-prompt --no-install`
//? with the RECORDED choices into a temp dir (files are {{VAR}}-rendered, so
//? only a same-choices re-render produces comparable bytes) and read the fresh
//? scaffold's own manifest for the new hashes. One source of truth, no
//? duplicated template logic. Only files INSIDE the safe surface below are
//? ever touched; user code (src/, functions/, config, prisma) is out of scope
//? by design — that is phase 2 (transitions-driven codemods).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ok, type ConsumerProject, type Result } from '../lib/project';
import { writeDumpLog } from '../lib/scan';
import { frameworkDiff, mergeThreeWay } from '../lib/threeWayMerge';
import {
  diffPackageJsonWithBase,
  diffPackageJsonWithoutBase,
  formatPackageJsonConsoleSummary,
  formatPackageJsonReportLines,
  readPackageJsonFile,
  type PackageJsonChange,
  type PackageJsonShape,
} from '../lib/packageJsonDiff';
import { AUTH_MODES, EMAIL_PROVIDERS, MONITORING_PROVIDERS, OAUTH_PROVIDERS } from '../featureOptions';
import { REGISTRY } from '../registry';

//? Marker written next to a file the framework USED to ship and no longer does.
//?
//? Deliberately NOT a `.new` sidecar: `.new` means "here is the new content of
//? this file, merge it in", and the report says so literally. A `.new` holding
//? prose would be merged INTO the real file by anyone (human or agent)
//? following that instruction — a working script traded for a sentence. A
//? distinct extension makes the two cases impossible to confuse by name alone.
export const REMOVED_MARKER_SUFFIX = '.removed';

export const removedMarkerBody = (relativePath: string, frameworkVersion: string): string => {
  const isScript = relativePath.startsWith('scripts/');
  const firstStep = isScript
    ? [
        `  1. First change the package.json commands that use \`${relativePath}\` (see the`,
        '     update report), then delete it. Also check whether anything else in this',
        `     project still imports, runs, or references \`${relativePath}\` (the`,
        '     pre-commit hook, CI, another module).',
      ]
    : [
        `  1. Check whether anything in this project still imports, runs, or references`,
        `     \`${relativePath}\` (an npm script, the pre-commit hook, another module).`,
      ];
  return [
    `LuckyStack ${frameworkVersion} no longer ships \`${relativePath}\`.`,
    '',
    'THIS IS A REMOVAL MARKER, NOT FILE CONTENT. Never merge it into the file it',
    'sits next to — unlike a `.new` sidecar it carries no replacement content.',
    '',
    'What to do:',
    ...firstStep,
    '  2. Take the finding to the developer with a recommendation — remove it, or',
    '     keep it because <reference> still needs it. Deleting a file is NEVER an',
    '     autonomous action (AGENTS.md): propose, then wait for a yes.',
    '  3. On a yes to remove: delete the file and this marker together. On a no:',
    '     keep the file, delete only this marker — the project now owns it, the',
    '     framework no longer maintains it.',
    '',
    '`luckystack update` never removes a file on its own, and neither should you.',
    'Leaving this marker in place is harmless; it is re-created by the next update',
    'until the file is gone.',
    '',
  ].join('\n');
};

//? Mirrors create-luckystack-app's scaffoldManifest.ts shape (schemaVersion 1).
export interface ScaffoldManifestFileEntry {
  path: string;
  sha256: string;
}
export interface ScaffoldManifest {
  schemaVersion: number;
  luckystackVersion: string;
  createdAt: string;
  updatedAt?: string;
  projectName: string;
  choices: Record<string, unknown>;
  files: ScaffoldManifestFileEntry[];
}

export const MANIFEST_RELATIVE_PATH = '.luckystack/scaffold.json';

//? The bucket-(a) surface: framework-owned, rarely user-edited. Everything else
//? (src/, functions/, shared/, config*, prisma/, package.json, docs/ outside
//? the luckystack snapshot) is deliberately untouchable by this command.
const SAFE_PREFIXES = [
  'docs/luckystack/',
  'skills/',
  '.claude/commands/',
  '.luckystack/templates/',
  'scripts/',
] as const;
const SAFE_FILES = new Set([
  'branch-logs/README.md',
  'eslint.luckystack.config.js',
  'eslint.official.config.js',
  'eval/README.md',
  'eval/scoreEval.mjs',
]);

export const isSafeSurfacePath = (relativePath: string): boolean =>
  !isNeverUpdatedPath(relativePath)
  && (SAFE_FILES.has(relativePath) || SAFE_PREFIXES.some((prefix) => relativePath.startsWith(prefix)));

//? ADR 0025: `--app` scope also updates framework-AUTHORED files under the
//? app tree (src/ UI + routes, functions/, server/, luckystack/, config.ts,
//? tsconfig, …) — the files a plain `npm install` / bucket-B `update` can't
//? reach. Safety comes from two invariants, NOT from a narrow allow-list:
//?   1. Only files present in the FRESH RENDER are ever considered, so a
//?      consumer's own app code (never in the render) is never touched.
//?   2. A user-modified file is NEVER overwritten — it gets a `<file>.new`
//?      sidecar + an AI-merge instruction (same as bucket B).
//? A short deny-list still guards the few files that are too critical / too
//? personal to touch even as a sidecar: the DB schema, real env/secrets, the
//? dependency manifest, app-owned CI/Docker/test-runner files, and the
//? scaffold manifest itself.
export type UpdateScope = 'framework' | 'app';

const ROOT_INSTRUCTIONS = ['AGENTS.md', 'CLAUDE.md'] as const;
const INSTRUCTION_MIGRATION_NOTE =
  'The framework contract now lives in docs/luckystack/AGENTS.md. Root AGENTS.md and CLAUDE.md are app-owned and luckystack update never touches them. Consider replacing any framework sections in your root AGENTS.md with a pointer to docs/luckystack/AGENTS.md.';

//? Delivered once by the scaffolder and owned by the app afterwards (same
//? mechanism as root AGENTS.md, ADR 0092): never added, overwritten, merged,
//? sidecarred, or `.removed`-flagged in either update scope.
const APP_OWNED_AFTER_DELIVERY_EXACT = [
  '.gitlab-ci.yml',
  'Dockerfile',
  'compose.yaml',
  'compose.yml',
  '.dockerignore',
  '.env.docker_template',
  'scripts/bundleServer.mjs',
  'scripts/testAll.ts',
] as const;
const APP_OWNED_AFTER_DELIVERY_PREFIXES = ['.github/', 'docker/'] as const;

const isAppOwnedAfterDelivery = (relativePath: string): boolean =>
  (APP_OWNED_AFTER_DELIVERY_EXACT as readonly string[]).includes(relativePath)
  || APP_OWNED_AFTER_DELIVERY_PREFIXES.some((prefix) => relativePath.startsWith(prefix));

const NEVER_UPDATED_EXACT = new Set<string>([
  ...ROOT_INSTRUCTIONS,
  ...APP_OWNED_AFTER_DELIVERY_EXACT,
  'package.json',
  'package-lock.json',
  '.env',
  '.env.local',
  '.secret-manager-token',
  MANIFEST_RELATIVE_PATH,
]);
const NEVER_UPDATED_PREFIXES = ['prisma/', 'node_modules/', '.git/', ...APP_OWNED_AFTER_DELIVERY_PREFIXES] as const;

const isNeverUpdatedPath = (relativePath: string): boolean =>
  NEVER_UPDATED_EXACT.has(relativePath) || NEVER_UPDATED_PREFIXES.some((prefix) => relativePath.startsWith(prefix));

//? Whether a fresh-render file is in scope for the given update mode.
export const isUpdatablePath = (relativePath: string, scope: UpdateScope): boolean => {
  if (isNeverUpdatedPath(relativePath)) return false;
  if (isSafeSurfacePath(relativePath)) return true; //? bucket B — both scopes
  return scope === 'app'; //? app scope — every other framework-authored file
};

//? ─────────────────────────── consumer opt-out ───────────────────────────
//?
//? A scaffold file a project genuinely does not want. Deleting it is not
//? enough: a file missing locally plans as ADD, so the next update delivers it
//? again — and the project must remember to delete it after every upgrade or
//? silently regain it.
//?
//? The case that forced this: a project with its own `compose.yml` +
//? `docker/images/<name>.Dockerfile` received the scaffold's `compose.yaml` +
//? `Dockerfile`. Different names, so nothing collided and no sidecar was
//? written — but Docker Compose PREFERS `compose.yaml`, so a bare
//? `docker compose up` silently switched stacks. A file that is wrong for a
//? project needs a way to stay gone.
//?
//? Deliberately a `.gitignore`-shaped file rather than a key in
//? `.luckystack/scaffold.json`: that manifest is rewritten from the fresh
//? render on every update, so anything hand-added there is lost. This one is
//? owned by the project, lives in version control, and is obvious in a diff.
export const IGNORE_FILE_NAME = '.luckystackignore';

const normalizeIgnorePattern = (raw: string): string =>
  raw.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '');

//? Reads the patterns, dropping blanks and `#` comments. Missing file = no
//? patterns; an unreadable one is treated the same, because failing an upgrade
//? over an optional opt-out file would be worse than ignoring it.
export const readScaffoldIgnore = (root: string): string[] => {
  const absolute = path.join(root, IGNORE_FILE_NAME);
  if (!fs.existsSync(absolute)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(absolute, 'utf8');
  } catch {
    return [];
  }
  return raw
    .split(/\r?\n/)
    .map((line) => normalizeIgnorePattern(line))
    .filter((line) => line.length > 0 && !line.startsWith('#'));
};

//? `*` stays inside one segment, `**` crosses them, everything else is
//? literal. A trailing `/` (or a bare directory name that the caller wrote as
//? `docs/`) matches the whole subtree.
const ignorePatternToRegExp = (pattern: string): RegExp => {
  const directoryOnly = pattern.endsWith('/');
  const body = directoryOnly ? pattern.slice(0, -1) : pattern;
  let source = '';
  for (let index = 0; index < body.length; index++) {
    //? `noUncheckedIndexedAccess` types a string index as possibly undefined;
    //? the loop bound already rules that out.
    const char = body[index] ?? '';
    if (char === '*') {
      if (body[index + 1] === '*') {
        source += '.*';
        index++;
        continue;
      }
      source += '[^/]*';
      continue;
    }
    source += char.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`);
  }
  //? A directory pattern only matches things BENEATH it; a file pattern
  //? matches the file itself and, if it names a folder, its contents too.
  return new RegExp(directoryOnly ? `^${source}/.*$` : `^${source}(?:/.*)?$`);
};

export const createIgnoreMatcher = (patterns: readonly string[]): ((relativePath: string) => boolean) => {
  if (patterns.length === 0) return () => false;
  const expressions = patterns.map((pattern) => ignorePatternToRegExp(pattern));
  return (relativePath: string) => {
    const normalized = normalizeIgnorePattern(relativePath);
    return expressions.some((expression) => expression.test(normalized));
  };
};

//? Same text-extension heuristic + CRLF normalization as the scaffolder's
//? manifest writer (kept in sync by updateParity.test.ts — the hashes must
//? agree or every file would read as modified). Byte-for-byte the scaffolder's
//? rule, including its case-sensitive extension match: the manifest it wrote
//? is the baseline, so a "better" rule here would only create disagreements.
const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.md', '.css', '.html', '.prisma',
  '.yaml', '.yml', '.sh', '.conf',
]);
export const isTextFile = (filePath: string): boolean => {
  if (TEXT_EXTENSIONS.has(path.extname(filePath))) return true;
  const base = path.basename(filePath);
  return base.startsWith('.') || base === 'Dockerfile';
};

export const hashFileContent = (buffer: Buffer, isText: boolean): string => {
  const bytes = isText
    ? Buffer.from(buffer.toString('utf8').replaceAll('\r\n', '\n'), 'utf8')
    : buffer;
  return crypto.createHash('sha256').update(bytes).digest('hex');
};

const hashFileAt = (absolutePath: string): string =>
  hashFileContent(fs.readFileSync(absolutePath), isTextFile(absolutePath));

export const readScaffoldManifest = (root: string): ScaffoldManifest | null => {
  const manifestPath = path.join(root, MANIFEST_RELATIVE_PATH);
  if (!fs.existsSync(manifestPath)) return null;
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ScaffoldManifest;
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.files)) return null;
  return parsed;
};

//? Recorded choices -> the scaffolder's CLI flags, so the temp re-render uses
//? the exact configuration this project was created with. Unknown/missing KEYS
//? and unknown VALUES fall back to scaffolder defaults. Value validation is a
//? correctness + command-boundary invariant: on Windows these args eventually
//? enter a resolved npx.cmd shim, so a hand-edited manifest must never inject
//? whitespace or cmd metacharacters before the scaffolder can validate it.
const PACKAGE_MANAGER_CHOICES = ['npm', 'bun'] as const;
const ORM_CHOICES = ['prisma', 'drizzle', 'mikro-orm', 'none'] as const;
const DB_CHOICES = ['mongodb', 'postgresql', 'mysql', 'sqlite'] as const;
const AI_BROWSER_CHOICES = ['all', 'agent-browser', 'none'] as const;

const readChoice = <TChoice extends string>(
  choices: Record<string, unknown>,
  key: string,
  allowed: readonly TChoice[],
): TChoice | null => {
  const value = choices[key];
  if (typeof value !== 'string') return null;
  return allowed.find((option) => option === value) ?? null;
};

export const choicesToFlags = (choices: Record<string, unknown>): string[] => {
  const flags: string[] = [];
  //? A manifest written before the --pm axis existed has no `packageManager`
  //? key, so readChoice() returns null and the re-render correctly falls back to
  //? npm. Without this replay a bun project re-renders as npm and sidecar-spams.
  const pm = readChoice(choices, 'packageManager', PACKAGE_MANAGER_CHOICES);
  if (pm) flags.push(`--pm=${pm}`);
  const orm = readChoice(choices, 'orm', ORM_CHOICES);
  if (orm) flags.push(`--orm=${orm}`);
  const db = readChoice(choices, 'dbProvider', DB_CHOICES);
  if (db) flags.push(`--db=${db}`);
  //? orm 'none' + auth is a real project state (`add login` and the manage
  //? wizard both allow it; the auth files are then app-owned), but the
  //? scaffolder hard-rejects `--orm=none --auth=…` with exit 2. Mirror its
  //? normalizeChoices instead: with orm 'none' it renders auth off anyway.
  if (orm !== 'none') {
    const auth = readChoice(choices, 'authMode', AUTH_MODES);
    if (auth) flags.push(`--auth=${auth}`);
    const rawOauth = choices.oauthProviders;
    const oauth = Array.isArray(rawOauth)
      ? OAUTH_PROVIDERS.filter((provider) => rawOauth.includes(provider))
      : [];
    if (oauth.length > 0) flags.push(`--oauth=${oauth.join(',')}`);
  }
  const email = readChoice(choices, 'emailProvider', EMAIL_PROVIDERS);
  if (email) flags.push(`--email=${email}`);
  const monitoring = readChoice(choices, 'monitoringProvider', MONITORING_PROVIDERS);
  if (monitoring) flags.push(`--monitoring=${monitoring}`);
  if (choices.presence === true) flags.push('--presence');
  if (choices.errorTracking === true) flags.push('--error-tracking');
  if (choices.docsUi === true) flags.push('--docs-ui');
  if (choices.secretManager === true) flags.push('--secret-manager');
  if (choices.router === true) flags.push('--router');
  if (choices.cron === true) flags.push('--cron');
  if (choices.aiInstructions === false) flags.push('--no-ai-docs');
  const aiBrowser = readChoice(choices, 'aiBrowserTooling', AI_BROWSER_CHOICES);
  if (aiBrowser) flags.push(`--ai-browser=${aiBrowser}`);
  return flags;
};

export type UpdateAction = 'add' | 'overwrite' | 'merge' | 'sidecar' | 'kept' | 'unchanged' | 'ignored' | 'needsPackage';
//? What applying a plan did. A planned `merge` ends as `merged` (clean, written),
//? `conflict` (patch file) or, without git, `sidecar`.
export type UpdateOutcome = Exclude<UpdateAction, 'merge'> | 'merged' | 'conflict';

export interface UpdatePlanEntry {
  path: string;
  action: UpdateAction;
  freshSha256: string;
  /** For `needsPackage`: the optional package the file imports. */
  requiredPackage?: string;
}

//? Framework files that exist only to import an optional package. The fresh
//? render follows the recorded choices, which a newer scaffolder can widen (0.15:
//? a monitoring backend implies error-tracking), while `package.json` is never
//? touched by `update`. Adding such a file to a project without the package
//? breaks boot and typecheck, so it is held back with an `add` hint instead.
const PACKAGE_GATED_FILES: ReadonlyMap<string, string> = new Map([
  ['functions/sentry.ts', '@luckystack/error-tracking'],
]);

const readDeclaredDependencies = (consumerRoot: string): Set<string> => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(consumerRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
  } catch {
    return new Set();
  }
};

//? `npx luckystack add <id>` for a package, falling back to a plain install.
export const installHintFor = (pkg: string): string => {
  const entry = REGISTRY.find((candidate) => candidate.pkg === pkg);
  return entry ? `npx luckystack add ${entry.id}` : `npm install ${pkg}`;
};

//? A local file that differs from the fresh render. The recorded hash is the
//? render the project last took over unedited; local equal to it (or to the
//? base render) means the project never edited the file. For an edited file
//? the question is only whether the FRAMEWORK changed it, so the base render
//? (the version of the last update) is compared with the new one. Comparing
//? against the recorded hash instead gave a `.new` for every edit on every
//? run, and that hash never moved for an edited file: a consumer with ~100
//? deliberately edited files got ~100 sidecars per update, nearly all holding
//? changes it had merged months before.
//? Without a base for the file, the recorded hash is the best available proof
//? that the framework left it alone; without either, only a sidecar is safe.
const classifyDifferingFile = (
  localHash: string,
  recorded: string | undefined,
  freshHash: string,
  baseHash: string | undefined,
): UpdateAction => {
  if (localHash === recorded || localHash === baseHash) return 'overwrite';
  if (baseHash !== undefined) return baseHash === freshHash ? 'kept' : 'merge';
  if (recorded !== undefined && freshHash === recorded) return 'kept';
  return 'sidecar';
};

export interface UpdatePlan {
  entries: UpdatePlanEntry[];
  manifestPresent: boolean;
}

/**
 * Pure planner: compare the fresh render's safe-surface files against the
 * consumer's current files + the recorded manifest hashes. Never touches disk
 * beyond reads, so it is unit-testable and previewable.
 */
export const planUpdate = (
  consumerRoot: string,
  consumerManifest: ScaffoldManifest | null,
  freshManifest: ScaffoldManifest,
  scope: UpdateScope = 'framework',
  isIgnored: (relativePath: string) => boolean = createIgnoreMatcher(readScaffoldIgnore(consumerRoot)),
  declaredDependencies: ReadonlySet<string> = readDeclaredDependencies(consumerRoot),
  //? The scaffold manifest of the base render (see classifyDifferingFile).
  baseManifest: ScaffoldManifest | null = null,
): UpdatePlan => {
  const recordedHashes = new Map(
    (consumerManifest?.files ?? []).map((entry) => [entry.path, entry.sha256]),
  );
  const baseHashes = new Map((baseManifest?.files ?? []).map((entry) => [entry.path, entry.sha256]));
  const entries: UpdatePlanEntry[] = [];
  for (const fresh of freshManifest.files) {
    if (!isUpdatablePath(fresh.path, scope)) continue;
    //? Opted out by the project. Recorded rather than skipped so the report can
    //? say so — an opt-out that leaves no trace is indistinguishable from the
    //? framework quietly dropping the file.
    if (isIgnored(fresh.path)) {
      entries.push({ path: fresh.path, action: 'ignored', freshSha256: fresh.sha256 });
      continue;
    }
    const localAbsolute = path.join(consumerRoot, fresh.path);
    if (!fs.existsSync(localAbsolute)) {
      const requiredPackage = PACKAGE_GATED_FILES.get(fresh.path);
      if (requiredPackage !== undefined && !declaredDependencies.has(requiredPackage)) {
        entries.push({ path: fresh.path, action: 'needsPackage', freshSha256: fresh.sha256, requiredPackage });
        continue;
      }
      entries.push({ path: fresh.path, action: 'add', freshSha256: fresh.sha256 });
      continue;
    }
    const localHash = hashFileAt(localAbsolute);
    if (localHash === fresh.sha256) {
      entries.push({ path: fresh.path, action: 'unchanged', freshSha256: fresh.sha256 });
      continue;
    }
    const recorded = recordedHashes.get(fresh.path);
    const action = classifyDifferingFile(localHash, recorded, fresh.sha256, baseHashes.get(fresh.path));
    entries.push({ path: fresh.path, action, freshSha256: fresh.sha256 });
  }
  return { entries, manifestPresent: consumerManifest !== null };
};

//? The base render applyUpdate merges against: its directory and version, or
//? why there is none (the report says so, since edited files then fall back
//? to full `.new` sidecars). `null` = not attempted (no manifest).
export type BaseRender = { root: string; version: string } | { root: null; reason: string } | null;

/**
 * Execute a plan: copy adds + pristine overwrites from the fresh render,
 * merge framework changes into edited files, write `.new` sidecars where no
 * merge is possible, refresh the consumer manifest (files we wrote, merged
 * or proved current get their new hash; sidecarred files keep the old
 * baseline), and drop a dump/ report.
 */
export const applyUpdate = (
  project: ConsumerProject,
  plan: UpdatePlan,
  consumerManifest: ScaffoldManifest | null,
  freshRoot: string,
  freshManifest: ScaffoldManifest,
  scope: UpdateScope = 'framework',
  base: BaseRender = null,
): {
  reportPath: string;
  counts: Record<UpdateOutcome, number>;
  instructionsMigrated: boolean;
  packageJsonChanges: PackageJsonChange[];
} => {
  const counts: Record<UpdateOutcome, number> = {
    add: 0, overwrite: 0, merged: 0, conflict: 0, sidecar: 0, kept: 0, unchanged: 0, ignored: 0, needsPackage: 0,
  };
  const sidecars: string[] = [];
  const merged: string[] = [];
  const conflicts: { path: string; diff: string | null }[] = [];
  let mergeUnavailable: string | null = null;
  const heldBack: { path: string; requiredPackage: string }[] = [];
  const added: string[] = [];
  const overwritten: string[] = [];
  const ignored: string[] = [];
  const rebaselined: UpdatePlanEntry[] = [];

  for (const entry of plan.entries) {
    const freshAbsolute = path.join(freshRoot, entry.path);
    const localAbsolute = path.join(project.root, entry.path);
    if (entry.action !== 'merge') counts[entry.action] += 1;
    switch (entry.action) {
      case 'add':
      case 'overwrite': {
        fs.mkdirSync(path.dirname(localAbsolute), { recursive: true });
        fs.copyFileSync(freshAbsolute, localAbsolute);
        rebaselined.push(entry);
        if (entry.action === 'add') added.push(entry.path);
        else overwritten.push(entry.path);
        break;
      }
      case 'merge': {
        const baseAbsolute = base?.root ? path.join(base.root, entry.path) : null;
        const result = baseAbsolute
          ? mergeThreeWay(localAbsolute, baseAbsolute, freshAbsolute)
          : { kind: 'unavailable' as const, reason: 'no base render' };
        if (result.kind === 'unavailable' || baseAbsolute === null) {
          if (result.kind === 'unavailable') mergeUnavailable ??= result.reason;
          counts.sidecar += 1;
          fs.copyFileSync(freshAbsolute, `${localAbsolute}.new`);
          sidecars.push(entry.path);
          break;
        }
        if (result.kind === 'clean') {
          counts.merged += 1;
          fs.writeFileSync(localAbsolute, result.merged);
          merged.push(entry.path);
        } else {
          counts.conflict += 1;
          conflicts.push({ path: entry.path, diff: frameworkDiff(entry.path, baseAbsolute, freshAbsolute) });
        }
        //? The version jump is handled: the next update starts from the new
        //? version, so this change is not offered again (the patch file keeps
        //? an unresolved conflict).
        rebaselined.push(entry);
        break;
      }
      case 'sidecar': {
        fs.copyFileSync(freshAbsolute, `${localAbsolute}.new`);
        sidecars.push(entry.path);
        break;
      }
      case 'kept': {
        //? Nothing written. The baseline moves to the new render: the project's
        //? edit already sits on top of everything the framework shipped so far.
        rebaselined.push(entry);
        break;
      }
      case 'ignored': {
        //? Nothing on disk — not the file, not a sidecar. That IS the opt-out.
        ignored.push(entry.path);
        break;
      }
      case 'needsPackage': {
        //? Not written and not baselined: once the package is added, the next
        //? update plans it as an ordinary add.
        heldBack.push({ path: entry.path, requiredPackage: entry.requiredPackage ?? '' });
        break;
      }
      case 'unchanged': {
        //? Local bytes equal the fresh render, so the file is provably pristine
        //? at the NEW version even when the recorded hash is older (a merged
        //? `.new`, or a CLI edit the render now reproduces). Without this the
        //? stale baseline makes the next release see it as user-modified.
        rebaselined.push(entry);
        break;
      }
    }
  }

  //? Refresh the manifest baseline for what we wrote or proved pristine; never
  //? fabricate a manifest for a stamp-less project (we cannot attest files we
  //? didn't write).
  let instructionsMigrated = false;
  if (consumerManifest) {
    const byPath = new Map(consumerManifest.files.map((entry) => [entry.path, entry]));
    for (const entry of rebaselined) {
      byPath.set(entry.path, { path: entry.path, sha256: entry.freshSha256 });
    }
    for (const file of ROOT_INSTRUCTIONS) {
      if (byPath.delete(file)) instructionsMigrated = true;
    }
    for (const entryPath of byPath.keys()) {
      if (isAppOwnedAfterDelivery(entryPath)) byPath.delete(entryPath);
    }
    const nextManifest: ScaffoldManifest = {
      ...consumerManifest,
      luckystackVersion: freshManifest.luckystackVersion,
      updatedAt: new Date().toISOString(),
      files: [...byPath.values()].toSorted((a, b) => a.path.localeCompare(b.path)),
    };
    fs.writeFileSync(
      path.join(project.root, MANIFEST_RELATIVE_PATH),
      `${JSON.stringify(nextManifest, null, 2)}\n`,
    );
  }

  //? Manifest-recorded safe-surface files the NEW framework version no longer
  //? ships. Deleting is the consumer's call — an update must never remove files
  //? — but silently leaving them reads as "still current". Each one gets a
  //? `<file>.removed` marker beside it (impossible to miss in `git status`,
  //? impossible to confuse with a mergeable `.new`) plus a report entry.
  //?
  //? The manifest keeps the entry for a file we did not write, so an ignored
  //? removal is re-reported on every later update until the file is gone.
  const freshPaths = new Set(freshManifest.files.map((entry) => entry.path));
  const consumerManifestPaths = new Set((consumerManifest?.files ?? []).map((entry) => entry.path));
  const freshPkg = readPackageJsonFile(freshRoot);
  const basePkg = base?.root ? readPackageJsonFile(base.root) : null;
  const appPkg: PackageJsonShape = readPackageJsonFile(project.root) ?? project.pkg;
  const usedBasePackageJson = basePkg !== null && freshPkg !== null;
  let packageJsonChanges: PackageJsonChange[] = [];
  if (freshPkg !== null) {
    packageJsonChanges = basePkg === null
      ? diffPackageJsonWithoutBase({
          appPkg,
          freshPkg,
          freshRoot,
          freshPaths,
          consumerManifestPaths,
        })
      : diffPackageJsonWithBase({ appPkg, basePkg, freshPkg });
  }

  //? An opted-out path is excluded here too: the project has already said it
  //? does not want the framework's opinion on this file, so telling it the
  //? framework stopped shipping one is noise, not news.
  const ignoredPaths = new Set(ignored);
  const noLongerShipped = (consumerManifest?.files ?? [])
    .filter(
      (entry) =>
        isUpdatablePath(entry.path, scope) &&
        !freshPaths.has(entry.path) &&
        !ignoredPaths.has(entry.path) &&
        fs.existsSync(path.join(project.root, entry.path)),
    )
    .map((entry) => entry.path);

  for (const relativePath of noLongerShipped) {
    fs.writeFileSync(
      path.join(project.root, `${relativePath}${REMOVED_MARKER_SUFFIX}`),
      removedMarkerBody(relativePath, freshManifest.luckystackVersion),
    );
  }

  //? Only the framework's own change per file, named after the version jump so
  //? re-running the same jump replaces it instead of piling up copies.
  const fromVersion = consumerManifest?.luckystackVersion ?? 'unknown';
  const patchPath = `dump/UPDATE_${fromVersion}_to_${freshManifest.luckystackVersion}.patch`;
  if (conflicts.length > 0) {
    fs.mkdirSync(path.join(project.root, 'dump'), { recursive: true });
    const patch = conflicts
      .map((conflict) => conflict.diff ?? `# ${conflict.path}: the framework diff could not be produced (git missing?)\n`)
      .join('');
    fs.writeFileSync(path.join(project.root, patchPath), patch);
  }

  const lines: string[] = [
    `luckystack update (${scope} scope) — ${consumerManifest?.luckystackVersion ?? 'unknown (no manifest)'} -> ${freshManifest.luckystackVersion}`,
    '',
    `added:       ${String(counts.add)}`,
    `overwritten: ${String(counts.overwrite)} (pristine — you had not edited these)`,
    `merged:      ${String(counts.merged)} (you edited these; the framework change merged in cleanly)`,
    `conflicts:   ${String(counts.conflict)} (you edited these; the framework change overlaps your edit — see ${patchPath})`,
    `sidecars:    ${String(counts.sidecar)} (user-modified — new version written as <file>.new)`,
    `kept:        ${String(counts.kept)} (you edited these; the framework did not change them, nothing to merge)`,
    `unchanged:   ${String(counts.unchanged)}`,
    `ignored:     ${String(counts.ignored)} (opted out via ${IGNORE_FILE_NAME})`,
    '',
  ];
  if (ignored.length > 0) {
    lines.push(
      `Skipped — this project opted out in ${IGNORE_FILE_NAME}:`,
      ...ignored.map((p) => `  - ${p}`),
      '',
      'Nothing was written for these: no file, no sidecar. Remove the pattern',
      `from ${IGNORE_FILE_NAME} if you want the framework's version back.`,
      '',
    );
  }
  if (heldBack.length > 0) {
    lines.push(
      'Not delivered — each imports a package this project does not have:',
      ...heldBack.map((entry) => `  - ${entry.path} (${entry.requiredPackage}): run \`${installHintFor(entry.requiredPackage)}\``),
      '',
    );
  }
  if (added.length > 0) {
    lines.push(
      'New framework files delivered (did not exist in your project):',
      ...added.map((p) => `  - ${p}`),
      '',
    );
  }
  //? In app scope the overwrites include src/ files — list them so a reviewer
  //? can eyeball what the framework refreshed (each was pristine = unedited).
  if (scope === 'app' && overwritten.length > 0) {
    lines.push(
      'Refreshed to the new framework version (you had not edited these):',
      ...overwritten.map((p) => `  - ${p}`),
      '',
    );
  }
  if (instructionsMigrated) {
    lines.push(INSTRUCTION_MIGRATION_NOTE, '');
  }
  if (packageJsonChanges.length > 0) {
    lines.push(...formatPackageJsonReportLines(packageJsonChanges, usedBasePackageJson));
  }
  if (noLongerShipped.length > 0) {
    lines.push(
      `No longer shipped by this framework version (left in place, each flagged with a \`${REMOVED_MARKER_SUFFIX}\` marker):`,
      ...noLongerShipped.map((p) => `  - ${p}`),
      '',
      'AI cleanup instruction: these files are gone from the framework, not from',
      'your project. For each one, check whether anything here still imports, runs,',
      'or references it (npm scripts, the .githooks/pre-commit hook, other modules).',
      'Then bring the whole list to the developer in ONE batch with a per-file',
      'recommendation — "safe to remove, nothing references it" or "keep, <X> still',
      'uses it" — and WAIT for their decision. Deleting files is never autonomous',
      '(AGENTS.md). On a yes: remove the file together with its',
      `\`${REMOVED_MARKER_SUFFIX}\` marker. On a no: keep the file and delete only the marker;`,
      'the project owns it from now on. Never merge a marker into a file — it holds',
      'no replacement content, and doing so would destroy the file.',
      '',
    );
  }
  if (!plan.manifestPresent) {
    lines.push(
      'NOTE: no .luckystack/scaffold.json manifest was found (project scaffolded',
      'before 0.4.1). Running in sidecar-only mode: nothing was overwritten.',
      '',
    );
  }
  if (base?.root === null) {
    lines.push(
      `NOTE: no base render (${base.reason}), so framework changes could not be`,
      'merged into edited files; those got a full `.new` sidecar instead.',
      '',
    );
  }
  if (mergeUnavailable !== null) {
    lines.push(`NOTE: merging was not possible (${mergeUnavailable}); edited files got a full \`.new\` sidecar instead.`, '');
  }
  if (merged.length > 0) {
    lines.push(
      'Framework changes merged into files you edited (your edits are kept; review',
      'each with `git diff` and run the typecheck — a clean text merge can still break code):',
      ...merged.map((p) => `  - ${p}`),
      '',
    );
  }
  if (conflicts.length > 0) {
    lines.push(
      `Framework changes that overlap your edits — NOT applied, collected in ${patchPath}:`,
      ...conflicts.map((conflict) => `  - ${conflict.path}`),
      '',
      'AI merge instruction: the patch holds only what the framework changed in',
      'this version jump. For each file, carry that change into the file while',
      'preserving the local edits, then review with `git diff`. The next update',
      'starts from the new version and will not offer these changes again.',
      '',
    );
  }
  if (sidecars.length > 0) {
    lines.push(
      'Files needing a merge (you edited these; the new framework version sits',
      'next to each as `<file>.new`):',
      ...sidecars.map((p) => `  - ${p}`),
      '',
      'AI merge instruction: for each file above, merge the changes from',
      '`<file>.new` into `<file>` preserving the user\'s local edits, then delete',
      'the `.new` sidecar. Review with `git diff` before committing.',
      '',
    );
  }
  lines.push('Review everything with `git diff` (or your editor) before committing.');
  const reportPath = writeDumpLog(project.root, 'UPDATE', `${lines.join('\n')}\n`);
  return { reportPath, counts, instructionsMigrated, packageJsonChanges };
};

//? Resolve a command to an absolute path via PATH only (never the CWD) —
//? same defensive pattern as lib/project.ts runNpmInstall.
const resolveCommandPath = (command: string): string | null => {
  const rawPath = process.env.PATH ?? process.env.Path ?? '';
  const dirs = rawPath.split(path.delimiter).filter((d) => d.length > 0);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => e.length > 0)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${command}${ext.toLowerCase()}`);
      if (fs.existsSync(candidate)) return candidate;
      const upper = path.join(dir, `${command}${ext}`);
      if (fs.existsSync(upper)) return upper;
    }
  }
  return null;
};

//? Run the scaffolder into `cwd` with inherited stdio. Windows `.cmd` shims
//? need the cmd.exe `/s /c ""<path>" args"` double-quote pattern (see
//? runNpmInstall in lib/project.ts for the full Bug-H rationale). Every dynamic
//? arg is allowlisted by choicesToFlags + normalizeScaffoldProjectName; keep a
//? final character guard here so future args cannot silently reopen cmd parsing.
const SAFE_WINDOWS_SCAFFOLD_ARG = /^[A-Za-z0-9@./,=+_-]+$/;
export const isSafeWindowsScaffoldArg = (value: string): boolean =>
  SAFE_WINDOWS_SCAFFOLD_ARG.test(value);

//? Returns null on success, else the reason the render failed. The scaffolder's
//? own output is inherited, so the reason points at it rather than guessing:
//? exit 2 is its "invalid choices" exit, which no network fix can cure.
export const describeScaffolderExit = (status: number | null): string | null => {
  if (status === 0) return null;
  if (status === 2) {
    return 'create-luckystack-app rejected the recorded choices in .luckystack/scaffold.json (exit 2) — its message is printed above.';
  }
  return `create-luckystack-app exited with status ${String(status)} — see its output above (often network/registry access).`;
};

const runScaffolderCli = (cwd: string, args: string[]): string | null => {
  const resolved = resolveCommandPath('npx');
  if (!resolved) return 'npx was not found on PATH.';
  const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved);
  if (needsShell) {
    if (!args.every((argument) => isSafeWindowsScaffoldArg(argument))) {
      return 'refused an unsafe scaffold argument before invoking npx.cmd.';
    }
    const comspec = process.env.ComSpec ?? 'cmd.exe';
    const shellResult = spawnSync(comspec, ['/d', '/s', '/c', `""${resolved}" ${args.join(' ')}"`], {
      cwd,
      stdio: 'inherit',
      windowsVerbatimArguments: true,
    });
    return describeScaffolderExit(shellResult.status);
  }
  const result = spawnSync(resolved, args, { cwd, stdio: 'inherit' });
  return describeScaffolderExit(result.status);
};

//? Must stay byte-equivalent to create-luckystack-app's slugify(): the
//? scaffolder writes into `<temp>/<slug>`, never `<temp>/<raw name>`. Besides
//? fixing old projects whose directory contains spaces, this makes the only
//? positional dynamic shell argument a strict `[a-z0-9-]+` token.
export const normalizeScaffoldProjectName = (raw: string): string =>
  raw
    .toLowerCase()
    .trim()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '');

export interface UpdateOptions {
  cliVersion: string;
  /** `'framework'` (default) = framework docs/scripts and related files; `'app'` (--app) also
   *  refreshes framework-authored src/ UI + routes + config (ADR 0025). */
  scope?: UpdateScope;
  /** Injectable for tests/e2e: produce a fresh render dir for the given choices. */
  renderFreshScaffold?: (input: {
    cliVersion: string;
    projectName: string;
    choices: Record<string, unknown>;
  }) => { projectDir: string; cleanup: () => void } | null;
}

//? Exported for reuse by the ORM switcher (`switchOrm.ts`) — same pattern:
//? a fresh scaffold render is the single source of truth for file content.
export const renderScaffoldToTemp: NonNullable<UpdateOptions['renderFreshScaffold']> = ({
  cliVersion,
  projectName,
  choices,
}) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luckystack-update-'));
  const projectSlug = normalizeScaffoldProjectName(projectName);
  if (!projectSlug) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    return null;
  }
  const args = [
    '-y',
    `create-luckystack-app@${cliVersion}`,
    projectSlug,
    '--no-prompt',
    '--no-install',
    ...choicesToFlags(choices),
  ];
  console.log(`\nRendering a fresh scaffold (${args.join(' ')})…`);
  const failure = runScaffolderCli(tempRoot, args);
  const projectDir = path.join(tempRoot, projectSlug);
  if (failure !== null || !fs.existsSync(projectDir)) {
    console.error(`[luckystack] fresh scaffold render failed: ${failure ?? 'the scaffolder wrote no project directory.'}`);
    fs.rmSync(tempRoot, { recursive: true, force: true });
    return null;
  }
  return {
    projectDir,
    cleanup: () => {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
};

//? Version coherence: `update` re-renders at the CLI's own version, so a cli
//? that lags (or leads) the installed @luckystack/* packages silently refreshes
//? docs/scripts of a DIFFERENT framework version. Read-only check, warn-only.
const readInstalledCoreVersion = (root: string): string | null => {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(root, 'node_modules', '@luckystack', 'core', 'package.json'), 'utf8'),
    ) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
};

const noCleanup = (): void => {
  //? Nothing to remove: the base is the fresh render or was never created.
};
interface BaseRenderResult { base: BaseRender; manifest: ScaffoldManifest | null; cleanup: () => void }
const noBase = (reason: string): BaseRenderResult => ({ base: { root: null, reason }, manifest: null, cleanup: noCleanup });

//? A plain release version only: it becomes an npx package spec.
const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

//? The base render: the framework at the version the last update used, with
//? the same recorded choices, so comparing it with the fresh render shows only
//? what the framework changed. The same version needs no second render.
const renderBase = (
  options: UpdateOptions,
  consumerManifest: ScaffoldManifest | null,
  freshRoot: string,
  freshManifest: ScaffoldManifest,
): BaseRenderResult | null => {
  if (!consumerManifest) return null;
  const version = consumerManifest.luckystackVersion;
  if (version === freshManifest.luckystackVersion) {
    return { base: { root: freshRoot, version }, manifest: freshManifest, cleanup: noCleanup };
  }
  if (!RELEASE_VERSION.test(version)) return noBase(`the manifest version ${JSON.stringify(version)} is not a release version`);
  const render = (options.renderFreshScaffold ?? renderScaffoldToTemp)({
    cliVersion: version,
    projectName: consumerManifest.projectName,
    choices: consumerManifest.choices,
  });
  if (!render) return noBase(`create-luckystack-app@${version} could not be rendered`);
  const manifest = readScaffoldManifest(render.projectDir);
  if (!manifest) {
    render.cleanup();
    return noBase(`create-luckystack-app@${version} wrote no manifest`);
  }
  return { base: { root: render.projectDir, version }, manifest, cleanup: render.cleanup };
};

export const runUpdate = (project: ConsumerProject, options: UpdateOptions): Result<void> => {
  const scope: UpdateScope = options.scope ?? 'framework';
  const consumerManifest = readScaffoldManifest(project.root);

  const installedCoreVersion = readInstalledCoreVersion(project.root);
  if (installedCoreVersion !== null && installedCoreVersion !== options.cliVersion) {
    console.warn(
      `⚠ version mismatch: @luckystack/cli is ${options.cliVersion} but the installed @luckystack/core is ` +
        `${installedCoreVersion}. \`update\` refreshes files at the CLI's version — bump your @luckystack/* ` +
        'dependencies (including the @luckystack/cli devDependency) to the same version first, run ' +
        '`npm install`, then re-run `npx luckystack update`.',
    );
  }
  if (!consumerManifest) {
    console.log(
      'No .luckystack/scaffold.json found (scaffolded before 0.4.1) — running in\n' +
        'sidecar-only mode: differing files get a `.new` twin, nothing is overwritten.',
    );
  }

  //? Without a manifest we have no recorded choices — render with defaults;
  //? the sidecar-only mode above keeps that safe (worst case: a `.new` twin
  //? renders for a surface the project never had).
  const projectName = consumerManifest?.projectName ?? path.basename(project.root);
  const choices = consumerManifest?.choices ?? {};

  const render = (options.renderFreshScaffold ?? renderScaffoldToTemp)({
    cliVersion: options.cliVersion,
    projectName,
    choices,
  });
  if (!render) {
    return {
      ok: false,
      error: new Error(
        `could not render a fresh scaffold via npx create-luckystack-app@${options.cliVersion} — the reason is printed above.`,
      ),
    };
  }
  const freshManifest = readScaffoldManifest(render.projectDir);
  if (!freshManifest) {
    render.cleanup();
    return {
      ok: false,
      error: new Error('the fresh scaffold produced no manifest — scaffolder version too old?'),
    };
  }

  if (scope === 'app') {
    console.log(
      'Running in APP scope (--app): framework-authored src/ UI + routes + config are\n' +
        'refreshed too. Your own app files (never in the fresh render) are untouched, and\n' +
        'framework changes are merged into files you edited — your edits are kept.',
    );
  }

  const baseRender = renderBase(options, consumerManifest, render.projectDir, freshManifest);
  const plan = planUpdate(
    project.root,
    consumerManifest,
    freshManifest,
    scope,
    undefined,
    undefined,
    baseRender?.manifest ?? null,
  );
  const { reportPath, counts, instructionsMigrated, packageJsonChanges } = applyUpdate(
    project,
    plan,
    consumerManifest,
    render.projectDir,
    freshManifest,
    scope,
    baseRender?.base ?? null,
  );
  baseRender?.cleanup();
  render.cleanup();

  console.log(
    `\nUpdate complete (${scope} scope): +${String(counts.add)} added, ${String(counts.overwrite)} refreshed, ` +
      `${String(counts.merged)} merged into your edits, ${String(counts.conflict)} conflicts, ` +
      `${String(counts.sidecar)} \`.new\` sidecars, ${String(counts.kept)} edited but unchanged upstream, ${String(counts.unchanged)} already current.`,
  );
  console.log(`Report: ${reportPath}`);
  for (const line of formatPackageJsonConsoleSummary(packageJsonChanges)) {
    console.log(line);
  }
  if (counts.merged + counts.conflict > 0) {
    console.log('Review the merged files with git diff and run the typecheck; carry the conflicts over from the patch named in the report.');
  }
  if (counts.sidecar > 0) {
    console.log('Merge the listed `.new` sidecars (an AI agent can apply the report), then review with git diff.');
  }
  for (const entry of plan.entries) {
    if (entry.action !== 'needsPackage' || entry.requiredPackage === undefined) continue;
    console.log(
      `Not delivered: ${entry.path} imports ${entry.requiredPackage}, which this project does not have. ` +
        `Run \`${installHintFor(entry.requiredPackage)}\` to add both.`,
    );
  }
  if (instructionsMigrated) {
    console.log(INSTRUCTION_MIGRATION_NOTE);
  }
  if (scope === 'framework' && counts.add + counts.overwrite + counts.merged + counts.conflict + counts.sidecar === 0) {
    console.log('Tip: framework-owned docs/scripts are current. Run `npx luckystack update --app` to also refresh the scaffolded src/ UI + routes (e.g. after a feature release).');
  }
  return ok();
};
