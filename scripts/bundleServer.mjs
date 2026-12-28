import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleServer } from '@luckystack/devkit/bundle';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const monorepoAliases = {
  //? esbuild aliases match package subpaths too. Keep the explicit `/config`
  //? and `/test-files` entries before the barrel: without them a subpath
  //? becomes `packages/core/src/index.ts/<subpath>` and the production bundle fails.
  '@luckystack/core/config': path.join(root, 'packages/core/src/config.ts'),
  '@luckystack/core/test-files': path.join(root, 'packages/core/src/testFileConvention.ts'),
  '@luckystack/core': path.join(root, 'packages/core/src/index.ts'),
  '@luckystack/login': path.join(root, 'packages/login/src/index.ts'),
  '@luckystack/sync': path.join(root, 'packages/sync/src/index.ts'),
  '@luckystack/error-tracking': path.join(root, 'packages/error-tracking/src/index.ts'),
  '@luckystack/api': path.join(root, 'packages/api/src/index.ts'),
  '@luckystack/presence': path.join(root, 'packages/presence/src/index.ts'),
};

bundleServer({ alias: monorepoAliases }).catch((error) => {
  console.error('Build failed:', error);
  process.exit(1);
});
