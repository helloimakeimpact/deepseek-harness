# Desktop host reference

The private Node-mode host launches the supported desktop profile through the application boot service. Electron owns its process, shutdown IPC and packaged runtime. The shipped entrypoints are declared in [package.json](package.json) and [tsdown.config.ts](tsdown.config.ts).

## Owned browser policy

[indus-browser-policy.ts](src/indus-browser-policy.ts) parses queued launcher metadata and owns one immutable account, workspace, root, origin, engine, mode and lease digest. The trusted launcher supplies a pinned tool inventory and binds actual native Agent objects. Its final guard attaches through `ctx.tools.guard()` and refuses unknown tools, foreign Agents and actions beyond the selected mode. Sensitive calls require a current one-use approval bound to exact JSON arguments and call identity. Approvals do not widen mode permissions. Children inherit equal or narrower permissions.

The policy expires within fifteen minutes and aborts after five seconds without an authenticated launcher heartbeat. Clock rollback, elapsed sleep time and revocation stop subsequent dispatch. The owner must call `revoke()` during teardown and observe its abort signal. This synchronous invalidation does not establish that an in-flight operation or descendant process has exited.

This module is not wired into the shipped desktop entrypoint or browser transport. Its focused real-loop tests establish dispatch denial and exact approvals; they do not establish root read confinement, process/network isolation, launcher identity verification, credit access or complete browser execution. Those owners must provide and test their mechanisms before enabling execution. No general Host RPC is exposed by this module.

The existing desktop profile, alternative model providers, account flow and persistence remain separate. Do not describe this policy module as a released browser runtime.
