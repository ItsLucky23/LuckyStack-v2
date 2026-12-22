---
name: program-file-list-decides-when-types-regenerate
title: The server Program's file list decides whether a save regenerates types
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

The types are built from what the server Program reads, so the file list of the
last one is the authority. Changing a file on that list regenerates. Adding or
deleting a file always regenerates, because it can change which file an import
resolves to. The import graph only adds imports that were written after the
Program was built. Any other change skips generation.

The two possible mistakes do not cost the same: an extra generation costs
seconds, a skipped one leaves stale types without any sign of it. So without a
Program to consult, every change regenerates. The graph stays a text scan: it
may see an import that is not there, but must not miss a real one.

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
  An earlier version of this change did that and more than tripled the module.

## Consequences

- A project gains as far as its server code does not import UI code: a file that
  a route reaches, even only for its types, still regenerates on every save.
- A route that reaches a file through an alias from the project's own tsconfig
  gets new types, but is not reloaded: the graph does not know that alias. This
  was already so.
- A new input of the type map that is not a file of the server Program has to be
  added to the rule, otherwise its changes are skipped.
