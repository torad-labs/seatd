# Which pipe handled these trials?

[Runner](batch.py) · [Per-case evidence](behavior.html) · [Failure history](failures.md) · [Original negative rerun](recheck-before.json) · [Corrected rerun](recheck.json) · [Later edge probes](edges.json)

## Why the same clicks passed, failed, then passed

The earlier trials had a timing dependency. The first visible event had been assistant text, and the question hook could already be open. The change to [the direct output reader](../../apps/pipe/src/drivers/agy/agy-direct-output.adapter.ts) moved the first caller-visible start to the native USER_INPUT DONE step. This was important for waking idle receivers. It also moved a Send Now click and Stop ahead of the hook the earlier handling required.

The [live caller](matrix.py) acted on the earlier start. Both message priorities reached the binding. The adapter could reject both, and a request to stop could miss the same opportunity. The corrective changes joined the [current root and step](../../apps/pipe/src/drivers/agy/agy-direct.adapter.ts), [root hooks](../../apps/pipe/src/drivers/agy/agy-direct-hooks.service.ts), and [bounded transfer](../../apps/pipe/src/drivers/agy/agy-steer-transfer.service.ts). A child callback cannot consume the parent operation. A lost opportunity does not authorize replay. The [dedicated edge probe](edges.py) separately exercises the first visible event with no question, an already visible question, and Stop on the question.

The review found the changes in the same native-pair worktree. The local branch relationship at the audit was main at `66ec097b6`, then the checkpoint at `b28209357`, then native-pair at `b49d0ea93`. The active tree included unpublished edits. No separate corrective version was found in the other registered trees. The historical checks did not record a complete source digest at launch. An earlier lost staging copy cannot be reconstructed from the current tree. This identifies a timing regression with supporting source and trial evidence. It cannot establish every byte of each earlier invocation.

## How current sources resolve

* The installed seatd-pipe scopes the suite's resources. The [test session](matrix.py) starts Bun with the absolute entry resolved from this directory and a fresh working directory. It selects the direct native AGY route. The interactive picker trial selects its own transport at launch.
* The opt-in [capture helper](wire_capture.py) creates a disposable copy of that source for the private stop and task diagnostics. It adds observation points and resolves dependencies from this tree. The native binary stays the local installed program. The uninstrumented control sweep and edge probes launch the actual worktree entry.
* The GUI fixture is a private Code profile and mounted process wrapper. Its launch placement is test-specific. A UI pass requires an application-visible observation and independent native evidence. A successful process launch alone is insufficient.
* The runner hashes on-disk code and catalog inputs before and after each invocation. A change during a run is flagged. These endpoint hashes do not detect transient modifications reverted between samples. Private manifests include the actual launcher, entry, and resolved paths. Reused measurements retain their own invocation and the original failure record. No personal paths or raw captures are needed for the portable summary.

The earlier interactive selection required an explicit wire flag. The staged production build now selects the native owner on eligible Linux Desktop launches. Source, checkpoints and the personal installation can differ. The staged mount has no effect on the personal installation.

## Real Desktop Send Now and the cancellation boundary

The window supplied two ordinary priority-next records with distinct UUIDs. The single button action then asked to cancel each original UUID. The manager retains a copy and assigns a new UUID only if the SDK returns a positive cancellation. No priority-now record or interrupt followed these clicks. That sequence differs from the Desktop-held path where two waiting notices precede B next and A now.

The following elapsed milliseconds are relative to each initial submit. They come from the two private journals of the targeted Helium Low rerun. Handoff here means the JSON writer flushed the record. The independent user-input steps and the emitted results establish actual consumption.

| Private display case | A and B flush | Local withdrawal replies | Original result | Native A and B reads | A and B results |
|---|---|---|---|---|---|
| Ordinary file read | 305, 372 | 921, 927 | 5047 | 5286, 7366 | 7148, 9355 |
| Visible question | 2853, 2932 | 3384, 3390 | 5090 | 5328, 7628 | 7390, 9566 |

The second case had an open question at 2196 ms. Desktop answered the callback at 2869 ms, between the two writes. It was already closed when the click arrived. AGY emitted three natural ends on each owner. Each withdrawal matched one original address. The SDK received four negative cancellation outcomes across both runs. There was no replay. The original messages completed as separate turns.

For a future implementation to steer this case, the owner must support replacing pending inputs before execution, or the caller must retain the eligible group before handing it to the writer. A positive response after flushing would authorize Desktop to send the same work again under new IDs. Holding the messages indefinitely in seatd would introduce its own queue. Neither behavior is a safe implementation.

### Who can keep a group eligible?

All offsets below are member bytes in the installed 20.3155.2 app.asar session manager `index.chunk-m27u34zt.js` unless indicated. The [source harness](desktop_reference.py) evaluates the relevant branches with explicit supplied conditions.

1. Desktop builds a launch-time rapid-followup option near 1056395, records whether it was declared near 1109184 and copies it onto the session near 2160972. The SDK sends the option near 286574 of `index.chunk-ojsprf27.js`. Both measured graphical cases requested `rapidFollowupPreempt: true`. The [negotiator](../../apps/pipe/src/translators/desktop-negotiation.policy.ts) lists this as omitted. The [initialize response](../../apps/pipe/src/translators/desktop-operations.service.ts) offers no queue capabilities. No response field in the reviewed path controls the launch declaration.
2. For an active turn, the manager first distinguishes a human next or now press from machine-originated messages and command text near 1597953–1598695 and 1599678. A now request can fall back to next near 1603542. At 1560691 the helper selects a holdable next step only when the item is eligible and escalation is inactive. Explicit send-on-arrival is a different path.
3. Near 1606518–1607637 the hold additionally requires no running declared tool or relevant unknown tool state, no applicable query compaction, no turn-boundary hint and no early preemption exception. The early exception near 347202 checks the launch declaration, a feature gate, the host's steering-detach setting, a non-reattached pending cycle and absence of an initial answer or content, plus two host checks. User-side steering gates are set near 1558620. The two traces prove the branch taken, but do not expose every internal predicate. The early send and open tool are consistent with different bypasses.
4. Only the held branch adds to `heldSteers` and attempts a `set_message_waiting` notice near 1559052. The query must still accept requests. `quick_reply_held_v1` near 1558976 affects previews. It does not force the hold. `update_queued_message_v1` near 1621429 changes promotion after the decision, subject to additional host conditions. Advertising either without implementation would be incorrect.
5. With no update capability the held group can release its tail as next and its head as now. A previously written group instead takes the cancellation branch near 1637920–1638640. In both live cases there were zero waiting notices, two original next records, then two withdrawal requests. The coordinator cannot safely transform a negative withdrawal into a positive one.

**Owner fix.** The host can retain eligible items until committing the group, including under the early send and open-question conditions. Alternatively, the receiving process needs a mutable queue with scoped cancellation or promotion and observable receipt. No supported print command was established for those effects. The interactive AGY picker and pending-input actions belong to another transport. They cannot upgrade this running JSON owner. No permission, feature switch or personal setting was changed to select either path.

## Native queue revision

The two print-window trials above retain their original verdict. The new launcher chooses one interactive owner **at start**. There is no upgrade of a live print session. Neither the AGY binary nor the Desktop renderer was modified.

* In installed AGY 1.6.5, the empty-editor alternate submit goes through PromptModel.handleSendPendingNow (byte 262968416), the KeySubmitAlternate case (262968467), the UI callback (263758688) and Manager.SendPendingInputsNow (257335616). This action addresses the pending set. The shortcut legend can disappear while both rows remain. This is neither removal nor an execution receipt. The native input guard at 262935010 compares the gap between submits against 300 ms. The [terminal transport](../../apps/pipe/src/drivers/agy/agy-terminal-input.service.ts) spaces Enter writes only to meet that keyboard constraint. No delay defines command eligibility.
* Desktop receives the update capability for the queue-mode terminal. The installed manager can then send two separate next messages and a single priority update for the eligible head. The two accepted editor submissions have independent caller addresses. A control is held at the occupied writer until the matching complete editor is available. One physical gesture goes to that owner. No other command is sent on its behalf.
* A positive row is an observed pending input. A decrease in visible rows is tracked separately, since a recall can also remove a row. A missing or obscured frame supplies no proof. The first matching explicit AGY user step drives per-ID started events. A promotion outcome requires both the matching user step and the addressed group leaving the pending display. A standalone single-item recall requires a matching restored draft followed by an empty editor. A multi-item recall cannot substitute for a single-item cancellation.
* The interactive process exposes no machine-readable pending UUID on this interface. The association uses keyboard order, observed row order, known caller addresses and a digest of the **whole** witnessed prefix. One native scalar may include two equal messages separated by a newline. The journal contains one inputReceipt and two projected pickups in that case. Neither line splitting nor text search is used to fabricate two native records. There is no provider-issued keypress ID proving causality against a simultaneous natural drain.
* The [completion check](../../apps/pipe/src/drivers/agy/agy-terminal-end.policy.ts) joins the active root's natural, fully idle stop with a completed tool-free planner response. Either arrival can complete the pair. The Markdown rendering, terminal scrollback and unresolved keyboard addresses are outside that decision. Without a hook listener, a completed planner also needs an idle native editor.
* On print, each next record proceeds to the writer. The [hook bridge](../../apps/pipe/src/drivers/agy/agy-steer-transfer.service.ts) may answer an already-open root invocation with **one** immediate request. It has no pending bodies, batch builder or future release. Waiting notices are informational. Old hook-buffer pass records remain in history and are excluded from present support.

### Which item owns the button

The pinned renderer adds the same ordered sentTogether array to each eligible item (ion-dist member c4324c043, 458–1040). In the grouped layout nb favors the last member (c39f31ec0, 88290). The handler sends the pressed row ID and the eligible suffix separately (c39f31ec0, 179278–180250). The forwarding closure in cce09bf6c around 1533249 passes both. The group branch in LV uses the list, then r1 joins pending members and YF promotes the first available ID when sendSteeredNow is available (c73198ea4, 11948–14600). If that one is already taken, a later eligible ID can be first.

The [installed-source oracle](desktop_reference.py) invoked the actual click handler at positions 1, 3 and 5 of five supplied rows. Each passed the same five IDs. Each emitted one priority-now request addressed to position 1. With A already accepted the suffix was B and the wire target B. [The typed caller](desktop-client.ts) produced matching requests. Placement on all three rows was supplied for handler testing. The real window trials exercised the button actually rendered by this release. No arbitrary UUID means “all” on its own. A single cancellation always uses its exact target.

## Production entry and private staging

The managed Splice launcher selects seatd with the Desktop program and harness map. The [outer selector](../../apps/pipe/src/pipe/pipe-model-launch.policy.ts) supplies the AGY translator with the original CLI as a stand-in. [Owner selection](../../apps/pipe/src/adapters/host-files/agy-desktop-owner.adapter.ts) runs before any Desktop frame, once per process. The translator and an [interactive AGY process](../../apps/pipe/src/drivers/agy/agy-interactive.adapter.ts) share [one binding](../../apps/pipe/src/stream/operation-binding.service.ts). The ordinary managed launch has no wire override. Explicit transports and programs without a Desktop stand-in keep their entry points.

The staging fixture invokes the installed launcher in a private mount namespace. The fixture captures Desktop's safe CLI arguments and three descriptors, pins effort, and forbids alternate providers. The profile, test project and native conversation storage are separate from normal sessions. The launcher and harness map are read in place. The production build is mounted over the resolved pipe target only inside the test namespace. This checks the entry used by a new window. It does not upgrade an already-running daemon or reopen a user's chat.

A root hook address from this launch identifies the native transcript. The transcript watcher follows that owner only. A successful initialization reports the model and promotion capability seen before input. The first native conversation identifier may arrive later. No message is marked read at keyboard handoff. A pending-row match, a native input receipt, a terminal hook and a final planner response are independent observations.

## One parent with two running shell commands

[Scoped trial](behavior.html#run-279) · [Caller](batch_scoped.py) · [Budget hook](batch_invocation_guard.py) · [Offline readback](batch_picker_readback.py)

Source 57 initialized the managed launcher and stopped because a substring search included Orchestrator (Neon). That preflight journal contained only open and ready, with no conversation or input. The corrected exact roster match selected Gemini Neon Low as the lowest offered effort. Source 58 used the same staged executable as source 56. The ordinary runner stays Helium-only. The isolated one-use exception permitted one Neon confirmation only after a verified picker acknowledgment. It was never armed.

| Elapsed from binding open | Evidence |
|---|---|
| 2.265–2.887 s | Standard owner ready. One user input submitted and read. |
| 8.997–9.000 s | Two task starts. Native transcript steps 2 and 3 identify different background commands. |
| 10.901 s | The first tool-free answer at step 4 matched the synthetic marker. The natural Stop was non-idle. Both pulse files had four entries. |
| 48.117–48.131 s | The same two task and call addresses ended as completed. Both original workers wrote 72 consecutive pulses and natural exit markers. |
| 50.260–50.263 s | A fully idle Stop and terminal observation for step 7 reached the binding. The caller checked process identity only then and did not send set_model. |

This first setup measured no provider reply to a switch. Its earlier caller waited for a terminal result. The [completion join](../../apps/pipe/src/drivers/agy/agy-terminal-end.policy.ts) still requires an owner-confirmed natural end plus the matching tool-free planner. A picker request no longer depends on this join.

### The one submitted selection

Source 60 used [the worker window](batch_scoped.py#L178) and verified two native task addresses plus two distinct process identities before sending the SDK request. The [saved readback](batch_picker_readback.py) correlates the control, worker pulses, transcript and allowed invocations. Times below start at binding open.

| Elapsed | Evidence |
|---|---|
| 2.203–2.830 s | One setup input was submitted and observed in the native transcript. |
| 8.814–8.816 s | Both original shell workers started. |
| 10.801 s | A natural, non-idle Stop followed the tool-free answer at step 4. |
| 10.811 s | One parent `selectModel` attempt reached the binding. |
| 20.813 s | seatd returned a correlated uncertain outcome. The native picker gesture was unconfirmed. The same two workers advanced from one pulse each before sending to 23 each on response. |
| 47.923–47.928 s | Both matching worker addresses completed normally after 72 pulses each. |
| 49.395–49.398 s | The idle Stop and terminal observation reached the binding after the caller had stopped reading replies. This proves no additional caller receipt. |

No interrupt, extra chat message, picker acknowledgment or Neon inference appears in this exchange. All three planner records identify Helium Low. The observation cannot establish why the local menu did not match. No screen from that moment was retained. The [selector recognizer](../../apps/pipe/src/drivers/agy/agy-picker.policy.ts) now handles a distinct highlighted suggestion below the draft and excludes stale help behind an editor border. It requires a local menu before Return and a matching owner selection before acknowledgment. This change is verified with supplied surfaces only. The older successful two-model comparison used another build and remains separate.

## Native lookup and the first planner call

[Endpoint catalog](tool-lookup.html) · [Operation variants](tool-lookup.json) · [Desktop decoding](../../apps/pipe/src/translators/desktop-lookup.policy.ts) · [AGY projection](../../apps/pipe/src/drivers/agy/agy-tool-lookup.policy.ts)

Desktop 20.3155.2 resolves a workspace option, provider eligibility and gateway support before starting the launcher. A gateway may set managed settings even when the option was omitted. The SDK also has initialization fields for settings. A process that sees no lookup signal cannot distinguish provider defaults, unpinned routing and all off branches. The older private placement records kept the names of the flags only. They cannot identify the historical effective mode.

| Handoff | What can be established |
|---|---|
| Installed process wrapper → seatd | The launcher's final exec passes the original arguments after the Desktop harness and hook configuration. The [model switch selector](../../apps/pipe/src/pipe/pipe-model-switch.policy.ts) adds the stand-in address and preserves the argument list. |
| [Start of translation](../../apps/pipe/src/acp/acp-process.adapter.ts) | Extract only ENABLE_TOOL_SEARCH from environment, inline settings or private settings files. Fallback to an unresolved signal for unknown values or a file that cannot be safely read. No setting is written back. |
| [Desktop open](../../apps/pipe/src/translators/desktop-operations.service.ts) | Join launch signals and supported initialization settings. Keep contradictory settings unresolved. An explicit search-off request selects eager loading across the served list. With search on, forced or unspecified, unmarked tools retain AGY discovery. |
| [Served list](../../apps/pipe/src/drivers/agy/agy-direct-tools.adapter.ts) | Initial SDK manifest, live first page, cursor and replacement responses all use the same per-page projection. Boolean anthropic/alwaysLoad adds antigravity/alwaysLoad. No tool text is moved into instructions or conversation content. Counts and policy provenance are recorded separately from approvals. |
| Native MCP client | Static analysis of ListTools-range1 shows a boolean type check and a write to the named tool's Eager field. isActiveEagerTool reads the same field. An eager tool may have no lazy schema file. Listing, schema creation and actual invocation are separate facts. |
| Directly registered external server | When AGY connects straight to stdio or HTTP, the SDK relay does not see its tool list. Native metadata belongs to that server. No blanket override is inferred from the separate editor protocol. |

The first staged manifest, stdio and replacement trials failed to call a tool. Submission was earlier than the schema file write in all five cold trials, including the two that called successfully. Native input observation followed the schema write. This timing cannot identify what the planner saw or prove a race. The original three tasks supplied no appendSystemPrompt. Subsequent diagnostic controls supplied a unique instruction prefix, an explicit schema location and an argument found only in the final line. Those controls measured transport and instruction visibility. The [ordinary discovery cases](batch_lookup.py) instead require first-turn selection without any such path or instructions.

The private UI guard extracts an enum from each launch source and carries only that value in its original channel. No host settings object or environment dump is stored. The [offline regression](../../apps/pipe/src/drivers/agy/agy-direct-lookup.integration.test.ts) covers pagination, replacement, unknowns, boolean types, full strings and nested schemas.

### Evidence before a prompt

In the first successful registration with an idle owner, the initial list came 385 ms after the terminal was ready. Both generated schema files were in a prefixed folder. The first observer missed the folder and treated an unsolicited MCP initialization notification as an invalid status response. The corrected caller answers that exact notification and validates the independently addressed status response.

The [private registration](../../apps/pipe/src/adapters/host-files/agy-terminal-registration.adapter.ts) is part of the owner’s mount namespace. The global MCP file stays in place. The [SDK relay](../../apps/pipe/src/drivers/agy/agy-direct-tools.adapter.ts) registers an existing `ccd_*` address with the `ccd` plugin using the suffix as its local key. For instance, `session_mgmt` resolves to `ccd_session_mgmt`. Other SDK servers with an upfront tool can use a `seatd-desktop_` native address while their HTTP routing, Desktop server name and permission identity stay unchanged. External servers, plain registrations and new runtime additions stay in the added folder. No config is placed over an occupied plugin. The private launcher mounts the registrations inside the owner’s namespace.

[Initialization](../../apps/pipe/src/drivers/agy/agy-interactive.adapter.ts) joins the verified terminal footer with the outstanding initial server list requests and a native catalog observation for lists containing lazy entries. The guard for an unavailable plugin expires after ten seconds. The SDK's default initialization budget is sixty seconds (installed SDK byte 250904). On expiry server status still comes from the actual files. The guard never supplies an approval or an AGY receipt. A served page is evidence that AGY requested the list. Neither the list callback nor a catalog file reveals the model's complete input.

The two-server no-prompt check observed four definitions, one upfront hint, both lazy catalogs and the original host server names before submitting anything. The first request for definitions occurred at 2,865 ms and the opening reply at 2,884 ms on the first successful combined handshake. All elapsed times are local observations of individual runs.

### Ordinary first-turn outcomes

* [Installed Desktop, source 55](behavior.html#run-292). Managed settings contained force. Both other sources were absent. The private guard observed 16 SDK manifests. Thirteen first pages containing 82 definitions and 21 marked tools appeared between 2,557 and 2,641 ms. Ready followed at 2,651 ms and submit at 2,776 ms. Three remaining pages contained eight unmarked tools and arrived by 2,919 ms. The owner step was recorded at 2,926 ms and the first invocation at 2,928 ms. The native planner read the intended schema, called through the lazy dispatcher and received a result. The original Desktop server name and permission correlation both matched. The real window showed LISTED.
* [Typed Desktop, source 56](behavior.html#run-293). The guard carried the same managed setting. AGY had already requested the two definitions before ready at 2,521 ms. The ordinary request was submitted at 2,555 ms, the owner read it at 2,710 ms and the invocation followed at 2,712 ms. The first planner operation directly named the eager tool. It supplied the correct opaque suffix, with no schema read. An ancillary toolSummary appeared on the native permission card only. Both the SDK permission and the single tools/call RPC had exactly the declared nested fields. The native tool output, final answer and returned Desktop result matched.
* The earlier failed permission check is preserved. These runs establish two paths on this isolated installation. They do not isolate every contributing variable in the original failures. No automatic retries or alternative models were used.

The last two private builds have different image digests. The changes between them were confined to the scoped caller checks and batch logic. The report retains their separate digests. The first results for other windows, refresh, peer delivery and task attachment remain associated with their own earlier launches. No later status read certifies those scenarios on a different binary.
