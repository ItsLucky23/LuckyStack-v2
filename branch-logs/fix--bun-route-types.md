# Branch: fix/bun-route-types

## 2026-12-29 10:30 — Routetypes genereren werkt onder Bun

- **User prompt (summary)** — De fout oplossen waardoor de dev-server onder Bun geen routetypes maakt.
- **What I did** — Devkit geeft TypeScript onder Bun (Linux, macOS) een eigen verbinding met het compilerproces, via de officiële optie `transport`. Die optie bestaat pas in TypeScript 7.1, dus de pin ging van een ontwikkelversie naar de stabiele 7.1.2.
- **Files touched** — `packages/devkit/src/typeMap/{bunTransport,tsApi,extractors,zodEmitter}.ts`, `packages/devkit/src/runtimeTypeResolver.ts`, `packages/devkit/package.json`, `package-lock.json`, `docs/decisions/0067-*.md`.
- **Notes / decisions** — Oorzaak: TypeScript leest `child.stdout._handle.fd`, een intern veld van Node dat Bun niet heeft; de nieuwste TypeScript doet dat nog steeds. Bun geeft wel descriptors voor extra kanalen (3 en hoger). Uitvoer gelijk op oude TypeScript, 7.1.2 op Node en 7.1.2 op Bun. Getest met een echte dev-server uit een app van 0.23.0: route toevoegen, wijzigen en verwijderen. Niet getest: macOS en Windows. Gevonden, niet opgelost: een route met `=> ({ ... })` zonder `return` krijgt geen eigen uitvoertype, ook op Node en ook in 0.23.0.
