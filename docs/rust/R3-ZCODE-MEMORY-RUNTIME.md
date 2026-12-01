# ZCode shared-memory Runtime admission

ZCodeRuntime selects its Worker before Driver dispatch from a coherent trusted
Registry record. Effective memory read off selects the existing ordinary Route A;
read on selects a fresh dedicated app-server Route B. A missing shared Backend or
unsupported Route B options fail explicitly. There is no post-Attempt fallback.

The public constructor retains its no-backend API. The daemon-only constructor
accepts the exact State.memory_turns Backend shared by Claude and Codex. Each
Route B Worker receives its own private zcode_memory_resources Factory, keyed to
SessionKey; backend/database identity is shared, scoped keys/leases are not.
State initialization does not start an MCP helper or provider or change accounts.

Selection compares the existing identity/config fields plus memory, private and
temporary before and after Owner snapshot selection. Policy parsing is strict.
ReadOnly, Ask, Workspace and Full map exactly to Plan, Guarded, Edit and Yolo.
The Worker independently checks the selected native mode against the captured
approval. A cold resume confirms the existing workspace and native session and
applies a differing mode with the snapshot revision before sending any input.
Workspace does not change the scoped memory write policy.

A daemon/holder/MCP interop case verifies Workspace on create and cold resume,
including a Plan-to-Edit mode update and a separately denied memory proposal.
Model, effort, service tier and browser remain unsupported with app-server memory.

For local execution native workspacePath and workspaceKey both use the trusted
canonical snapshot cwd. Pinned upstream buildWorkspaceRef (workspace.ts:5–14,
c5904686ea8341826b3affe5d993d06a134fa779) uses workspaceIdentity when provided,
otherwise workspacePath. No random key, guessed remote identity or key hashing is
introduced. Existing codec bounds apply before dispatch, including its 256-byte
key bound; an unrepresentable path is explicit Unsupported. Native cold resume
still must confirm the same workspace/SID and never retries with a new SID.

One Entry owns the same reservation nonce, selected route, Source, exact Ticket,
expected native resume identity, captured network stamp/environment and Driver
progress for either Worker. The Route B absolute deadline is captured before the
reservation's RuntimeState lock and owned preparation/network/resource waits.
It passes unchanged to Worker and final input admission. Deadline expiration does
not detach owned IO or reset the timeout. Legacy Route A start_timeout semantics
remain unchanged.

## Installed ZCode ReadOnly

ZCode 0.18.3 keeps Plan separate from the legacy mode field. On the audited
bundled CLI, a fresh ReadOnly session starts directly in Plan and the V4
conversation snapshot confirms `mode: build` and `planEnabled: true`. For a
cold session on the Build base, the worker applies Plan with the current
legacy revision. If the operation emits a mode change, the legacy subscription
must replay the exact event for that session and sequence, with the Build mode
and the Plan flag transitioning from false to true. A no-op needs a V4 snapshot
with the exact subscription ID, epoch, session and matching legacy sequence.
Cold history can put the V4 and legacy sequences in different domains. When
that prevents correlation, the worker refuses input. Both paths confirm an
unchanged legacy revision with no active turn or pending requests, and pin the
same revision on the first input.

This path requires the exact audited vendor `zcode.cjs` bundle with SHA-256
`4d21a0e0fce9d961c80de5f11045cf56d7ccc890aae76f513f3437901e284b1d`.
The worker checks the selected executable's contents and confirms the same
regular file identity before admitting input. Other builds must prove Plan via
an exact legacy `mode: plan`. A modern Guarded or Yolo base under Plan can
still auto-approve some non-read-only MCP calls. Modern ReadOnly refuses those
bases and other unaudited configurations before sending input.

Offline scratch probes used the installed bundle to verify the fresh Plan
snapshot and a cold resume of two imported synthetic history rows. Rust reached
the first revision-pinned send in both cases. The probes intercepted both sends
and denied network access for the CLI. Live model and account qualification
remain open.

## Guard order

Final Route A spawn acquires Registry before RuntimeState, checks exact current
SessionKey incarnation, unpoisoned Registry and effective read=false, then retains both through all
existing RuntimeSpawn/Owner/Driver checks and actual OS spawn. An off-to-on policy
race rejects the ordinary process; it cannot silently execute without memory.
Route B bootstrap similarly requires current read=true before OS spawn. Bootstrap
still may execute native startup/plugins and is not no-execution evidence.

Route B input admission runs under Owner's existing Consent/Registry frontier.
RuntimeInput acquires and retains RuntimeState, verifies exact Source pointer,
nonce, Worker route, Ticket/Attempt/spawn brand, expected resume identity, Driver
snapshot, network generation, deadline and open/non-quarantined state. It performs
no Registry/FS/DB/network IO or external callback. Worker then obtains the real
Factory resource permit from the frontier's CURRENT Record and performs the
existing Owner input seal and synchronous writer-queue handoff.

Full nested order is Consent -> Registry -> RuntimeState -> State execution gate
-> memory Control -> shared Lease -> Owner Attempts -> Driver. After the short
Owner CAS locks are released, the short observer/writer binding and try_send run
while outer guards remain held. The borrowed Runtime permit cannot outlive its
State guard. No State -> Registry path is added.

Daemon shutdown closes State/Driver under its execution gate, releases that gate,
then closes provider runtimes. Runtime stop releases RuntimeState before Driver
cancel. Storage-fault publication takes execution gate/Driver without acquiring
RuntimeState. These audited paths do not invert the new input nesting. Slow
resource setup/catalogue and Owner/Sink IO remain outside all admission guards.

## Recovery and verification boundary

Only the Ordinary Worker can contribute existing MissingAfterJoin recovery
capabilities. App-server -32004, bootstrap errors, unknown send/ACK and EOF do not
create that proof or select Route A. Existing explicit authenticated owner
recovery, natural EOF/join conditions and durable rollback marker semantics stay
in force. Route B bootstrap/send uncertainty remains truthful; no current-input
auto replay is introduced. Quarantined Driver progress retains Runtime capacity.

New private tests use real Driver/Owner/Registry metadata and deliberately unused
process/resource instances to test guard binding, policy races, nonce, cancellation,
fault, network generation and deadline rejection. They are not a holder/MCP or
native-provider acceptance claim. Actual daemon/holder/shared-backend memory
interop requires the separate integration proof owned by Root and is not claimed
from these gate tests. The exact unknown-write poison injection remains private
to Registry's own tests; Runtime tests independently cover mutex poison rejection.
Native
Broker, additional modes/model settings, and installed account/provider parity
remain explicit qualification gaps beyond the supported V1 behavior.
