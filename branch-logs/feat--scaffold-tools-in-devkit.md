# Branch: feat/scaffold-tools-in-devkit

## 2026-12-28 23:55 — Frameworkscripts uit de apps, deel 1 (0.21.0)

- **User prompt (summary)** — Frameworklogica hoort in packages en niet als kopie in elke app. Gekozen: alle groepen, in drie releases (0.21.0, 0.22.0, 0.23.0).
- **What I did** — `luckystack-devkit` met `scaffold-page` en `scaffold-test` vervangt twee gekopieerde scripts en volgt dezelfde sjablonen en regels als de dev-server. Drie fouten in `generateServerRequests.ts` opgelost die apps zelf hadden gerepareerd. `luckystack update` laat CI, Docker en `scripts/testAll.ts` na de eerste levering met rust en meldt welke regels in `package.json` het framework wijzigde.
- **Files touched** — `packages/devkit/src/cli/`, `packages/devkit/src/{templateInjector,loader,routeNamingValidation}.ts`, `packages/cli/src/commands/update.ts`, `packages/cli/src/lib/packageJsonDiff.ts`, `packages/create-luckystack-app/`, `docs/UPGRADING.md`, ADR 0096 (vervangt 0006).
- **Notes / decisions** — De update past `package.json` van een app niet aan (ADR 0025); bestaande apps werken door op hun kopieën. `scaffold-page` is in een nieuw project zonder login gedraaid onder Node en Bun; Windows is niet getest.
