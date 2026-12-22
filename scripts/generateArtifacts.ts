import { tryCatchSync } from "@luckystack/core";
import { generateTypeMapFile } from "@luckystack/devkit";

//? Type maps and server request maps in one process. Both read the route types
//? through a TypeScript Program, and building that Program is most of the work,
//? so the second step reads from the Program the first one leaves behind.
const [error] = tryCatchSync(() => { generateTypeMapFile({ keepProgram: true }); });
if (error) {
  console.error('[TypeMapGenerator] Generation failed:', error);
  process.exit(1);
}

//? Importing the script runs it, with this process's preset arguments. It ends
//? the process itself, which also stops the compiler.
await import("./generateServerRequests");
