# perf/devkit-one-program

## 2026-12-22 17:45 — One TypeScript Program per save round and per generateArtifacts run

**User prompt (summary):** make a devkit save and `generateArtifacts` build the TypeScript Program once instead of once per route or per step, skip type generation for files no route depends on, and keep stale types impossible. An earlier session had left an unfinished, uncommitted version; review, simplify, test and measure it.

**What I did:**
- Hot reload handles one debounce burst as one round: one Program, one affected-routes lookup, at most one restart request, and the compiler process stopped at the end, also on errors.
- A changed file regenerates types only when the last server Program read it or a route or server function imports it now (ADR 0093).
- `apiMeta.ts` parses a route file once for its four metadata reads.
- `generateArtifacts` runs both steps in one process on one Program, in the root and the scaffold template; the Prettier pass over the generated type file is gone.

**Files touched:** `packages/devkit/src/{hotReload,importDependencyGraph,loader,typeMapGenerator,runtimeTypeResolver}.ts`, `packages/devkit/src/typeMap/{tsApi,apiMeta}.ts`, `scripts/generate{Artifacts,TypeMaps}.ts` and their template copies, both `package.json` files, devkit docs, changelogs.

**Notes / decisions:**
- The earlier version had its own import tokenizer and tsconfig loader (1,053 lines in the graph module). Replaced by one linear regex. Its supervised restart also skipped inlining types into the client of a deleted sync server; the round now does that first.
- `generateServerRequests.ts` is unchanged on purpose: consumers edit it, and the new script imports whatever version they have.
- Output compared before and after on the reference app and a scaffolded project: server maps, Zod schemas and docs JSON byte-identical, type map identical after formatting.
- Measured on a heavily loaded machine, so CPU time (Node plus compiler) is the reliable number. `generateArtifacts` on the reference app (3 runs each): 16.1–17.6 down to 8.5–9.0 CPU-seconds; on a scaffolded project (8 runs each): 11.2–12.7 down to 5.5–6.2, median wall time 41 to 32 s, so dropping the parallel run does not slow a small project down here. One save of a file that 20 routes import: 22–25 down to 2–2.5 CPU-seconds.
- The startup generation reuses the Program that loading the routes built, unless a script was written since: the watchers start later, so such a save has no event of its own.
- Three independent review rounds changed the skip rule. It first asked the import graph alone and needed exceptions for global declarations, unresolvable imports and prose in comments; each round found another gap. Now the last server Program's file list decides and new or deleted files always regenerate, which removed all those exceptions.
- Checked on a large consumer (2,928 scripts under `src`, `shared` and `functions`): 847 are outside the server Program and skip generation. The earlier exception for unresolvable imports had switched the rule off there completely, because of the text `')'` in one file.
- `generateArtifacts` on that consumer (3 runs each): 63.4-65.3 down to 35.0-37.2 CPU-seconds, wall time 43-46 down to 27-28 s; output identical apart from formatting.
- Ships as 0.20.0. 0.19.0 was tagged but never published: its publish run stopped at the production audit, fixed in PR #20.
- CI (Node 22 and 24) ran the full suite on the final code. The build-counting test fails on the old code: 3 builds instead of 1 for four routes plus the type map.
