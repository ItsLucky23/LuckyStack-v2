---
name: consumer-root-instructions-are-app-owned
title: The app owns its root AGENTS.md and the framework ships its contract at docs/luckystack/AGENTS.md
status: accepted
date: 2026-12-07
deciders: [ItsLucky23]
tags: [docs, ai-context, scaffold, upgrades]
supersedes: []
relates: [0021, 0025, 0048, 0066, 0090]
---

## Context

The root instruction file is the app's rulebook. Copying the framework contract into it makes each framework upgrade a potential edit or merge in a file the app needs to control.

## Decision

The app owns its root `AGENTS.md` and any legacy root `CLAUDE.md`. The framework contract is maintained in the framework repository's root `AGENTS.md` and ships to consumers at `docs/luckystack/AGENTS.md`. A new app can opt into a short root entry point that links to it.

This narrows the root instruction delivery and update policy in ADRs 0021, 0048 and 0066. Their other choices on scaffold baselines, record capture and the canonical framework source stay accepted.

## Rejected alternatives

- **Keep the root file framework-owned with a three-way merge.** Each release can change the app rulebook and add framework internals to the app's rules.
- **Ship instructions only in each package's `node_modules/@luckystack/*/AGENTS.md`.** The app would have no single entry point for the cross-package contract.

## Consequences

Framework updates can refresh the contract independently. Both update scopes forget historical baseline entries for the root instruction files and leave the files to the app. Existing consumers can replace copied framework sections with a pointer after reviewing their project rules.
