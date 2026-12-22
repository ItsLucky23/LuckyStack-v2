---
name: import-graph-decides-when-types-regenerate
title: The import graph decides whether a save regenerates types, and regenerates when in doubt
status: accepted
date: 2026-12-22
deciders: [ItsLucky23]
tags: [devkit, hot-reload, dx, performance]
supersedes: []
relates: [0046, 0067, 0079, 0080]
---

## Context

Every save of a script file regenerated the type map, also when it was a UI
component that no route can see. A generation builds the TypeScript Program, and
the dev server answers no requests meanwhile (ADR 0080). Hot reload already had
an import graph to find the routes that a changed file affects.

## Decision

A save regenerates types only when a route, a server function or an ambient
declaration depends on a changed file, according to that import graph. The two
possible mistakes do not cost the same: an extra generation costs seconds, a
skipped one leaves stale types without any sign of it. So every case the graph
cannot decide regenerates: a deleted file, an import it cannot resolve, a
declaration file or `declare global`, and project config.

The graph stays a text scan with the scaffold's own import aliases. It may see
an import that is not there; it must not miss a real one.

## Rejected alternatives

- **Always regenerate.** Correct by construction, but every UI save pays for a
  Program that ends in the same output.
- **Also skip type-only imports, or changes that leave the exported types the
  same.** Route types are built from exactly those types, so this needs the
  Program that skipping should avoid.
- **An exact graph: a real import parser plus the project's tsconfig paths.**
  An earlier version of this change did that and more than tripled the module,
  to save an occasional extra generation.

## Consequences

- A project with its own tsconfig alias regenerates on every save, as before,
  when a route or server function depends on a file that uses the alias.
- Removing a `declare global` block from a file that nothing imports does not
  regenerate; the next save that does, or a restart, picks it up.
- A new input of the type map has to be added to the graph's rule for what
  feeds it, otherwise its changes are skipped.
