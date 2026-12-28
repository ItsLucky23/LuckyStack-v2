# Branch: feat/build-tools-in-devkit

## 2026-12-29 00:24 — Frameworkscripts uit de apps, deel 2 (0.22.0)

- **User prompt (summary)** — Alle groepen gekopieerde scripts naar packages, in drie releases. Dit is de tweede: genereren, bundelen, Prisma-start en parallel draaien.
- **What I did** — `luckystack-devkit` heeft nu `generate-artifacts`, `generate-type-maps`, `generate-server-requests`, `prisma`, `run-parallel` en `with-threads`. Acht scripts verdwijnen uit de scaffold en uit deze repo. `scripts/bundleServer.mjs` is een kort bestand van de app dat `bundleServer()` uit `@luckystack/devkit/bundle` aanroept, met `define`, `external` en `entries` voor eigen bundels.
- **Files touched** — `packages/devkit/src/{bundle,threadBudget}.ts`, `packages/devkit/src/cli/`, `packages/server/src/overlay.ts`, `packages/core/package.json`, `packages/cli/src/commands/`, `packages/create-luckystack-app/`, `docs/UPGRADING.md`.
- **Notes / decisions** — Uitvoering van ADR 0096. `@luckystack/server/overlay` en `@luckystack/core/test-files` zijn losse ingangen zonder env- of Redis-start, zodat de bundler geen eigen kopie van de laadvolgorde nodig heeft. De bundler valt bewust niet terug op het hoofdpakket: dat opent Redis en houdt de build open. Windows is alleen met unittests gedekt.
