import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { SyncTransport } from 'typescript-7-api/sync/transport';

//? TypeScript's own connection to its compiler process reads the pipe
//? descriptors from `child.stdout._handle.fd`, a private Node field that Bun
//? does not have, so every request failed under Bun on Linux and macOS. Bun does
//? document descriptors for EXTRA stdio pipes (3 and up). This transport uses
//? those, through the `transport` option TypeScript offers for this purpose.
//?
//? The message format is the compiler's own: [type, method, payload] as a
//? MessagePack array. TypeScript does not version it, so it is only safe next to
//? the exact version pin in package.json; bunTransport.test.ts runs it against
//? the installed compiler.

const REQUEST = 1;
const RESPONSE = 4;
const ERROR = 5;

const FIXARRAY3 = 0x93;
const BIN8 = 0xC4;
const BIN16 = 0xC5;
const BIN32 = 0xC6;

const READ_AHEAD_BYTES = 65_536;
//? Bun's pipes are non-blocking. A request usually takes well under a
//? millisecond, so a longer sleep would dominate a run of thousands of them.
const RETRY_DELAY_MS = 0.05;

interface BunSubprocess {
  readonly stdio: readonly unknown[];
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  kill: () => void;
  unref: () => void;
}

interface BunRuntime {
  spawn: (command: string[], options: { stdio: string[] }) => BunSubprocess;
}

const getBunRuntime = (): BunRuntime | undefined => (globalThis as { Bun?: BunRuntime }).Bun;

//? On Windows TypeScript connects over a named pipe, without the private field.
export const needsBunTransport = (): boolean => getBunRuntime() !== undefined && process.platform !== 'win32';

const resolveCompilerPath = (): string => {
  const ownRequire = createRequire(import.meta.url);
  const apiRequire = createRequire(ownRequire.resolve('typescript-7-api/package.json'));
  const platformPackage = `@typescript/typescript-${process.platform}-${process.arch}`;
  return path.join(path.dirname(apiRequire.resolve(`${platformPackage}/package.json`)), 'lib', 'tsc');
};

const isCaseSensitiveFileSystem = (existingFile: string): boolean => {
  const swapped = existingFile.replaceAll(/[a-z]/gi, (char) => (char === char.toUpperCase() ? char.toLowerCase() : char.toUpperCase()));
  return !fs.existsSync(swapped);
};

const encodeBinary = (data: Uint8Array): Buffer => {
  let header: Buffer;
  if (data.length < 0x1_00) {
    header = Buffer.from([BIN8, data.length]);
  } else if (data.length < 0x1_00_00) {
    header = Buffer.alloc(3);
    header.writeUInt8(BIN16, 0);
    header.writeUInt16BE(data.length, 1);
  } else {
    header = Buffer.alloc(5);
    header.writeUInt8(BIN32, 0);
    header.writeUInt32BE(data.length, 1);
  }
  return Buffer.concat([header, data]);
};

const retryCell = new Int32Array(new SharedArrayBuffer(4));

const retryWhileBusy = (operation: () => number): number => {
  for (;;) {
    try {
      return operation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EAGAIN' && code !== 'EWOULDBLOCK') throw error;
      Atomics.wait(retryCell, 0, 0, RETRY_DELAY_MS);
    }
  }
};

class BunTransport implements SyncTransport {
  lastBytesSent = 0;
  lastBytesReceived = 0;
  private readonly child: BunSubprocess;
  private readonly writeFd: number;
  private readonly readFd: number;
  private readonly readAhead = Buffer.alloc(READ_AHEAD_BYTES);
  private position = 0;
  private available = 0;
  private closed = false;

  constructor(bun: BunRuntime, cwd: string) {
    const compiler = resolveCompilerPath();
    const compilerArgs = ['--api', '--cwd', cwd, `--useCaseSensitiveFileNames=${String(isCaseSensitiveFileSystem(compiler))}`];
    //? The compiler only talks over stdin/stdout, so `sh` moves the two extra
    //? pipes there and is then replaced by the compiler (`exec`). Paths are
    //? arguments, never part of the script text.
    this.child = bun.spawn(
      ['sh', '-c', 'exec "$0" "$@" <&3 >&4 3<&- 4>&-', compiler, ...compilerArgs],
      { stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'] },
    );
    const writeFd = this.child.stdio[3];
    const readFd = this.child.stdio[4];
    if (typeof writeFd !== 'number' || typeof readFd !== 'number') {
      this.child.kill();
      throw new TypeError('[TypeProgram] Bun did not expose the pipes to the TypeScript compiler; run the command with Node instead');
    }
    this.writeFd = writeFd;
    this.readFd = readFd;
    this.child.unref();
  }

  requestSync(method: string, payload: string): string {
    return this.request(method, Buffer.from(payload)).toString('utf8');
  }

  requestBinarySync(method: string, payload: Uint8Array): Uint8Array {
    return this.request(method, payload);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.child.kill();
  }

  private request(method: string, payload: Uint8Array): Buffer {
    if (this.closed) throw new Error('[TypeProgram] The TypeScript compiler connection is closed');
    this.write(Buffer.concat([Buffer.from([FIXARRAY3, REQUEST]), encodeBinary(Buffer.from(method)), encodeBinary(payload)]));

    const marker = this.readByte();
    if (marker !== FIXARRAY3) throw new Error(`[TypeProgram] Unexpected reply from the TypeScript compiler: 0x${marker.toString(16)}`);
    const type = this.readByte();
    const replyMethod = this.readBinary().toString('utf8');
    const reply = this.readBinary();
    this.lastBytesSent = payload.length;
    this.lastBytesReceived = reply.length;

    if (replyMethod !== method) throw new Error(`[TypeProgram] The TypeScript compiler answered "${replyMethod}" to "${method}"`);
    if (type === ERROR) throw new Error(reply.toString('utf8'));
    if (type !== RESPONSE) throw new Error(`[TypeProgram] Unexpected message type from the TypeScript compiler: ${String(type)}`);
    return reply;
  }

  private write(data: Buffer): void {
    let written = 0;
    while (written < data.length) {
      written += retryWhileBusy(() => fs.writeSync(this.writeFd, data, written, data.length - written));
    }
  }

  private fill(target: Buffer, offset: number): number {
    const count = retryWhileBusy(() => fs.readSync(this.readFd, target, offset, target.length - offset, null));
    if (count === 0) {
      const reason = this.child.signalCode ?? this.child.exitCode ?? 'unknown reason';
      throw new Error(`[TypeProgram] The TypeScript compiler stopped (${String(reason)})`);
    }
    return count;
  }

  private readByte(): number {
    return this.read(1).readUInt8(0);
  }

  private readBinary(): Buffer {
    const marker = this.readByte();
    switch (marker) {
      case BIN8: {
        return this.read(this.readByte());
      }
      case BIN16: {
        return this.read(this.read(2).readUInt16BE(0));
      }
      case BIN32: {
        return this.read(this.read(4).readUInt32BE(0));
      }
      default: {
        throw new Error(`[TypeProgram] Unexpected data from the TypeScript compiler: 0x${marker.toString(16)}`);
      }
    }
  }

  //? The result must own its memory: the API builds views on `buffer.buffer`
  //? with absolute offsets, so a slice of a shared pool would be misread.
  private read(length: number): Buffer {
    const result = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      if (this.position < this.available) {
        const copied = this.readAhead.copy(result, done, this.position, this.available);
        this.position += copied;
        done += copied;
      } else if (length - done >= READ_AHEAD_BYTES) {
        done += this.fill(result, done);
      } else {
        this.available = this.fill(this.readAhead, 0);
        this.position = 0;
      }
    }
    return result;
  }
}

export const createBunTransport = (cwd: string): SyncTransport => {
  const bun = getBunRuntime();
  if (!bun) throw new Error('[TypeProgram] The Bun transport needs the Bun runtime');
  return new BunTransport(bun, cwd);
};
