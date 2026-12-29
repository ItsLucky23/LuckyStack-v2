//? Runs inside Bun, started by bunTransport.test.ts. Prints one JSON line.
import path from 'node:path';
import { API } from 'typescript-7-api/sync';
import { createBunTransport, needsBunTransport } from '../bunTransport';

const fixtureDir = import.meta.dirname;
const transport = createBunTransport(fixtureDir);

const failure = (run: () => unknown): string => {
  try {
    run();
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

//? Around every length header of the format, and past the 64 KB read buffer.
const echoes = [0, 255, 256, 65_535, 65_536, 300_000].map((length) => {
  const payload = 'é'.repeat(Math.floor(length / 2)) + 'x'.repeat(length % 2);
  return transport.requestSync('echo', payload) === payload;
});
const requestError = failure(() => transport.requestSync('noSuchMethod', '{}'));

const api = new API({ transport });
const { fileNames, options } = api.parseConfigFile(path.join(fixtureDir, 'tsconfig.json'));
const snapshot = api.createSnapshot({ createPrograms: [{ rootFiles: fileNames, compilerOptions: options }] });
const [program] = snapshot.operation.createdPrograms;
const files = program.getProject().program.getSourceFileNames().length;

api.close();
const closedError = failure(() => transport.requestSync('echo', 'x'));

//? A second compiler that is never closed must not keep the process alive.
createBunTransport(fixtureDir).requestSync('echo', 'x');

console.log(JSON.stringify({ needed: needsBunTransport(), echoes, requestError, files, closedError }));
