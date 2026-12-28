//? `luckystack-devkit scaffold-page <path>` — creates `src/<path>/page.tsx`
//? using the exact same validation, template rules, consumer overrides, lint
//? header stripping and `{{REL_PATH}}` substitution as the dev template
//? injector (`templateInjector.ts`).

import fs from 'node:fs';
import path from 'node:path';
import { getProjectConfig } from '@luckystack/core';
import { renderPageTemplate } from '../templateInjector';

const USAGE = `Usage: luckystack-devkit scaffold-page <relative-path>
Examples:
  npm run scaffold:page housing/renting       -> src/housing/renting/page.tsx (route: /housing/renting)
  npm run scaffold:page _marketing/landing    -> src/_marketing/landing/page.tsx (route: /landing)
  npm run scaffold:page admin/users/list      -> src/admin/users/list/page.tsx (route: /admin/users/list)

Pages placed directly inside an _<folder> (e.g. _marketing/page.tsx) are
invalid because no URL segment is left after stripping the invisible parent.`;

const isErrnoException = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && 'code' in error;

export interface ScaffoldPageTarget {
  fileName: 'page.tsx' | 'page.jsx';
  folderSegments: string[];
  srcRelativePath: string;
}

export type ParseScaffoldPageArgResult =
  | { ok: true; target: ScaffoldPageTarget }
  | { ok: false; reason: string };

/**
 * Parse and sanitize the `<relative-path>` CLI argument. Rejects `.` and `..`
 * segments, drive prefixes, and empty paths; accepts an optional trailing
 * `page.tsx` or `page.jsx`.
 */
export const parseScaffoldPageArg = (rawArg: string): ParseScaffoldPageArgResult => {
  const trimmed = rawArg.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, reason: `Invalid path "${rawArg}". Provide a relative path under src/.` };
  }

  const normalized = trimmed.replaceAll('\\', '/');
  if (/^[A-Za-z]:/.test(normalized)) {
    return { ok: false, reason: `Invalid path "${rawArg}". Expected a relative path, not an absolute drive path.` };
  }

  const rawSegments = normalized.replace(/^\/+/, '').replace(/\/+$/, '').split('/').filter((segment) => segment.length > 0);
  if (rawSegments.length === 0) {
    return { ok: false, reason: `Invalid path "${rawArg}". Provide at least one folder segment.` };
  }

  for (const segment of rawSegments) {
    if (segment === '.' || segment === '..') {
      return { ok: false, reason: `Invalid path "${rawArg}": "${segment}" segments are not allowed.` };
    }
  }

  const last = rawSegments.at(-1);
  const fileName: 'page.tsx' | 'page.jsx' = last === 'page.jsx' ? 'page.jsx' : 'page.tsx';
  const lastIsPage = last === 'page.tsx' || last === 'page.jsx';
  const folderSegments = lastIsPage ? rawSegments.slice(0, -1) : rawSegments;
  const srcRelativePath = folderSegments.length > 0
    ? `${folderSegments.join('/')}/${fileName}`
    : fileName;

  return { ok: true, target: { fileName, folderSegments, srcRelativePath } };
};

export const runScaffoldPage = async (
  args: readonly string[],
  options: { cwd?: string } = {},
): Promise<number> => {
  const arg = args[0];
  if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    return 0;
  }

  if (!arg) {
    console.error(`[scaffold:page] ${USAGE}`);
    return 2;
  }

  const parsed = parseScaffoldPageArg(arg);
  if (!parsed.ok) {
    console.error(`[scaffold:page] ${parsed.reason}`);
    return 1;
  }

  const projectRoot = path.resolve(options.cwd ?? process.cwd());
  const configuredSrcDir = getProjectConfig().paths.srcDir;
  const srcDir = path.resolve(
    path.isAbsolute(configuredSrcDir) ? configuredSrcDir : path.join(projectRoot, configuredSrcDir),
  );
  const absoluteTargetPath = path.resolve(srcDir, ...parsed.target.folderSegments, parsed.target.fileName);

  //? Belt-and-suspenders containment check in addition to rejecting `.`/`..`.
  if (!absoluteTargetPath.startsWith(srcDir + path.sep)) {
    console.error(`[scaffold:page] Target path escapes ${path.relative(projectRoot, srcDir) || 'src'}: ${arg}`);
    return 1;
  }

  let rendered: Awaited<ReturnType<typeof renderPageTemplate>>;
  try {
    rendered = await renderPageTemplate(absoluteTargetPath, { projectRoot, srcDir });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[scaffold:page] Failed to load template configuration: ${message}`);
    return 1;
  }

  if (!rendered.ok) {
    console.error(`[scaffold:page] Cannot scaffold ${parsed.target.srcRelativePath}: ${rendered.reason}`);
    return 1;
  }

  fs.mkdirSync(path.dirname(absoluteTargetPath), { recursive: true });
  try {
    fs.writeFileSync(absoluteTargetPath, rendered.content, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    const relTarget = path.relative(projectRoot, absoluteTargetPath).replaceAll('\\', '/');
    if (isErrnoException(error) && error.code === 'EEXIST') {
      console.error(
        `[scaffold:page] Page already exists at \`${relTarget}\`. Delete it first if you want to regenerate.`,
      );
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[scaffold:page] Could not write \`${relTarget}\`: ${message}`);
    return 1;
  }

  const relTarget = path.relative(projectRoot, absoluteTargetPath).replaceAll('\\', '/');
  console.log(`[scaffold:page] created ${relTarget}`);
  console.log(`[scaffold:page] route: ${rendered.route} (template: ${rendered.templateKind})`);
  console.log('[scaffold:page] next: open the file, replace the placeholder content, and the dev server will pick it up automatically.');
  return 0;
};
