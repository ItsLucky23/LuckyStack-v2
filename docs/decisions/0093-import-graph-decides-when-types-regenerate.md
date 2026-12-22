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

A save regenerates types only when the last server Program read a changed file,
or when a route, a server function or a file of that Program imports it
according to the import graph. The Program's file list is exact for what it
read, including types that reach a route without an import, but it is as old as
the Program; the graph covers files and imports that came later. The two
possible mistakes do not cost the same: an extra generation costs seconds, a
skipped one leaves stale types without any sign of it. So every case the graph
cannot decide regenerates: a deleted file, an import it cannot resolve, a new
declaration file or `declare global`, project config, and any file while no
Program was built yet.

The graph stays a text scan with the scaffold's own import aliases. It may see
an import that is not there; it must not miss a real one.

## Rejected alternatives

- **The import graph alone.** Global declarations, files outside the watched dirs
  and unknown aliases each needed their own exception, and review kept finding
  another one.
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
- A new input of the type map has to be added to the graph's rule for what
  feeds it, otherwise its changes are skipped.
