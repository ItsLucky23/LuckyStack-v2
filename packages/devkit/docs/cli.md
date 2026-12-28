# Devkit CLIs

## `luckystack-devkit`

Single command entrypoint for development-time tooling that runs from the installed `@luckystack/devkit` package instead of copied project scripts. Subcommands are loaded lazily so commands that do not need `@luckystack/core` stay free of its env-loading and Redis import side effects. Run `luckystack-devkit --help` for the current command list and exit behavior.

- `scaffold-page` reuses the dev template injector pipeline (`templateInjector.ts`, active `RoutingRules`, `.luckystack/templates/templateRules.ts`, consumer overrides, lint-header stripping and `{{REL_PATH}}` substitution) so explicit scaffolding and hot-reload injection cannot diverge. Because consumer rules are TypeScript, plain Node re-execs the command through the project's `tsx` CLI before loading `@luckystack/core`; Bun executes in-process.
- `scaffold-test` creates per-route business-logic test stubs (including root-level routes under `src/_api/` and `src/_sync/`) without importing `@luckystack/core`. Both commands refuse to overwrite existing files.

## `luckystack-validate-deploy`

Validate compiled deployment and service registrations before shipping a multi-service bundle. The validator catches unbound services, broken preset references and unresolved environment references earlier than a live router would. Run `luckystack-validate-deploy --help` for current arguments and exit behavior; the validator source owns its checks and finding shapes.

Registration modules are loaded for their side effects, so their paths must point at the intended compiled environment. Treat warnings as failures in stricter deployment pipelines when a warning might hide a topology error. Do not treat a successful static validation as a replacement for runtime health checks or Redis boot-handshake verification.
