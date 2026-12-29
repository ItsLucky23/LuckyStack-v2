# Changelog

All notable changes to `@luckystack/devkit` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.23.1] - 2026-12-29

### Fixed

- Route types are generated again when the dev server or `luckystack-devkit generate-artifacts` runs on Bun on Linux or macOS. Before, every run failed with `undefined is not an object (evaluating 'stdout._handle.fd')` and the generated types were missing or stale. The generated output is the same as on Node.

### Changed

- Devkit pins the stable TypeScript 7.1.2 instead of a 7.1 dev build. The generated output does not change.

## [0.22.0] - 2026-12-29

### Added

- `luckystack-devkit` build and utility subcommands (ADR 0096):
  - `generate-artifacts [preset...]`, `generate-type-maps`, and `generate-server-requests [preset...]`: replace the copied `scripts/generateArtifacts.ts`, `scripts/generateTypeMaps.ts`, `scripts/generateServerRequests.ts`, and `scripts/routeServices.ts`. `generate-artifacts` keeps the shared single-Program pass, applies the thread budget, and re-execs through `tsx` only when a router `presetLoader.ts` is present.
  - `prisma <args...>`: replaces the copied `scripts/prismaWithSecrets.ts` wrapper (ADR 0017). Instead of toggling a commented block in a copied script, it loads env files and the app's `config.ts` at runtime, resolves pointers via `@luckystack/secret-manager` whenever `secretManager.url` is set (failing clearly if the package is not installed), and spawns `prisma` without passing user arguments through an unquoted shell.
  - `run-parallel` and `with-threads`: replace `scripts/runParallel.mjs`, `scripts/withThreads.mjs`, and `scripts/threadBudget.mjs` without loading `@luckystack/core` or `tsx`, preserving weighted thread splitting, `{threads}` substitution, memory/thread caps, and full log flushing before exit.
- `@luckystack/devkit/bundle` side-effect-free subpath exporting `bundleServer(options)` (with `define`, `external`, `entries`, and `alias` options). Uses `@luckystack/server/overlay` directly instead of copied overlay fallbacks, handles the generated overlay entry and optional router bundle inside the package, and declares `esbuild` as a devkit dependency.
- `@luckystack/devkit/thread-budget` side-effect-free subpath exporting `getThreadBudget`, `splitThreads`, and `threadEnv`.
- `assertRouteServicesDeclared` and `extractServiceFromPath` exported from `@luckystack/devkit`.

## [0.21.0] - 2026-12-28

### Added

- `luckystack-dev --runtime=<node|bun>` sets the runtime of the dev server, regardless of the tool that launches it. Without the flag nothing changes. If the chosen runtime is not installed, the supervisor stops with an error (ADR 0095, issue #24).
- `luckystack-devkit` CLI with lazy subcommand loading, `scaffold-page <path>` (reusing the dev template injector pipeline, consumer `.luckystack/templates/` overrides and TypeScript `templateRules.ts` via automatic `tsx` re-exec under Node), and `scaffold-test <page>/<name>/<version>` (including root-level routes like `logout/v1`).

### Changed

- The supervisor's start log also names why it uses that runtime.

### Fixed

- Dev route discovery, loader, and naming validation skip test directories (`__tests__`, `__mocks__`) above route markers as well as below them, matching production route generation.

## [0.20.0] - 2026-12-22

### Added

- `generateTypeMapFile()` accepts `reuseProgram` and `keepProgram`, and `upsertApiFromFile()`, `removeApiFromFile()` and their sync counterparts accept `reuseProgram`. The defaults keep the old behaviour: every call reads the files as they are on disk and `generateTypeMapFile()` stops the compiler process.

### Changed

- **A save builds the TypeScript Program once.** Before, the dev server built it again for every route that was reloaded and once more for the type map. Saving a file that 20 routes import went from about 23 to about 2 CPU-seconds in a small project (Node plus compiler).
- **Saving a file that the server's TypeScript Program does not read no longer regenerates types**, for example a UI component; test files never do. Adding or deleting a file always regenerates (ADR 0093).
- A burst of changed files looks up the affected routes once and asks for at most one dev-server restart.
- Reading the method, rate limit, auth and docs of a route parses its file once instead of once per value.

### Fixed

- A route that fails to reload, for example on an unsupported input type, no longer stops the reloads and type generation of the other files saved with it.
- The import scan of a file with many exports no longer takes seconds: its duration grew with the square of the file size.
- Hot reload follows imports through files outside `src/` and `shared/`, such as `server/`, so a route that reaches a changed file that way is reloaded too.
- The compiler process stops after every save, also when no types were generated or generation failed. Before, it could stay in memory until the next save.

## [0.17.1] - 2026-11-23

### Changed

- **Type-map generation is about 2–3× faster.** Most of the run waited on synchronous requests to the TypeScript 7 compiler process, and most requests repeated an earlier one. The server Program's checker now remembers the answers of `typeToString`, `getPropertyOfType` and `getTypeOfSymbol` for as long as that Program lives; a rebuilt Program (after a source change or a dev reload) starts with an empty memo. The scope query for fallback type symbols is skipped when the type text has no candidate name. Generated files are unchanged. Measured on a consumer with 330 API and 57 sync routes (reference patch): 18.8–20.6 s down to 6.5–8.1 s.

## [0.16.2] - 2026-11-16

### Fixed

- The supervisor waits for the server's configured shutdown budget announced over IPC instead of exiting before long drains finish. `LUCKYSTACK_SUPERVISOR_GRACE_MS` remains a minimum grace override for the launching environment.

## [0.16.1] - 2026-11-12

### Fixed

- **`generateTypeMapFile()` produces complete types in one run on a clean checkout.** Before, routes were read before `apiTypes.generated.ts` existed, so `Functions`, `ApiResponse` and the other shared types resolved to `any` and every route output that used them came out as `any` until a second run. The generator now writes the `Functions` interface and the shared types first when the file is missing or out of date, then reads the routes. When the file is already current, nothing extra runs. Consumers can drop the second `generateArtifacts` run from CI.

## [0.16.0] - 2026-10-20

### Removed

- **The bundled `sync_client.template.ts`.** The injector never read it: `sync_client` is not a built-in kind and no selection rule chose it; new sync client files get `sync_client_paired` or `sync_client_standalone`. No behaviour change.

## [0.15.0] - 2026-10-19

### Changed

- **Editing a file that a route imports restarts the supervised dev server** (`npm run server`), so the new code actually runs; connected clients reconnect (ADR 0079). Before, the route was re-imported but kept running the old dependency code. The supervisor now starts the dev server with an IPC channel for this (Node; Bun on Linux and macOS). Without the supervisor, a warning says a restart is needed. Editing a route file itself still reloads it in place.
- **Hot reload logs how long type-map regeneration and each route reload took.** The docs now say the dev server answers no requests during that time (ADR 0080).

### Fixed

- **The dev server starts, and type generation runs, when a `.test.ts` or `.spec.ts` file sits next to a route.**
- **A project checked out under a folder named `_api` or `_sync` boots again.** Route naming is validated relative to the source folder.
- **The duplicate-route check reports a root sync** (`src/_sync/x_server_v1.ts`) that collides with `src/system/_sync/x_server_v1.ts`, as it already did for APIs.
- **Deleting a sync `_server` file moves the real `clientInput` type into the paired client** instead of an empty placeholder, and that client rewrite is no longer lost when another sync file is saved within the reload debounce window.
- **Helpers in a private folder under `_api`/`_sync`** (for example `_api/_lib/helpers.ts`) **and test files next to routes are no longer treated as misnamed routes:** a new empty helper gets no guidance comment written into it, there is no false "ignored by route loading" warning, and editing a helper regenerates types and reloads the routes that use it.
- **The paired-sync rewrite writes the correct `PagePath`** when the project lives under a folder named `src`, uses a different source folder, or uses a custom sync marker.
- **A fully commented-out route or page file that arrives by rename, move, `git checkout` or `stash pop` is no longer overwritten with the starter template.** Only empty files, or files that still hold only the injector's guidance line, receive a template.
- **Route reloads after a dependency change honour a custom source folder and custom route markers.**
- **Writing the generated Zod schema file no longer triggers a second full type-map generation.**
- **Saving a watched file while the supervisor waits to restart a crashed server no longer starts two server processes.**

## [0.14.0] - 2026-10-16

### Fixed

- **Injected route and page files no longer start with a blanket `eslint-disable`.** The dev watcher copied the template's own lint-disable header into each new file, which silenced all lint there and, once the file was clean, failed lint as an unused directive. The header is now dropped on injection, for the bundled templates and for project copies in `.luckystack/templates/`; the template files keep it, and a template saved with a byte-order mark loses it too. Files injected earlier keep their header until you delete those two lines.
- **Injected route and page files pass the scaffold's lint.** Without the header the template bodies failed it: an empty `({ })` parameter, an `async` sync handler without `await`, unused page props, a stray `@ts-ignore` in the page templates and untranslated placeholder text. `main` now takes no parameters (a comment shows what to destructure), the legacy `sync_client` template returns `MaybePromise`, pages take no props until they need them. The empty `{}` input/output shapes stay, because the type generator and the sync-pairing rewrite read them; the scaffold's ESLint config allows them in `_api` and `_sync` files (`create-luckystack-app` 0.14.0). In an existing project, `npx luckystack update` brings the new `.luckystack/templates/` copies and `eslint.official.config.js` (an edited copy gets a `.new` sidecar to merge).

## [0.12.0] - 2026-10-15

### Changed

- Requires Node.js 22.13 or newer (was 20). Node 20 stopped receiving security updates in April 2026, and the scaffold's lint toolchain (ESLint 10) needs 22.13.
- `luckystack-validate-deploy` keeps the original import error as `cause` when a config file fails to load.

### Fixed

- Page/sync template placeholders and the expanded types in the functions metadata are inserted verbatim. They were passed to `String#replaceAll` as strings, so a `$'` or `$&` in a path or in a type such as `{ currency: '$' }` was read as a replacement pattern.

## [0.11.0] - 2026-10-14

### Changed

- Devkit now analyses routes with the TypeScript 7 compiler API instead of the TypeScript 5/6 JavaScript compiler. It depends on an exact-pinned TypeScript 7.1 dev build through the `typescript-7-api` alias, so it no longer needs a `typescript` peer dependency. Your project's own `typescript` version no longer affects devkit. The compiler runs as a separate native process: one per generation run, stopped when the run ends. Type generation is faster and uses about a third of the memory: in this repository the generator's peak memory fell from about 780 MB to about 270 MB.
- Type declarations are emitted per source file by TypeScript 7 (`tsc -b`) instead of one bundled `.d.ts` per entry, so the framework build no longer runs package by package. The exported types are unchanged; relative imports inside the declarations carry `.js`, so `moduleResolution: "node16"`/`"nodenext"` projects resolve them as before.
- Generated route types (`apiTypes.generated.ts`, the input schemas and the docs JSON) now list union members and object properties in TypeScript 7's stable order. The types themselves are unchanged, but expect a one-time reordering diff in generated files after upgrading.
- Package design guidance now ships as `AGENTS.md`, not `CLAUDE.md`. Handwritten docs focus on rationale and safety; exact API contracts remain in installed declarations/source.

## [0.10.2] - 2026-10-09

### Added

- The type-map generator emits `syncMetaMap` / `getSyncMeta` (auth + rateLimit per sync route) in `apiTypes.generated.ts` and `syncInputSchemas` / `getSyncInputSchema` (Zod schema of each sync route's `clientInput`) in `apiInputSchemas.generated.ts` — the sync counterparts of `apiMetaMap` and `apiInputSchemas`. Only routes with a `_server_v<N>.ts` file are listed. This lets the `@luckystack/test-runner` auto-sweep layers reach sync routes, not just API routes. A sync input that falls back to `z.any()` is now reported in `apiTypeDiagnostics.generated.json`, like an API input.

## [0.9.2] - 2026-09-01

### Fixed

- A sync route without the optional `_client` handler is no longer reported as
  degraded type extraction. `apiTypeDiagnostics.generated.json` matched on the
  fallback TEXT alone, and an absent side produces the same `{ }` as a side that
  is present but declares no shape — so every deliberately server-only sync
  landed in `fallbackCount` as a `default-fallback`. In a real project that was
  44 of 46 reported fallbacks, and the only way to silence them was to add the
  no-op `_client` handlers `ARCHITECTURE_SYNC.md` tells you not to write (they
  cost one execution per recipient). The generator now carries which sides were
  actually found and suppresses only the missing side's own field. A thrown
  extraction is still checked first and always reported, and a side that IS
  present keeps falling back exactly as before.

## [0.8.7] - 2026-08-18

### Fixed

- Route discovery matches the `_api` / `_sync` marker EXACTLY instead of any folder name ending in "api"/"sync". A folder called `externalApi/`, `thisIsAFolderAPI/` or `dataSync/` was walked as a route folder, so every file inside it logged a red `[loader][api] invalid filename` at boot. The suffix test also hardcoded the marker word, silently ignoring a consumer who overrode `apiMarker` via `registerRoutingRules`.
- The route walk no longer descends into private (`_lib/`) or test (`__tests__/`, `__mocks__/`) subfolders of a marker. The `_`-prefix convention already said these are not route surface, but only page-route validation applied it — the loader walked in and warned about every helper file.
- Test files co-located with routes no longer produce filename warnings. Detection was `.tests.ts` only, so `.test.ts` and `.spec.ts` each produced a red line; it now uses core's `isTestFile`. Together these three fixes take a real consumer project from 33 boot warnings — none of them an actual problem — to zero.
- Build-time type-map discovery applies the same route-surface rule as the dev loader (shared `isRouteSurfaceFile`), so the generator can no longer emit a type for a route the loader will never register.
- Hot reload applies that rule too. Pruning private subtrees in the boot scan alone left the two disagreeing: `_api/_lib/handoff_v1.ts` still matched the `_v<N>` regex on save, so it registered `api/<page>/_lib/handoff/v1` — a route that worked until the next restart and then silently vanished.
- Private-subtree detection anchors on the LAST `_api` / `_sync` segment instead of the first. Paths are absolute, so a checkout living under a folder literally named `_api` anchored there and every real marker below it read as a private segment — hiding every route in the project.

## [0.8.5] - 2026-08-17

### Added

- `collectFunctionModules()` / `renderFunctionsMap()` — one shared source of truth for server-function discovery and `functions.*` key derivation, consumed by the dev loader, the type-map generator and `scripts/generateServerRequests.ts`. A cross-root duplicate key or a module/namespace collision now fails the build with a diagnostic naming both source files, instead of silently dropping one module from the generated map.

### Fixed

- Test files in a `serverFunctionDirs` root are excluded from function injection. `functions/db.tests.ts` used to be injected as `functions['db.tests']` — imported at boot by the dev loader, declared in the generated `Functions` interface, and baked into the production runtime map. `__tests__` / `__mocks__` folders are skipped too (ADR 0047).

- Server-function discovery no longer diverges between layers. The type-map generator now honours the `RoutingRules.ignore` predicate on function roots (it previously only did so for routes), and both it and the dev loader derive key paths from the same walk that feeds the production map generator.

## [0.8.4] - 2026-08-17

### Changed

- Corrected the package contract documentation to mark Prisma as optional for non-Prisma route/type generation.

## [0.8.1] - 2026-07-27

### Fixed

- Hot-reload watchers use application runtime mode rather than deploy-topology identity.

## [0.8.0] - 2026-07-27

### Added

- Deploy validation now rejects malformed, typed-transport-overlapping, duplicate-normalized and unknown-service custom route ownership before deployment.

## [0.7.4] - 2026-07-22

### Fixed

- The heavyweight multi-ORM TypeScript Program fixture now has an explicit
  30-second setup budget. Under full-suite parallel load it exceeded Vitest's
  10-second default and skipped all 27 assertions despite passing in isolation.

## [0.7.0] - 2026-07-16

### Changed — BREAKING

- **Route OUTPUT types now describe what the client RECEIVES, not what the handler
  returns.** Everything on an output path crosses the wire as JSON, and JSON has no
  `Date`: `Date.prototype.toJSON()` makes it an ISO string. So `createdAt: Date` was
  a lie TypeScript endorsed — `user.createdAt.getTime()` compiled and threw at
  runtime. Generated outputs now read `createdAt: string`.

  **Migration:** frontend code doing `user.createdAt.getTime()` no longer compiles.
  Parse it instead: `new Date(user.createdAt).getTime()`. That code was already
  broken at runtime; this converts a 3am crash into a red `tsc`. For hand-written
  types that cross the wire, `@luckystack/core` now exports `Jsonify<T>` as the
  type-level mirror (`type ClientUser = Jsonify<User>`).

  Generic `JSON.stringify` rules apply without ORM name lists: a type with
  `toJSON()` becomes its return type (covers `Date`, MikroORM's `Collection`,
  Prisma's `Decimal`); every function-valued property is dropped; an
  `undefined`/function/symbol union makes an object property optional and becomes
  `null` in an array slot. Binary types (`Buffer`, `ArrayBuffer`, typed arrays,
  Blob/File) now abort generation with an actionable error because HTTP JSON and
  Socket.io binary transport produce incompatible shapes.

  Wire-safe **INPUTS remain unprojected** because their text feeds the fail-closed
  runtime validator. A `Date` input annotation is now rejected during generation:
  JSON delivers an ISO string, so keeping `Date` would make the handler contract
  lie. Declare `string`, validate it, then convert explicitly.

  This also means a route returning an ORM entity no longer aborts generation: the
  projection never walks into `EntityProperty`/`EntityMetadata`, because those do not
  survive serialization. Measured on a real MikroORM entity: 44,000 chars with 5
  unresolved symbols before, 149 chars with 0 after — matching what
  `JSON.stringify` actually produces, field for field.

### Fixed

- The Windows Bun-supervisor regression now uses Windows path semantics even
  when the suite runs on Linux, so CI verifies the intended absolute-entry guard
  instead of rejecting the Windows fixture because of the host OS.
- Inferred function-injection values containing checker-owned
  `typeof import("C:/absolute/path")` types now emit a portable type query back
  to the consumer's exported value. This prevents Drizzle's schema-parameterized
  SQLite client from becoming malformed generated TypeScript on the second
  artifact generation.
- Prisma outputs containing a `JsonValue` field no longer collapse the entire
  model (including nested relations) to `JsonValue`; JSON-type recognition now
  matches the type itself instead of any mention inside its rendered object.
  Real Prisma `Result.GetResult`, Drizzle relational-query, and populated
  MikroORM `EntityDTO<Loaded<...>>` graphs now pin three-level Date projection.

Codegen fixes surfaced by a MikroORM/MongoDB consumer (verified against a real
MikroORM project + `tsc`); consumers can drop the corresponding
`node_modules/@luckystack/devkit/dist` patches once on this version.

- **DEVKIT-1** — a route returning a MikroORM entity no longer corrupts
  `apiTypes.generated.ts`. Symbol-keyed entity members (`[OptionalProps]`,
  `[loadedType]`, `[selectedType]`) serialize as the invalid identifier
  `__@<name>@<id>`; they are now dropped from the inlined type (skipped in
  `expandTypeDetailed`, plus a brace-aware content-level safety net for the
  cycle/depth `typeToString` fallback paths).
- **DEVKIT-2** — `SessionLayout` used to sit on an internal whitelist that kept
  the identifier without ever emitting its import, tripping the unresolved-type
  validator. It now runs through normal import collection, like `AuthProps`.
- **DEVKIT-3** — the per-route error arm lists its real fields explicitly
  (`message?`, `errorParams?`, `httpStatus?`) alongside the `[key: string]:
  unknown` index signature, so `res.errorParams` narrows to its type after a
  status check instead of collapsing to `unknown`.
- **DEVKIT-4** — a route that hands its stream emitter to a helper (no literal
  `stream(...)` call in `main`) now infers the payload type from the declared
  `stream: ApiStreamEmitter<T>` on `ApiParams` instead of degrading to `never`.
- **DEVKIT-5** — private helper subtrees under a marker (`_api/_lib/*`,
  `_sync/_lib/__tests__/*`) are skipped by route-naming validation + discovery
  instead of being flagged as invalid route files.
- **DEVKIT-6** — `expandTypeDetailed` no longer throws on a tuple type, so a
  route returning a MikroORM entity keeps its real payload shape instead of
  silently degrading to `{ status: string }`. The tuple branch tested the
  *instance* for `ObjectFlags.Tuple`, but TypeScript puts that flag on the
  tuple's *target* (only the empty tuple `[]` is its own target) — so every
  non-empty tuple fell through to an unguarded `type.symbol.name` read and threw
  `TypeError: Cannot read properties of undefined (reading 'name')`.
  `extractors.ts` caught it, so the entire `result` shape was lost with only a
  `console.error` to show for it. MikroORM's
  `EntityProperty.embedded?: [string, string]` made every entity-returning route
  hit this. The branch now tests the target, and the symbol read is
  optional-chained to match the existing guards.
  **Note:** a route that leaks an ORM entity into its payload will now surface
  MikroORM's own types (`EntityProperty`, `EntityMetadata`, …) as unresolved
  symbols, which `generateTypeMapFile()` reports as a hard abort. That is the
  intended posture (DD-DEVKIT-D1: never silent) — the fix is to return a plain
  DTO from the route rather than the entity.

### Added

- **Extraction failures are now a first-class diagnostics reason.** A type
  extraction that THREW is reported in `apiTypeDiagnostics.generated.json` as
  `reason: 'extraction-error'`, with the thrown message in a new optional
  `detail` field, instead of being indistinguishable from a route that simply
  declares no shape (both previously emitted `default-fallback`). Per
  DD-DEVKIT-D3 a CI gate can fail on a non-zero `fallbackCount`, so a
  whole-shape loss is no longer invisible to it. API `stream` and sync
  `serverStream` / `clientStream` fields now use the same diagnostics seam; a
  thrown stream extraction can no longer hide behind the legitimate `never`
  default.

### Changed

- **`DEPTH_LIMIT` raised from 12 to 14** in the type inliner. Measured, not
  guessed: 14 fully exhausts the deepest real graph we have (a decorator-based
  MikroORM entity: `BaseEntity` + `Collection` + a `ManyToOne` cycle) with zero
  depth bailouts in ~3ms, and a limit of 30 traverses identically — it is the
  cycle guard, not the depth limit, that bounds the walk. At 12 that graph was
  truncated in 491 places. Raising it also *shrinks* the emitted text (a
  truncated node is re-rendered verbosely by `checker.typeToString`). Every
  route type in this repo is byte-identical before and after.

## [0.1.0]

### Added

- Initial public release as part of the LuckyStack package split.
