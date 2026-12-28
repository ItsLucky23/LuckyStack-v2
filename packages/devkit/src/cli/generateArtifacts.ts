//? `luckystack-devkit generate-artifacts [preset...]` — type maps and server
//? request maps in one process. Both read the route types through a TypeScript
//? Program, and building that Program is most of the work, so the second step
//? reads from the Program the first one leaves behind (`keepProgram: true`).

import { runGenerateTypeMaps } from './generateTypeMaps';
import { runGenerateServerRequests } from './generateServerRequests';

const USAGE = `Usage: luckystack-devkit generate-artifacts [preset...]

Generate API/sync type maps and production server request maps in one pass
sharing a single TypeScript Program.`;

export const runGenerateArtifacts = async (args: readonly string[] = []): Promise<number> => {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }

  const typeMapExit = runGenerateTypeMaps([], { keepProgram: true });
  if (typeMapExit !== 0) return typeMapExit;

  return runGenerateServerRequests(args);
};
