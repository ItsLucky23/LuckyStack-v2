import { describe, it, expect, vi, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

//? `apiMeta.ts` only needs `inferHttpMethod` + `tryCatchSync` from core, plus
//? `ROOT_DIR` as the compiler process's working directory (tsApi.ts); stub
//? them so the test runs without a core build. `tryCatchSync` mirrors the real
//? `[error, result]` tuple contract the extractors rely on.
vi.mock("@luckystack/core", () => ({
  ROOT_DIR: process.cwd(),
  inferHttpMethod: vi.fn(() => "POST"),
  tryCatchSync: <T>(fn: () => T): [unknown, T | undefined] => {
    try {
      return [null, fn()];
    } catch (error) {
      return [error, undefined];
    }
  },
}));

vi.mock("./tsApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tsApi")>();
  return { ...actual, parseSourceText: vi.fn(actual.parseSourceText) };
});

import { extractAuth, extractDocsMeta, extractHttpMethod, extractRateLimit } from "./apiMeta";
import * as tsApi from "./tsApi";

afterAll(() => {
  tsApi.disposeTsApi();
});

const tmpFiles: string[] = [];

const writeTmp = (source: string): string => {
  const file = path.join(os.tmpdir(), `ls-apimeta-${Math.random().toString(36).slice(2)}.ts`);
  fs.writeFileSync(file, source, "utf8");
  tmpFiles.push(file);
  return file;
};

afterEach(() => {
  while (tmpFiles.length > 0) {
    const file = tmpFiles.pop();
    if (file) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
    }
  }
});

describe("extractAuth — public-by-default (DK-05)", () => {
  it("honors an explicit login: true", () => {
    const file = writeTmp(`export const auth = { login: true };`);
    expect(extractAuth(file)).toEqual({ login: true, hasAdditional: false });
  });

  it("honors an explicit login: false (public route)", () => {
    const file = writeTmp(`export const auth = { login: false };`);
    expect(extractAuth(file)).toEqual({ login: false, hasAdditional: false });
  });

  it("defaults to public when the auth export is missing", () => {
    const file = writeTmp(`export const main = async () => ({ status: 'success' });`);
    expect(extractAuth(file)).toEqual({ login: false, hasAdditional: false });
  });

  it("treats a non-boolean-literal login initializer as public (auth-indeterminate)", () => {
    //? An imported const / ternary can't be statically resolved — it defaults
    //? to public, matching the runtime loader (a route is protected only when
    //? it declares a literal `login: true`).
    const file = writeTmp(
      `import { needsLogin } from './cfg';\nexport const auth = { login: needsLogin };`,
    );
    expect(extractAuth(file)).toEqual({ login: false, hasAdditional: false });
  });

  it("treats a ternary login initializer as public", () => {
    const file = writeTmp(`export const auth = { login: 1 > 0 ? true : false };`);
    expect(extractAuth(file)).toEqual({ login: false, hasAdditional: false });
  });

  it("unwraps `as const` on an explicit literal", () => {
    const file = writeTmp(`export const auth = { login: false as const };`);
    expect(extractAuth(file)).toEqual({ login: false, hasAdditional: false });
  });

  it("flags hasAdditional for a non-empty additional[] even with non-object (function) predicates", () => {
    //? `adminOnly` is an identifier, not an object literal, so it is NOT parsed
    //? into `additional` — but `hasAdditional` must still be true so the auth sweep
    //? probes this (login:false but authz-protected) route.
    const file = writeTmp(`export const auth = { login: false, additional: [adminOnly] };`);
    expect(extractAuth(file)).toEqual({ login: false, hasAdditional: true });
  });

  it("does not flag hasAdditional for an empty additional[]", () => {
    const file = writeTmp(`export const auth = { login: true, additional: [] };`);
    expect(extractAuth(file)).toEqual({ login: true, hasAdditional: false });
  });
});

describe("reading all metadata of one route", () => {
  it("parses the file once, and again after it changed", () => {
    const parse = vi.mocked(tsApi.parseSourceText);
    const route = (limit: number): string => [
      "/** @docs owner team */",
      "export const httpMethod = 'PUT' as const;",
      `export const rateLimit = ${limit};`,
      "export const auth = { login: true };",
    ].join("\n");
    const readAll = (file: string): unknown[] => [
      extractHttpMethod(file, "saveItem"), extractRateLimit(file), extractAuth(file), extractDocsMeta(file),
    ];

    const file = writeTmp(route(5));
    parse.mockClear();
    expect(readAll(file)).toEqual(["PUT", 5, { login: true, hasAdditional: false }, { owner: "team" }]);
    expect(parse).toHaveBeenCalledTimes(1);

    fs.writeFileSync(file, route(9));
    expect(readAll(file)[1]).toBe(9);
    expect(parse).toHaveBeenCalledTimes(2);
  });
});
