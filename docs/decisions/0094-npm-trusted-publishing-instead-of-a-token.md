---
name: npm-trusted-publishing-instead-of-a-token
title: CI publishes to npm through trusted publishing, without a token
status: accepted
date: 2026-12-23
deciders: [ItsLucky23]
tags: [release, ci, security, npm]
supersedes: []
relates: [0075]
---

## Context

`publish.yml` authenticated with an `NPM_TOKEN` secret that bypasses 2FA. That
token expired once and stopped the v0.10.2 release. npm also targets February
28, 2027 to end direct publishing with tokens that bypass 2FA and to expire the
existing ones.

## Decision

npm trusts the GitHub workflow itself. Each package names this repository and
`publish.yml` as its trusted publisher, and npm exchanges the OIDC id-token of
the job for a short-lived credential. The workflow holds no npm token, also not
as a fallback: a fallback would hide a package whose publisher is missing.

## Rejected alternatives

- **Renew the token.** It expires again, and the announced restriction blocks
  this kind of token from publishing.

## Consequences

- The name `publish.yml` and the repository are part of the trust. Renaming
  either needs a new trusted publisher on every package.
- A new trusted publisher expires when it has not published within two days, so
  set it up right before a release.
- A trusted publisher can only be set on a package that exists. The first version
  of a new package is published by hand.
- Repository write access is the release permission, as it was with the secret.
