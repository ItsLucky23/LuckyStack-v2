# Development supervisor

Long drains must fit inside both the server and its parent process. The supervisor respects the server's configured shutdown ceiling announced over IPC, including production cleanup steps, and waits at least that long before its fallback exit. `LUCKYSTACK_SUPERVISOR_GRACE_MS` remains an additional minimum; set it in the launching environment, since the supervisor deliberately does not load env files into its own environment. On runtimes without IPC, set this minimum explicitly. Unconfigured servers retain the existing fast restart behaviour. See `../../server/docs/create-server.md` for consumer setup.

A development supervisor restarts the child server when changes cannot safely be handled by live route reload alone. Keeping a small parent process separate from the running server allows a clean replacement without assuming that old module state is reusable. The watcher must coalesce rapid edits to avoid repeatedly starting partially-written code. See the supervisor source for exact state transitions, watched paths and timing.

The child can also ask for a restart over the IPC channel when a file a route imports changes, because in-process reload cannot refresh a route's imports (see `hot-reload.md`). At most one child runs at a time: a pending crash restart and a watcher restart must not each start one. Shutdown should release the child and watchers rather than leaving duplicate servers attached to the same port. This is development-only machinery; production orchestration belongs to the deployment platform. For route-only changes, prefer in-process hot reload to avoid unnecessary full-server restarts; see `hot-reload.md`.

By default the server runs on the runtime that launched the script: Node for `npm run server`, Bun for `bun run server`. A project that installs with Bun but runs on Node in production should commit its choice in the `server` script, so nobody develops on another runtime by accident:

```json
"server": "luckystack-dev --runtime=node"
```

Accepted values are `node` and `bun`. The flag never falls back to the other runtime: that would hide the difference it exists to prevent (ADR 0095). The start log names the runtime and the reason.
