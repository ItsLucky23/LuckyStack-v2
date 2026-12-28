---
name: dev-server-runtime-can-be-set-explicitly
title: A project can set the dev server's runtime; how it was launched is only the default
status: accepted
date: 2026-12-28
deciders: [user, implementation-agent]
tags: [devkit, supervisor, runtime, bun, node]
supersedes: []
relates: [0027]
---

## Context

The dev supervisor starts the server on Bun when Bun launched the script, and on
Node otherwise. That ties two decisions together: which tool launches scripts,
and which runtime the app uses. A project that uses Bun as package manager but
runs on Node in production silently developed on another runtime. The two are
not identical: Bun replaces `undici` with a built-in version without
`parseCookie`, so a server that imports it only crashes under Bun (issue #24).

ADR 0027 rejected a runtime choice at scaffold time, because both runtimes must
always work.

## Decision

`luckystack-dev --runtime=<node|bun>` sets the runtime of the dev server. The
flag always wins and never falls back: if the runtime is missing, the supervisor
stops with an error. Without the flag the launch detection stays, so existing
projects do not change. The start log names the runtime and the reason.

ADR 0027 stays accepted. Both runtimes still work, the scaffold still asks
nothing and the manifest still records nothing.

## Rejected alternatives

- **An environment variable (`LUCKYSTACK_DEV_RUNTIME`).** Everyone on a project
  has to set it, and `NAME=value command` does not work in `cmd.exe` or
  PowerShell. A flag is committed in the `server` script.
- **Both a flag and a variable.** Two settings need an order of precedence, and
  the colleague who asked for this prefers the flag.
- **Always Node unless the flag says Bun.** It changes the runtime of every
  project that relies on `bun run server`.

## Consequences

`bun --bun` puts a fake `node` that is really Bun first on `PATH`. The supervisor
skips it, otherwise `--runtime=node` would report Node while running Bun. The
flag only affects the dev server; `npm run prod` keeps the runtime of its own
command.
