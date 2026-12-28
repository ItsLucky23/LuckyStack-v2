//? Production server bundle (app-owned — delivered once by the scaffolder).
//? Pass `define` (build stamps), `external` (extra externals), or `entries`
//? (extra server bundles), or add pre/post steps around this call.
import { bundleServer } from '@luckystack/devkit/bundle';

bundleServer().catch((error) => {
  console.error('Server bundle failed:', error);
  process.exit(1);
});
