//? Runs independent commands at the same time inside one thread budget:
//?   luckystack-devkit run-parallel "4:npm run lint" "tsc -b" "vite build"
//? The budget (`threadBudget.ts`) is split by weight (the optional
//? `<n>:` prefix, default 1): give the long CPU-bound jobs more, so the short
//? ones do not hold threads that sit idle after they finish. Each command gets
//? its share through LUCKYSTACK_MAX_THREADS plus the GOMAXPROCS /
//? RAYON_NUM_THREADS caps, so the tools together never ask for more threads
//? than the budget.
//? Output is buffered per command and printed when it finishes, so parallel
//? logs stay readable. Exits non-zero when any command fails; the others still
//? finish, so one run reports every failure.
//?
//? CRITICAL: never import `@luckystack/core` here and never call `process.exit`
//? — returning the exit code lets `devkit.ts` assign `process.exitCode` so
//? buffered output finishes flushing to a slow CI pipe before the process ends.

import { spawn } from 'node:child_process';
import process from 'node:process';

import { getThreadBudget, splitThreads, threadEnv } from '../threadBudget';

interface ParallelTask {
  weight: number;
  command: string;
}

interface TaskResult {
  command: string;
  ok: boolean;
  durationMs: number;
}

const USAGE = 'usage: luckystack-devkit run-parallel "[<weight>:]<command>" ...\n';

const formatSeconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

export const runParallel = async (args: readonly string[]): Promise<number> => {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(USAGE);
    return 0;
  }

  const tasks: ParallelTask[] = args.map((arg) => {
    const match = /^(\d+):(.*)$/s.exec(arg);
    return match
      ? { weight: Math.max(1, Number(match[1])), command: match[2] ?? '' }
      : { weight: 1, command: arg };
  });
  if (tasks.length === 0) {
    process.stderr.write(USAGE);
    return 2;
  }
  const commands = tasks.map((task) => task.command);

  const color = process.stdout.isTTY;
  const paint = (code: string, text: string): string => (color ? `\x1B[${code}m${text}\x1B[0m` : text);

  const budget = getThreadBudget();
  const shares = splitThreads(budget, tasks.map((task) => task.weight));
  process.stdout.write(
    paint('36', `── running ${String(commands.length)} commands in parallel (${String(budget)} threads: ${shares.join(' + ')})\n`),
  );

  const run = (command: string, threads: number): Promise<TaskResult> =>
    new Promise((resolve) => {
      const startedAt = Date.now();
      const chunks: Buffer[] = [];
      const child = spawn(command, {
        shell: true,
        env: { ...threadEnv(threads), FORCE_COLOR: color ? '1' : '0' },
      });
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        const result: TaskResult = { command, ok, durationMs: Date.now() - startedAt };
        const status = ok ? paint('32', 'OK') : paint('31', 'FAILED');
        process.stdout.write(
          `\n${paint('1', `=== ${command} — ${status} (${formatSeconds(result.durationMs)}, ${String(threads)} threads) ===`)}\n`,
        );
        process.stdout.write(Buffer.concat(chunks));
        resolve(result);
      };
      child.on('error', (err) => {
        chunks.push(Buffer.from(`spawn error: ${String(err)}\n`));
        finish(false);
      });
      child.on('close', (code) => { finish(code === 0); });
    });

  const results = await Promise.all(commands.map((command, index) => run(command, shares[index] ?? 1)));
  const failed = results.filter((result) => !result.ok);
  process.stdout.write(
    `\n${failed.length === 0
      ? paint('32', `${String(results.length)}/${String(results.length)} succeeded`)
      : paint('31', `${String(failed.length)} failed: ${failed.map((result) => result.command).join(', ')}`)}\n`,
  );
  //? Caller sets `process.exitCode` instead of calling `process.exit()`, so a
  //? slow pipe (CI) receives the full log including the name of the failed task.
  return failed.length === 0 ? 0 : 1;
};
