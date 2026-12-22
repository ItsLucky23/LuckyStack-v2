# fix/run-parallel-log

## 2026-12-22 21:50 — Volledig CI-log bij een mislukte test

**User prompt (summary):** het CI-log van LuckyStack wordt afgekapt bij een mislukte test; los dat op zodat er betere informatie uit te halen is.

**Waarom.** `scripts/runParallel.mjs` eindigde met `process.exit()`. Node schrijft naar een pipe asynchroon en gooit dan weg wat de lezer nog niet heeft opgehaald: het einde van het log, met de naam van de mislukte test.

**Wat.** De runner zet `process.exitCode` en stopt vanzelf als alles geschreven is, ook in de template. `scripts/buildPackages.mjs` had hetzelfde probleem en is op dezelfde manier opgelost. Een nieuwe test leest de uitvoer bewust traag; die faalt op de oude code.

**Files:** `scripts/{runParallel,buildPackages}.mjs`, `packages/create-luckystack-app/{template/scripts/runParallel.mjs,src/parallelScripts.test.ts,CHANGELOG.md}`.
