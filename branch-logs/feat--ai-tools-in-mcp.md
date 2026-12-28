# Branch: feat/ai-tools-in-mcp

## 2026-12-29 00:33 — Frameworkscripts uit de apps, deel 3 (0.23.0)

- **User prompt (summary)** — Alle groepen gekopieerde scripts naar packages, in drie releases. Dit is de derde: de AI-tools, en controles die alleen voor deze repo gelden niet meer meeleveren.
- **What I did** — `luckystack-ai` in `@luckystack/mcp` maakt de AI-bestanden; de MCP-server vult ontbrekende bestanden zelf aan op de achtergrond. Nieuwe apps krijgen geen `postinstall`, `prepare` of pre-commit-hook meer, en zonder AI-instructies ook geen `ai:*`-commando's. `lintInvariants`, `checkRecordIds`, `generateProductOverview` en `help` worden niet meer geleverd.
- **Files touched** — `packages/mcp/ai/`, `packages/mcp/src/index.ts`, `packages/create-luckystack-app/`, `docs/UPGRADING.md`, `AGENTS.md`-contract en protocollen, `package.json`, `.githooks/`, `.github/workflows/`.
- **Notes / decisions** — Uitvoering van ADR 0096. Het `postinstall`-script brak een productie-installatie zonder devDependencies. Bestaande apps moeten hook, `prepare` en scripts samen verwijderen, anders faalt elke commit; dat staat in `docs/UPGRADING.md`. Getest met een echte installatie, met opstarten op Node en Bun.
