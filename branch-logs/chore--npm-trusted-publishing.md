# Branch log — chore/npm-trusted-publishing

## 2026-12-23 08:45 — Publish to npm through trusted publishing

**User prompt (summary):** switch to npm trusted publishing: npm trusts the GitHub workflow directly, without a token. Adjust the workflow and write out the steps; the user sets it up on npmjs.com for the 17 packages, because that needs their 2FA.

**What I did:**
- Removed `NPM_TOKEN` from the publish step. `id-token: write` was already there for provenance, and the pinned npm 11.6.1 already supports the exchange (checked in its `lib/utils/oidc.js`).
- No token fallback, because it would hide a package whose publisher is missing (ADR 0094).
- Bumped all packages to 0.20.1: the first release through trusted publishing. It also ships the `runParallel.mjs` log fix (PR #22) in the template.
- Regression test: no token in `publish.yml`, `id-token: write` present, npm pin ≥ 11.5.1. The token check fails on the old workflow.

**Files touched:** `.github/workflows/publish.yml`, `scripts/{publishPackages.mjs,releaseWorkflows.test.ts}`, `docs/decisions/0094-*.md`.

**Notes / decisions:**
- Verified: `releaseWorkflows.test.ts` 20/20 and `npm run verify`.
- Open: the trusted publishers on npmjs.com are not set yet. A new one expires after two days without a publish, so set them right before the next release. After that release: disallow tokens per package, revoke the npm token and delete the `NPM_TOKEN` secret.
