# Upgrading LuckyStack

## Why an upgrade needs separate steps

Dependencies, editable framework-authored app files, application schemas and real secrets have different owners. Treating an upgrade as a blanket overwrite would erase product changes or migrate data without approval.

Do not silently enable new features. Explain relevant security additions and breaking changes, then obtain the developer's choices.

## Upgrade procedure

1. Determine the installed and target versions from package metadata. Read the intervening package changelogs; if the installed copies do not include the target, obtain the target changelogs before claiming to know the gap. Keep the installed LuckyStack package set on a coherent release.
2. With approval, update dependency versions and install using the project's recorded package manager. Dependency installation delivers library code, not every framework-authored file in the application.
3. Read the target package `AGENTS.md` and relevant source/types for constraints.
4. Refresh framework-authored files:

   ```sh
   npx luckystack update
   npx luckystack update --app
   ```

   Review the update report and proposed replacements. Use the broader app scope only when those changes are intended.
5. Review what the update merged and carry over what it could not. For a file the project edited, `update` merges only the framework's change between the two versions (ADR 0090): a clean merge is already in the file, so review it with `git diff`. A conflict is not applied; the report names a patch file under `dump/` that holds only the framework's change, to carry over while preserving consumer changes. A `.new` sidecar (written only when no merge was possible) contains the whole new file. A `.removed` marker is only a retirement notice, **never content to merge into a file**. Inspect all retired files and their references, propose removal in one batch, and wait for approval.
6. Adopt only the optional features the user selected. Use the CLI for new packages; separately review configuration, schema and secret prerequisites for features within an already-installed package. Never infer migration permission from an upgrade request.
7. Regenerate artifacts and run the project's lint, build and unit-test gates. Verify changed flows, including failure/denial behaviour, in an authorized test environment.

## Scripts that moved into packages

Framework helper scripts are moving from copied files under `scripts/` into installed packages so upgrades do not create script-merge work. `luckystack update` never edits `package.json`; it reports changed script entries in the update report and flags retired script files with `.removed` markers. Update the `package.json` commands first, then remove the retired script files and their markers.

| `package.json` script | Old command | New command |
| --- | --- | --- |
| `scaffold:page` | `node scripts/scaffoldPage.mjs` | `luckystack-devkit scaffold-page` |
| `scaffold:test` | `node scripts/scaffoldRouteTest.mjs` | `luckystack-devkit scaffold-test` |
| `generateArtifacts` | `node scripts/withThreads.mjs tsx --tsconfig tsconfig.server.json scripts/generateArtifacts.ts` | `luckystack-devkit generate-artifacts` |
| `lint` | `node scripts/withThreads.mjs --mb-per-thread 2048 --max-threads 3 eslint ...` | `luckystack-devkit with-threads --mb-per-thread 2048 --max-threads 3 eslint ...` |
| `verify` | `npm run generateArtifacts && node scripts/runParallel.mjs ...` | `npm run generateArtifacts && luckystack-devkit run-parallel ...` |
| `prisma:generate` | `tsx --tsconfig tsconfig.server.json scripts/prismaWithSecrets.ts generate` | `luckystack-devkit prisma generate` |
| `prisma:db:push` | `tsx --tsconfig tsconfig.server.json scripts/prismaWithSecrets.ts db push` | `luckystack-devkit prisma db push` |
| `prisma:migrate:dev` | `tsx --tsconfig tsconfig.server.json scripts/prismaWithSecrets.ts migrate dev` | `luckystack-devkit prisma migrate dev` |
| `build` (`scripts/bundleServer.mjs`) | Long copied `scripts/bundleServer.mjs` | Keep `node scripts/bundleServer.mjs`. An app with an unedited copy can replace it with the short app-owned wrapper below; an edited copy keeps working unchanged. |
| `ai:refresh` | `node scripts/aiRefresh.mjs` | `luckystack-ai refresh` |
| `ai:capabilities` | `node scripts/generateAiCapabilities.mjs` | `luckystack-ai capabilities` |
| `ai:project-index` | `node scripts/generateProjectIndex.mjs` | `luckystack-ai project-index` |
| `ai:decisions` | `node scripts/generateDecisionsIndex.mjs` | `luckystack-ai decisions` |
| `ai:lessons` | `node scripts/generateLessonsIndex.mjs` | `luckystack-ai lessons` |
| `ai:graph` | `node scripts/generateGraph.mjs` | `luckystack-ai graph` |
| `ai:doc-staleness` | `node scripts/checkDocStaleness.mjs` | `luckystack-ai doc-staleness` |

Short `scripts/bundleServer.mjs` wrapper (delivered once for new scaffolds; pass `define`, `external`, or `entries` when needed):

```js
import { bundleServer } from '@luckystack/devkit/bundle';

bundleServer().catch((error) => {
  console.error('Server bundle failed:', error);
  process.exit(1);
});
```

If your own scripts import `scripts/threadBudget.mjs`, import `@luckystack/devkit/thread-budget` instead before you remove the file.

The `luckystack-ai` commands come from `@luckystack/mcp`. Install it in `devDependencies` before changing the `ai:*` commands.

Remove `"postinstall": "node scripts/aiRefresh.mjs --if-missing"` from `package.json`, also if you change nothing else. The starter `Dockerfile` installs dependencies before it copies `scripts/`, so the image build stops on `Cannot find module '/app/scripts/aiRefresh.mjs'`. `@luckystack/mcp` now creates missing files in the background when it starts.

No longer shipped to new apps (existing copies stay untouched until you remove them after `luckystack update` writes `.removed` notices):

- `scripts/lintInvariants.mjs`, `luckystack.invariants.json` (`ai:lint`)
- `scripts/checkRecordIds.mjs` (`ai:check-ids`)
- `scripts/generateProductOverview.mjs` (`ai:product` — page intent is in `docs/AI_PROJECT_INDEX.md` and product intent in `docs/PRODUCT.md`)
- `scripts/help.mjs` (`help`)
- `.githooks/pre-commit` (`prepare`)

**Safe removal order:** an existing app's `.githooks/pre-commit` runs `scripts/checkRecordIds.mjs` and `scripts/lintInvariants.mjs` under `set -e`. Deleting those scripts while leaving the hook active breaks every commit. Remove `.githooks/pre-commit`, the `prepare` script in `package.json`, and the retired scripts in the same change, then run `git config --unset core.hooksPath` in existing clones if the app keeps no git hooks of its own. If your app wants to keep any of these checks, simply keep the script (and its hook entry if used); the app then owns it.

## Preserve ownership

- Keep real secrets and database schemas out of automated replacement decisions.
- A project with no trustworthy scaffold baseline requires manual review of proposed files, not guessed ownership.
- Use `.luckystackignore` for framework files the project deliberately refuses. Deleting a local copy alone is not a durable opt-out: the next update may propose it again.
- Since 0.19.0, the framework contract lives at `docs/luckystack/AGENTS.md`. Both update scopes leave the app's root `AGENTS.md` and `CLAUDE.md` alone. Review your root `AGENTS.md` and consider replacing copied framework sections with a pointer to the contract. Keep your project rules.
- Changelog gaps are missing evidence. Consult target source/tests and established rationale; do not reconstruct defaults from stale config tables or promise an upgrade is non-breaking.

See [ARCHITECTURE_PACKAGING.md](ARCHITECTURE_PACKAGING.md) for the ownership rationale and the installed CLI's command help for current options.
