---
name: framework-tooling-runs-from-packages
title: Framework tooling runs from installed packages; the scaffold only ships what an app decides itself
status: accepted
date: 2026-12-28
deciders: [user, implementation-agent]
tags: [scaffold, cli, devkit, mcp, updates, consumer]
supersedes: [0006]
relates: [0017, 0021, 0038, 0090, 0092]
---

## Context

The scaffold copied 23 scripts, more than 4,500 lines, into every app. ADR 0021
and 0090 made updating those copies safer, but each update still costs merge
work, and a fix in the framework reaches an app only after that work.

The largest consumer shows what happens to the copies. Of the 23 scripts it left
9 practically unchanged, edited 9 and removed 4; one did not apply. About half
of the edits repaired defects in the framework, and a second app had made one of
the same repairs on its own. The other edits were real app choices: extra server
bundles, its own test isolation, its own command list. A second consumer refuses
three of the four removed scripts as well.

## Decision

Who owns the choice decides where the code lives.

- **Framework logic runs from a package.** `@luckystack/devkit` owns generating,
  bundling, scaffolding and the thread budget. `@luckystack/mcp` owns the AI
  context generators, because it is the reader of what they write. The app only
  has the command in `package.json`.
- **An app that must add to a step gets a function to call**, not a copy to edit.
  The server bundle is a short app file that calls the package and can add its
  own bundles.
- **Files that differ per project are delivered once.** CI, Docker and the test
  entry are starting points; `luckystack update` leaves them alone afterwards,
  as ADR 0092 does for root instructions.
- **AI tooling is optional**, following the existing choice for AI instructions.
- **Checks on this repository's own conventions are not shipped**: the invariant
  linter, the record-number check, the product overview and the script help.

An app can always point a command at its own script. It then owns that script.

## Rejected alternatives

- **Keep the copies and only fix the defects found.** It leaves the cause: the
  next fix again needs a merge in every app.
- **Export one shared helper to remove one duplicate.** It fixes the example that
  started this discussion, not the other copies.
- **Move everything, including CI, Docker and the test entry.** Those files hold
  project decisions; a package would need an option for every difference.
- **Rewrite the commands in an app's `package.json` during an update.** ADR 0025
  keeps that file with the app. The update reports the changed lines instead.
- **A new package for the AI tooling.** The reader of the artifacts already is a
  package, and a second one would have to agree with it on every format.

## Consequences

- A defect in a moved tool now reaches every app that updates, and an app cannot
  patch it in place. These tools need tests at the package boundary, from a
  project outside this repository.
- A small change inside a tool needs a framework release, or a temporary copy of
  the whole script.
- Existing apps keep working on their copies. The update marks them as no longer
  shipped and names the replacing command; deleting them stays the app's call.
- ADR 0006 placed the graph generator in a script because the wiring already was
  there. That wiring now lives in the package.
