# Desktop host reference

English | [中文](README.zh.md)

The private Node-mode host launches the supported desktop profile through the application boot service. Electron owns its process, shutdown IPC and packaged runtime. The shipped entrypoints are declared in [package.json](package.json) and [tsdown.config.ts](tsdown.config.ts).

The private I/O model adapter checks the workspace catalogue before each turn. A 401 prompts sign-in. A 403 directs the user to check workspace credits and capacity. An empty catalogue leaves the model selector empty. If the primary model is missing, the adapter reports the unavailable Telnyx route and stops before sending a chat request. Other saved selections also require a current route.

## Owned browser session

[indus-browser-policy.ts](src/indus-browser-policy.ts) parses queued launcher metadata and owns one immutable account, workspace, root, origin, engine, mode and lease digest. The trusted launcher supplies a pinned tool inventory and binds actual native Agent objects. Its final guard attaches through `ctx.tools.guard()` and refuses unknown tools, foreign Agents and actions beyond the selected mode. All modes deny network tools. Sensitive calls require a current one-use approval bound to exact JSON arguments and call identity. Children inherit equal or narrower permissions.

The policy expires within fifteen minutes and aborts after five seconds without an authenticated launcher heartbeat. Clock rollback, elapsed sleep time and revocation stop subsequent dispatch. The owner must call `revoke()` during teardown and observe its abort signal. This synchronous invalidation does not establish that an in-flight operation or descendant process has exited.

[OwnedBrowserSession](src/indus-browser-session.ts) binds a real Agent to the policy and its dedicated model lease. Prompt cancellation preserves a valid session for continuation. Startup, prompt admission and dispatch revalidate the approved environment and model lease. Revocation closes admission immediately and waits for the execution environment, Agent and model lease to stop before reporting successful teardown. The private [launcher](src/indus-browser-launcher.ts) accepts a limited command set for the exact origin and memory-only bearer. The carrier must verify the browser identity and obtain local approval before issuing that bearer.

[The workspace snapshot helper](src/indus-browser-snapshot.ts) stages native-selected regular files and excludes macOS metadata and archive sidecars. Its one-shot sender verifies staged bytes and removes the host copy on completion, failure or cancellation. The guest importer checks the manifest against the digest supplied separately by the launcher. It verifies each file's digest and the end of the private stream before returning the directory and manifest digest. Failure or cancellation removes partial files. The launcher needs a guest acknowledgment of the manifest digest before admitting execution.

[The loopback command carrier](src/indus-browser-http.ts) accepts only the approved HTTPS origin and exact command path. It bounds JSON requests and passes the private bearer to the launcher. Owner-requested carrier shutdown closes its sockets immediately. After native session teardown, the listener retires after allowing 30 seconds for authenticated terminal status. Its address and bearer go only to the browser selected by the native owner.

The shipped desktop entrypoint does not mount this launcher. Browser delivery requires a verified carrier and an execution environment with tested filesystem, process and network isolation. The private model lease requires the I/O gateway's account and workspace binding response. The launcher exposes no general Host RPC.
