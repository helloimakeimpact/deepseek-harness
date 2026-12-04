# Desktop host reference

English | [中文](README.zh.md)

The private Node-mode host launches the supported desktop profile through the application boot service. Electron owns its process, shutdown IPC and packaged runtime. The shipped entrypoints are declared in [package.json](package.json) and [tsdown.config.ts](tsdown.config.ts).

The private I/O model adapter checks the current workspace catalogue before preparing each turn. An empty catalogue leaves the model selector empty, and a saved selection is refused when its route is absent. These checks run before sending a model completion.

## Owned browser session

[indus-browser-policy.ts](src/indus-browser-policy.ts) parses queued launcher metadata and owns one immutable account, workspace, root, origin, engine, mode and lease digest. The trusted launcher supplies a pinned tool inventory and binds actual native Agent objects. Its final guard attaches through `ctx.tools.guard()` and refuses unknown tools, foreign Agents and actions beyond the selected mode. Sensitive calls require a current one-use approval bound to exact JSON arguments and call identity. Approvals do not widen mode permissions. Children inherit equal or narrower permissions.

The policy expires within fifteen minutes and aborts after five seconds without an authenticated launcher heartbeat. Clock rollback, elapsed sleep time and revocation stop subsequent dispatch. The owner must call `revoke()` during teardown and observe its abort signal. This synchronous invalidation does not establish that an in-flight operation or descendant process has exited.

[OwnedBrowserSession](src/indus-browser-session.ts) binds a real Agent to the policy and its dedicated model lease. Prompt cancellation preserves a valid session for continuation. The factory checks that the execution environment matches the approved source root and mode. Revocation closes admission immediately and waits for the execution environment, Agent and model lease to stop before reporting successful teardown. The private [launcher](src/indus-browser-launcher.ts) accepts a limited command set for the exact origin and memory-only bearer. The carrier must verify the browser identity and obtain local approval before issuing that bearer.

[The workspace snapshot helper](src/indus-browser-snapshot.ts) uses the confined host file reader to stage only native-selected regular files. Its one-shot sender verifies staged bytes and streams a versioned manifest and the selected files over a private guest input stream. The sender removes the host copy on completion, failure or cancellation. A guest importer must validate the full stream before making the files available. Host send completion does not confirm guest import.

[The loopback command carrier](src/indus-browser-http.ts) accepts only the approved HTTPS origin and exact command path. It bounds JSON requests, passes the private bearer to the launcher and closes its sockets with the owned session. Its address and bearer go only to the browser selected by the native owner.

The shipped desktop entrypoint does not mount this launcher. Browser delivery requires a verified carrier and an execution environment with tested filesystem, process and network isolation. The private model lease requires the I/O gateway's account and workspace binding response. The launcher exposes no general Host RPC.
