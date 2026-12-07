# Branch: fix/app-owned-agents-md

## 2026-12-07 — Applicatie bezit haar eigen instructiebestand

- **User prompt (summary)** — Maak de frameworkinstructies onafhankelijk van de regels van een consumerapp en bereid v0.19.0 lokaal voor.
- **What I did** — Laat de scaffold het frameworkcontract onder `docs/luckystack/` plaatsen. Beide update-scopes vergeten oude manifestregels voor de instructiebestanden in de hoofdmap en melden de verhuizing één keer. Legde de keuze vast in ADR 0092 en verhoogde alle 17 packageversies naar 0.19.0.
- **Files touched** — `packages/create-luckystack-app/`, `packages/cli/`, `AGENTS.md`, `docs/`, `scripts/generateDecisionsIndex.mjs` en de package-manifesten en lockfile.
- **Notes / decisions** — De regressietests lieten eerst 13 fouten zien met de oude code. Met de lokale tarball slaagden beide scaffold-opties en de eerste en tweede update in beide scopes. De Verdaccio-test publiceert packages en viel buiten de opdracht. De bundel, het sjabloon en het gegenereerde appbestand bevatten geen namen van consumerapps.
- **Controle** — De laatste `npm run verify` slaagde met 2.943 tests in 277 bestanden. `scaffold:test` maakte de routetest in een tijdelijke kopie aan en de controle op recordnummers en verwijzingen slaagde.
