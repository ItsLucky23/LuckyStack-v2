//? `luckystack-devkit generate-type-maps` — generate API/sync TypeScript maps,
//? runtime Zod schemas, OpenAPI-style docs, and extraction diagnostics.

import { tryCatchSync } from '@luckystack/core';
import { generateTypeMapFile, type GenerateTypeMapOptions } from '../typeMapGenerator';

const USAGE = `Usage: luckystack-devkit generate-type-maps

Generate src/_sockets/apiTypes.generated.ts, apiInputSchemas.generated.ts,
apiDocs.generated.json and apiTypeDiagnostics.generated.json.`;

export const runGenerateTypeMaps = (
  args: readonly string[] = [],
  options?: GenerateTypeMapOptions,
): number => {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }

  const [error] = tryCatchSync(() => {
    generateTypeMapFile(options);
  });
  if (error) {
    console.error('[TypeMapGenerator] Generation failed:', error);
    return 1;
  }
  return 0;
};
