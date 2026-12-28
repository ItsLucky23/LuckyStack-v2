# Branch: feat/dev-runtime-flag

## 2026-12-28 23:00 — Runtime van de dev-server instelbaar (issue #24)

- **User prompt (summary)** — Een collega wil twee punten opgelost en uitgebracht: issue #24 (kies Node of Bun voor de dev-server) en frameworkcode die als kopie in apps staat.
- **What I did** — `luckystack-dev --runtime=<node|bun>` toegevoegd. De vlag wint altijd en valt nooit terug op de andere runtime; zonder vlag blijft de detectie gelijk. Het startlog noemt de reden. Alleen een vlag, geen omgevingsvariabele: de collega koos dat in de issue.
- **Files touched** — `packages/devkit/src/supervisor.ts` met tests, `packages/devkit/docs/supervisor.md`, `packages/devkit/CHANGELOG.md`, ADR 0095.
- **Notes / decisions** — `bun --bun` zet een nep-`node` (Bun zelf) vooraan op `PATH`; de supervisor slaat die over. De gebouwde supervisor is op Linux echt gestart via `npm run`, `bun run` en `bun --bun run`, met en zonder vlag, inclusief een herstart via IPC. Windows is alleen met unittests gedekt. Het tweede punt wacht op een keuze over de omvang.
