//? Review 1 finding 7: the `--auth=none` scaffold strips the /login guard from
//? the generators for new pages (finding 098), but `manage` → Auth: none left
//? it in place. The CLI mirrors the scaffolder's edits; this pins them to the
//? scaffolder's output on the real template so the two cannot drift.

import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pruneAuthNone } from '../../../create-luckystack-app/src/index';
import { GUARDLESS_GENERATORS, restoreGeneratorLoginGuards, stripGeneratorLoginGuards, unmatchedGuardedGenerators } from './guardlessGenerators';

const TEMPLATE = path.resolve(import.meta.dirname, '..', '..', '..', 'create-luckystack-app', 'template');
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

//? A project tree as the scaffolder lays it out (`_dot_luckystack` → `.luckystack`).
const copyTemplate = (): string => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-guardless-'));
  created.push(target);
  fs.cpSync(TEMPLATE, target, { recursive: true });
  fs.renameSync(path.join(target, '_dot_luckystack'), path.join(target, '.luckystack'));
  return target;
};

//? Pre-0.21 scaffoldPage.mjs snippet used to verify legacy apps that still ship
//? `scripts/scaffoldPage.mjs` keep working with strip + restore.
const LEGACY_SCAFFOLD_PAGE_MJS = `const PAGE_DASHBOARD_TEMPLATE = \`//? Dashboard page template — wrapped in the \\\`'home'\\\` template.
//? Includes a login-required middleware as a sane default — adjust the role
//? check or remove the middleware if this page is public.

import type { PageMiddleware } from '@luckystack/core/client';
//@ts-ignore Relative import: '{{REL_PATH}}' is replaced at scaffold time.
import type { SessionLayout } from '{{REL_PATH}}config';

export const template = 'home';

//? Default: require login. Customize for role checks
//? (e.g. \\\`if (!session.admin) return undefined;\\\` to bounce non-admins back).
export const middleware: PageMiddleware<SessionLayout> = ({ session }) => {
  if (!session) return { success: false, redirect: '/login' };
  return { success: true };
};

export default function Page() { return null; }
\`;
`;

const CURRENT_GENERATORS = GUARDLESS_GENERATORS.filter(({ rel }) => rel !== 'scripts/scaffoldPage.mjs');

describe('stripGeneratorLoginGuards', () => {
  it('leaves the same generators as the --auth=none scaffold', () => {
    const scaffolded = copyTemplate();
    pruneAuthNone(scaffolded);
    const managed = copyTemplate();

    expect(unmatchedGuardedGenerators(managed)).toEqual([]);
    expect(stripGeneratorLoginGuards(managed)).toEqual([]);
    for (const { rel } of CURRENT_GENERATORS) {
      expect(fs.readFileSync(path.join(managed, rel), 'utf8'), rel).toBe(fs.readFileSync(path.join(scaffolded, rel), 'utf8'));
    }
    //? A second run finds nothing left to strip and reports nothing.
    expect(stripGeneratorLoginGuards(managed)).toEqual([]);
  });

  it('leaves an edited generator alone and reports it', () => {
    const managed = copyTemplate();
    const rel = '.luckystack/templates/page_dashboard.template.tsx';
    const file = path.join(managed, rel);
    const edited = fs.readFileSync(file, 'utf8').replace('//? Default: require login.', '//? Our team default: require login.');
    fs.writeFileSync(file, edited);

    expect(unmatchedGuardedGenerators(managed)).toEqual([rel]);
    expect(stripGeneratorLoginGuards(managed)).toEqual([rel]);
    expect(fs.readFileSync(file, 'utf8')).toBe(edited);
  });

  it('still strips and restores a pre-0.21 scripts/scaffoldPage.mjs when present', () => {
    const legacy = copyTemplate();
    const rel = 'scripts/scaffoldPage.mjs';
    const file = path.join(legacy, rel);
    fs.writeFileSync(file, LEGACY_SCAFFOLD_PAGE_MJS);

    expect(stripGeneratorLoginGuards(legacy)).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/^\s*if \(!session\) return \{ success: false, redirect: '\/login' \};/m);

    expect(restoreGeneratorLoginGuards(legacy)).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe(LEGACY_SCAFFOLD_PAGE_MJS);
  });
});

//? Review 2 T2: `add login` after an `--auth=none` scaffold left the generators
//? guardless, so new admin/dashboard/settings pages skipped the login check.
describe('restoreGeneratorLoginGuards', () => {
  it('turns the --auth=none generators back into the credentials ones', () => {
    const scaffolded = copyTemplate();
    pruneAuthNone(scaffolded);
    const credentials = copyTemplate();

    expect(restoreGeneratorLoginGuards(scaffolded)).toEqual([]);
    for (const { rel } of CURRENT_GENERATORS) {
      expect(fs.readFileSync(path.join(scaffolded, rel), 'utf8'), rel).toBe(fs.readFileSync(path.join(credentials, rel), 'utf8'));
    }
    //? Already guarded: a second run changes and reports nothing.
    expect(restoreGeneratorLoginGuards(scaffolded)).toEqual([]);
    expect(restoreGeneratorLoginGuards(credentials)).toEqual([]);
  });

  it('leaves an edited guardless generator alone and reports it', () => {
    const scaffolded = copyTemplate();
    pruneAuthNone(scaffolded);
    const rel = '.luckystack/templates/page_dashboard.template.tsx';
    const file = path.join(scaffolded, rel);
    const edited = fs.readFileSync(file, 'utf8').replace('so the page is public', 'so our pages are public');
    fs.writeFileSync(file, edited);

    expect(restoreGeneratorLoginGuards(scaffolded)).toEqual([rel]);
    expect(fs.readFileSync(file, 'utf8')).toBe(edited);
  });
});
