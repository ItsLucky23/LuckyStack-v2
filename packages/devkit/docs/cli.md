# Devkit CLIs

## `luckystack-devkit`

Single command entrypoint for development and build tooling that runs from the installed `@luckystack/devkit` package instead of copied project scripts (ADR 0096). Subcommands are loaded lazily so commands that do not need `@luckystack/core` stay free of its env-loading and Redis import side effects, and only commands that load core force-exit at the end (pure-Node commands let stdout flush before exiting). Run `luckystack-devkit --help` for the current command list and exit behavior.

- `generate-artifacts`, `generate-type-maps`, and `generate-server-requests` own route type generation and production route-map emission. Running them together shares one TypeScript Program so build time stays low, applies the process thread budget in-process, and only re-execs through `tsx` under plain Node when the project has a TypeScript router `presetLoader.ts` to import.
- `prisma` replaces the copied `scripts/prismaWithSecrets.ts` wrapper (ADR 0017). Instead of toggling commented source blocks per project, it resolves env files and checks `config.ts` for `secretManager.url` at runtime, resolving pointers via `@luckystack/secret-manager` before spawning `prisma` without passing user arguments through an unquoted shell.
- `run-parallel` and `with-threads` share one CPU/memory thread budget across concurrent build tools (`@luckystack/devkit/thread-budget`) without loading `@luckystack/core` or `tsx`, keeping startup fast and ensuring parallel logs flush cleanly to CI pipes.
- `scaffold-page` reuses the dev template injector pipeline (`templateInjector.ts`) so explicit scaffolding and hot-reload injection cannot diverge, re-execing through `tsx` under plain Node to load TypeScript consumer rules; `scaffold-test` creates per-route test stubs without importing `@luckystack/core`. Both refuse to overwrite existing files.

## Server bundling (`@luckystack/devkit/bundle`)

Production server bundling lives in a side-effect-free subpath (`bundleServer(options)`) rather than a CLI command so projects with build stamps, extra worker bundles, or pre-bundle code generation can keep a short app-owned `scripts/bundleServer.mjs` that calls it instead of forking the framework bundler. Overlay walk order and test-file exclusion come from `@luckystack/server/overlay` so production bundles cannot drift from dev discovery.

## `luckystack-validate-deploy`

Validate compiled deployment and service registrations before shipping a multi-service bundle. The validator catches unbound services, broken preset references and unresolved environment references earlier than a live router would. Run `luckystack-validate-deploy --help` for current arguments and exit behavior; the validator source owns its checks and finding shapes.

Registration modules are loaded for their side effects, so their paths must point at the intended compiled environment. Treat warnings as failures in stricter deployment pipelines when a warning might hide a topology error. Do not treat a successful static validation as a replacement for runtime health checks or Redis boot-handshake verification.
