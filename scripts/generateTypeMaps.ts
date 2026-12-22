import { tryCatchSync } from "@luckystack/core";
import { generateTypeMapFile } from "@luckystack/devkit";

const [error] = tryCatchSync(() => { generateTypeMapFile(); });
if (error) console.error('[TypeMapGenerator] Generation failed:', error);

// Explicit exit: loading `@luckystack/devkit` transitively loads `@luckystack/core`,
// whose barrel connects to Redis on import. Without an explicit exit the dangling
// ioredis handle keeps the event loop alive and the script hangs.
process.exit(error ? 1 : 0);
