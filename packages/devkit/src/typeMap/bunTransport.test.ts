import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { API } from 'typescript-7-api/sync';
import { needsBunTransport } from './bunTransport';

//? The suite itself runs on Node, so the transport is tested in a real Bun
//? process against the installed compiler: a mock could not notice a changed
//? message format or a Bun version that handles the pipes differently.
const FIXTURE_DIR = path.join(import.meta.dirname, '__fixtures__');
const bunMissing = spawnSync('bun', ['--version']).status !== 0;

interface ProbeResult {
  needed: boolean;
  echoes: boolean[];
  requestError: string;
  files: number;
  closedError: string;
}

const countFilesOnNode = (): number => {
  const api = new API({ cwd: FIXTURE_DIR });
  try {
    const { fileNames, options } = api.parseConfigFile(path.join(FIXTURE_DIR, 'tsconfig.json'));
    const snapshot = api.createSnapshot({ createPrograms: [{ rootFiles: fileNames, compilerOptions: options }] });
    const [program] = snapshot.operation.createdPrograms;
    return program.getProject().program.getSourceFileNames().length;
  } finally {
    api.close();
  }
};

describe('bunTransport', () => {
  it('leaves the connection to TypeScript itself on Node', () => {
    expect(needsBunTransport()).toBe(false);
  });

  //? CI installs Bun, so a missing Bun may only skip this on a local machine.
  it.skipIf(process.platform === 'win32' || (bunMissing && !process.env.CI))('talks to the compiler under Bun', () => {
    const run = spawnSync('bun', [path.join(FIXTURE_DIR, 'bunTransportProbe.ts')], { encoding: 'utf8', timeout: 60_000 });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);

    const result = JSON.parse(run.stdout) as ProbeResult;
    expect(result.needed).toBe(true);
    expect(result.echoes).toEqual([true, true, true, true, true, true]);
    expect(result.requestError).toContain('noSuchMethod');
    expect(result.files).toBeGreaterThan(0);
    expect(result.files).toBe(countFilesOnNode());
    expect(result.closedError).toContain('closed');
  }, 120_000);
});
