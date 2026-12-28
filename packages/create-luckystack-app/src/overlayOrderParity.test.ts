//? Guards the monorepo bundler's workspace alias ordering: esbuild aliases
//? match package subpaths too, so explicit subpath aliases must stay before
//? `@luckystack/core`.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('repo bundleServer workspace aliases', () => {
  it('resolves @luckystack/core subpaths before the broad core barrel alias', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts/bundleServer.mjs'), 'utf8');
    const configAlias = source.indexOf("'@luckystack/core/config': path.join(root, 'packages/core/src/config.ts')");
    const testFilesAlias = source.indexOf("'@luckystack/core/test-files': path.join(root, 'packages/core/src/testFileConvention.ts')");
    const barrelAlias = source.indexOf("'@luckystack/core': path.join(root, 'packages/core/src/index.ts')");

    expect(configAlias, 'the config subpath would be swallowed by the core barrel alias').toBeGreaterThanOrEqual(0);
    expect(testFilesAlias, 'the test-files subpath would be swallowed by the core barrel alias').toBeGreaterThanOrEqual(0);
    expect(barrelAlias).toBeGreaterThan(configAlias);
    expect(barrelAlias).toBeGreaterThan(testFilesAlias);
  });
});
