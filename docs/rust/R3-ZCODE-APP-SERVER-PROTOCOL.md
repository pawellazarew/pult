# R3: ZCode app-server protocol profile

Status: TESTED_PURE_CODEC_REVIEW_FIXES; 30 constructed protocol tests, all-targets clippy and owned-file fmt/diff pass on macOS / Rust 1.99.1 in a dedicated target. Earlier HEAD 57ab5c0 passed 22 constructed tests, but adversarial source review exposed missing native intent/trace and error-correlation coverage; the regressions are now covered. This module is a pure wire building and parsing layer. It does not launch ZCode, connect Route B, or change Route A, Owner, Worker, Runtime, State, or production behavior.

## Source pin and evidence boundary

Public primary source: [zai-org/ZCode at c5904686ea8341826b3affe5d993d06a134fa779](https://github.com/zai-org/ZCode/tree/c5904686ea8341826b3affe5d993d06a134fa779). This module was authored from public contracts, not copied from upstream implementation.

- [Protocol schemas](https://github.com/zai-org/ZCode/blob/c5904686ea8341826b3affe5d993d06a134fa779/packages/shared/src/zcode-protocol/index.ts): envelopes at 460–503; stdio MCP at 805–835; snapshot at 1459–1478; event at 1480–1492 and turn.started at 1612–1650; create/resume at 2024–2070; runtime preferences at 2170–2207; send at 2222–2271; close at 2477–2489; permission/questions at 2806–2907.
- [Legacy shared types](https://github.com/zai-org/ZCode/blob/c5904686ea8341826b3affe5d993d06a134fa779/packages/shared/src/zcode-protocol-legacy-types.ts): workspace at 36–44; permission result at 67–75; session identity at 148–166; origin at 167–180; runtime header at 532–546.
- [Server operations](https://github.com/zai-org/ZCode/blob/c5904686ea8341826b3affe5d993d06a134fa779/apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server-operations.ts): session/event envelope at 831–838; create at 1273; resume at 1618.
- [MCP assembly](https://github.com/zai-org/ZCode/blob/c5904686ea8341826b3affe5d993d06a134fa779/apps/zcode-cli/packages/bootstrap/src/zcode-protocol/protocol-mcp-config.ts), [server design](https://github.com/zai-org/ZCode/blob/c5904686ea8341826b3affe5d993d06a134fa779/apps/zcode-cli/docs/design/v2/zcode-protocol-agent-server.md), [CLI package](https://github.com/zai-org/ZCode/blob/c5904686ea8341826b3affe5d993d06a134fa779/apps/zcode-cli/package.json).

Source inventory and downloaded primary text are retained under the parent Me workspace `.agents/workspaces/pult-migration/zcode-protocol-primary/`. No downloaded ZCode source or installed ZCode CLI was executed. The package identifies CLI 0.17.1. Previously supplied static installed-bundle inventory: App 3.18.0, `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`, literal CLI 0.17.1, SHA-256 `26785f28ab8fb9f8b0f3821f2bf71d294f4d0b8bf28108785292f86c7e14090d`. This is static inventory, not live protocol qualification. No actual CLI, version, login, or model command, or user/account/credential reads were used for this change.

## Wire and public API

`APP_SERVER_ARGV` is exactly `app-server`, `--stdio`. `agent-server` is an upstream alias; this profile emits only the pinned entry point. There is no prompt, key, model, invented config flag, Codex initialize, or `jsonrpc` member in argv or frames.

`OutboundRequest::{create,resume,subscribe,set_mode,send,close}` builds only explicit supported requests. IDs are bounded canonical strings or JS-safe integers. Host identifiers reject surrounding whitespace because native nonEmptyString trims it; custom session IDs remain supported without an invented sess_ prefix requirement. MCP name __proto__ is rejected because the pinned native adapter uses a normal JS map object. `Workspace` requires an absolute path and an explicit workspaceKey; this module does not derive an identity or read filesystem configuration. Create/resume require an explicitly nonempty stdio MCP list; all servers have `name/command/cwd/args/env/isolation:"session"`. Env is an array of `{name,value}`, never an object. Optional `protocolVersion` and `timeoutMs` have typed builders. Credentials may exist only in the explicit private helper-env serialized in this request, never global env/argv. Types carrying private data have no Debug. Create explicitly sets titleGenerationEnabled:false and supports with_mode(SessionMode); the exact native enum is plan/build/edit/yolo/guarded/auto. set_mode emits session/setMode with optional expectedRevision. Resume derives persisted mode upstream, so the future worker must apply its explicitly captured desired mode before current input; this pure enum/builder grants no host approval. Native startup/hooks/plugins/automation are not disabled by these options.

`decode_frame` consumes exactly one LF or CRLF terminated NDJSON frame; transport must itself bound read buffers before calling it. It rejects raw embedded newlines, Content-Length framing, duplicate keys at all depths, mixed request/result/error envelopes, unknown envelope members, malformed IDs, oversized data and trailing JSON. Errors contain only static messages, never parser text or peer values. Valid JSON blobs in upstream `unknown` fields remain bounded untrusted data. Unknown methods and unsupported event payload fields fail closed. Exact pinned optional trace (traceId/parentId/spanId/traceparent strings, host-capped at 256 bytes each) is validated but never trusted as authorization or request correlation.

Default inbound budget matches the existing `Framing::codex`/`Framing::claude` 16 MiB frame capacity (`worker_process.rs`): 16 MiB including terminator, depth 64, 1,000,000 JSON values, 16 MiB per individual string and 256 bytes per object key. Thus a valid individual opaque history string is not rejected by a hidden 2 MiB sublimit. `DecodeLimits` allows the future dedicated worker or tests to explicitly select smaller budgets; these same defaults are the hard ceilings. All ceilings are resource limits, not upstream schema limits; capacity failure is distinct from malformed JSON. Failure never truncates. Outbound/config bounds remain conservative: 8 MCP servers, 64 KiB combined MCP JSON, 64 arguments/server, 32 env entries/server, 16 KiB/env value, 4 KiB/argument, 128 KiB content and a 256 KiB encoded request frame. These outbound bounds are the Pult host profile, not native upstream limits; upstream content is an unconstrained string. Raw content capacity exceeds the existing Route A 65,536-byte content/context cap, but JSON escaping can exceed the independent wire cap even below that raw cap; encode then returns FrameTooLarge without truncation. The module neither accumulates stream history nor retries sends.

## Acknowledgement and authority boundaries

`Response` retains bounded result data without Debug. Context-specific consuming methods require the pending request ID. `send_ack` additionally requires the expected SID and validates the exact `{sessionId,accepted:true,stateRevision}` shape. This acknowledges input acceptance only; it is not Started. error_code(expected_rpc_id) requires exact request correlation before exposing a bounded native code; it never exposes message/data. The future pending-request map must also bind the request method. In particular -32004 is shared unavailability, not a no-execution or unique missing-session proof.

`snapshot_ack` requires pending request ID, expected SID and the caller's pending `SnapshotMethod::{Create,Resume,SetMode}`. It extracts:

- `protocol.name == "ZCode Protocol"`, `protocol.version == 1`;
- `session.sessionId`, typed `session.mode`, `session.workspace.workspacePath`, `session.workspace.workspaceKey`;
- `projection.sessionId`, which must match session SID;
- `runtime.stateRevision`, `runtime.eventSeq`, optional `runtime.activeTurnId`.

The snapshot root required members are protocol/session/settings/projection/runtime/messages; optional root members are goalStats/todos/todoGroups/slashCommands. Session identity and runtime header member sets are pinned and reject unknown members; their required enums, strings, timestamps, pending request IDs and revision counters are checked. Optional consumed runtime fields are deliveryKind and activeTurnKind. Optional session directorySessionId/parentSessionId/traceId/titleSource are checked. No root revision or fabricated root session ID is assumed.

Settings, projection details, message bodies, model/target and other nested projection data are retained bounded and opaque, not fully schema validated. `untrusted_snapshot()` is an explicitly untrusted future parser input. This profile is NOT a complete snapshot-schema implementation; retaining opaque data does not establish provider/model/config validity or authority. A create/resume snapshot is not input acceptance and cannot mint Started. The future Owner/Worker must compare workspace identity to its own ticket, not trust the returned workspace for authorization.

`TurnStartedCandidate` parses only the supported `session/event` / `turn.started` subset. It retains SID, optional TID, optional inputId/queryId and event sequence. Missing TID/inputId remain absent. A future Actor must match SID/TID and its own host-issued inputId before accepting evidence; neither this type, prompt equality, queryId alone nor sequence alone is Driver authority. Supported additional scalar turn payload fields are explicitly enumerated in the code. Native intent and originMeta objects, arrays of attachment objects, and exact pinned inputSource enum values are validated as bounded untrusted metadata; native ordinary legacy send actually adds intent to turn.started, so it must not be rejected. workflowLaunch remains an explicitly unsupported nested profile until its own exact schema is implemented. Future integration must explicitly extend its event profile before claiming full stream compatibility.

`subscribe` emits session/subscribe with an explicit typed deliveryKind, includeSnapshot:false and optional afterSeq. Native legacy live events require this subscription before send: create/resume alone do not set record.deliveryKind. subscribe_ack checks RPC ID, expected SID, eventSeq and bounded event-envelope shapes; replayed event SIDs must match. Replayed payloads and optional snapshot remain untrusted partial projections. They must be individually parsed and correlated before any future Actor uses them.

Recognized notifications are a separate Incoming::Notification(BoundedNotification), with private data and no Debug. The profile supports exact state.updated root fields and startup/pluginsDegraded reason:timeout, plus exact known session/event type/envelope headers. Non-Started event payload objects are retained opaque and explicitly untrusted, not fully payload-schema validated. Future transport may dispatch/ignore benign observational notifications without treating them as protocol-fatal; terminal/tool/permission state still needs its own future typed consumers. A request carrying an id cannot enter this notification path. Unknown notification methods/types and unknown envelope fields fail closed. Other pinned upstream process/storage/v4 notifications remain unsupported until explicitly profiled; this is not a claim that a future Worker is fully stream compatible.

`close_ack` validates only `{closed?:boolean}`. It establishes neither OS process exit nor cleanup, and this module has no process handle.

## Reverse requests

The profile validates exact bounded params for `session/requestRuntimePreferences`, `interaction/requestPermission`, and `interaction/requestUserInput`. Permission options and nested proposed permission updates are validated but never granted. Unknown fields, duplicate option IDs, empty required choices, invalid origins and malformed known fields fail closed.

`ReverseRequest::default_deny()` emits a response with the incoming RPC ID, never an ID invented from tool input:

- Runtime preferences: disables native search, tool search, app control, subagent runtime config, memory and automatic user-question resolution; emits the pinned `preflight-v1` strategy. It reads no account, model or owner setting.
- Permissions: `{decision:"deny",reason:"Host approval is unavailable"}`; never echoes proposed persistent rules or modified input.
- Questions: `{action:"cancel",reason:"Host input is unavailable"}`.

- Official MCP auth headers: an exact owned workspace may receive
  `{ok:false,reason:"official_auth_unavailable"}`. The app-server worker replies
  directly and does not consult the user's account or header providers.

Installed ZCode 0.18.3 emits `startup/storageState` and
`session/lifecycle/changed` during bootstrap. The codec validates these bounded
notifications and discards their payloads. They grant no dispatch or cleanup
authority. Its create header can identify the requested session while the
projection reports the pristine placeholder `unknown`. The worker confirms the
same workspace, session and nondecreasing revision through `session/setMode`
before storing the native identity or sending model input. When repeating the
initial mode would leave the projection empty, it first requests a narrower
mode and then re-confirms the selected one. Read-only never requests a wider
mode. A foreign projection or a placeholder on resume or mode confirmation
fails closed.

A future transport handles unsupported/malformed reverse requests with its own static protocol-error policy. A JSON request's session/origin/model/permission fields never authorize host operations.

## Required future integration work

MCP `[]` upstream falls back to global config; it does not disable servers. Nonempty custom MCP still merges plugin/reserved builtin servers. Active session/resume returns an old runtime and ignores replacement MCP configuration, so a future Route B worker needs its own fresh dedicated process and Ticket plus cold resume. This module cannot verify coldness. Route A has no supported private mcp-config/env override; no global/user/workspace config mutation is introduced.

OS spawn and create contain no prompt. `session/send` is the future durable input frontier; an unknown send outcome must never be automatically replayed. Future worker/Actor/Driver integration, full event profile, reverse-request ownership/deadlines, bounded stream framing, MCP helper ticket revocation, child-process cleanup and genuine live/recorded differential qualification remain separate tasks. No production fallback or capability claim is enabled here. Arbitrary JavaScript strings with lone UTF-16 surrogates remain outside this serde_json::Value profile and are rejected; native-string compatibility is not claimed for that case. Opaque nested snapshot sections must never be interpreted as model/permission/readiness authority.

## Verification provenance

`rust/tests/zcode_appserver_protocol.rs` contains CONSTRUCTED golden requests, ACK/snapshot/event/reverse/error fixtures and negatives for incompatible framing, duplicates, ambiguity, unknown/malformed fields, correlation, budgets, large configurable histories, MCP arrays and argv. They are not recorded frames, a live transcript or a differential oracle. Final review-fix verification executed serially on macOS / Rust 1.99.1, with CARGO_TARGET_DIR set to the dedicated parent Me `.agents/workspaces/pult-migration/STATE/target-zcode-codec-v2`:

- `cargo test --manifest-path rust/Cargo.toml --locked --test zcode_appserver_protocol`: EXIT 0, 30 passed, 0 failed (final code rerun).
- `cargo clippy --manifest-path rust/Cargo.toml --locked --all-targets -- -D warnings`: EXIT 0, no warnings on the review-fix code.
- Standalone `rustfmt --edition 2024 --check` on the owned new module/tests and `git diff --check`: EXIT 0.

Final persistent logs are in the parent Me `.agents/workspaces/pult-migration/STATE/`: `zcode-protocol-v2-tests-final.log` and `zcode-protocol-v2-clippy.log`. Adversarial findings and resolution are in `STATE/ZCODE_PROTOCOL_REVIEW.md`. Earlier 22-test logs remain in the parent migration directory for historical provenance. The first test attempt reused a stale library from the shared target and failed to find the new module; touching the owned `lib.rs` forced an actual library rebuild and both subsequent targeted test runs passed. The new verification uses a fresh dedicated target rather than reusing that shared artifact directory; each future worktree should use its own target. This is verification of the pure codec only, not Route B integration or live qualification. Full old-base test suites were intentionally not run in this isolated worktree; parent M3 has newer fixture fixes.

## Native questions

The app-server path recognizes the installed 0.18.3 local `AskUserQuestion`
profile. Both native and presented options must agree. Each question gets a
stable per-card ID and appears through the existing `requestUserInput` Inbox
card. An answer must name labels offered by that card. The reply returns the
selected labels under exact native question text. It uses the same one-use
reply gate and owned cancellation as native permissions. The CLI repeats the
same question or permission request under fresh RPC IDs while the user is
deciding. Exact reannouncements retain the original card, deadline and reply
ID. A changed payload or reused RPC ID fails closed.

The fixture `zcode_question_018.json` comes from invoking the installed bundle's
question emitter and answer normalizer functions with synthetic input and stubbed
transport callbacks. A real Rust holder, Driver and Inbox test replay that frame
with the actual bound session/turn IDs. The fixture does not establish parity
for an installed authenticated model turn. Free text, previews, delegated
origins, plan approvals and other elicitation profiles remain conservative.
