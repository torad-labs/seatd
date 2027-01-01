# Desktop 20.3155.2 and AGY 1.6.5

Open index.html from a local checkout. These snapshots contain protocol names, offsets, authored analysis, synthetic cases and summarized observations. No installation is needed to read them. Archived live results describe earlier builds. The historical hand-written caller is retired. The reducer can regenerate its page from sanitized data with python3 -B -c "from live_results import render,read; render(read('live-results.json'))". Raw logs, databases and installed code remain outside Git.

[Start with the linked index](index.html). The catalogs are standalone searchable HTML and plain UTF-8 JSON. The directory name predates the switch to AGY. The [production entry](../../apps/pipe/src/stream/direct-pipe.adapter.ts) lives in this checkout. The [coordinated batch](behavior.html) records a specific implementation and test run. The catalog describes the endpoint contract independently.

## Reproduce offline

Run from this directory in the seatd tree. Set CLAUDE_DESKTOP_RESOURCES and AGY_BIN if installed elsewhere. Run the single check after generation. Dependencies are local Python 3.14, protobuf, Bun, bubblewrap, Git and seatd-pipe.

    python3 -B build.py
    seatd-pipe --group checks --kind worker --ephemeral -- python3 -B validate.py

desktop.py and agy.py can regenerate their respective pairs independently. Keep assertions enabled. The scanners pin the package and ELF digests before using offsets. A different build requires rediscovery and review. AGY generation runs only version and help in a network-isolated environment with a fresh temporary HOME, empty inherited environment, closed input, read-only binary and system libraries. Validation does not start either product. The pages have no network dependencies.

## Reading evidence

- Desktop offsets are zero-based bytes in the ASAR member, starting at archive position 8 plus the second little-endian header word plus the file offset in the JSON directory. The fourth word gives the directory length. inspect_sources.py reads packaged members in memory. desktop.py scans literal request calls across both archives, adds reviewed constructors, forwarded requests, SDK receive branches and conditions. enrich.py separates SDK lists, status classification and callback fields. Each control uses its direction and name together. mcp_message goes both ways.
- A host request object, SDK declaration, launch policy, renderer comparison, or local synthetic event does not prove a specific Code-tab delivery. Fields are a partial union. Frame keys are nearby vocabulary. Conditional spreads, open callbacks, RPC data and runtime extension names remain open. The older 6.28899.6 inventory and 19.28495.1 request fixture are comparison inputs only. The older MCP shortlist is filtered for current spelling evidence. Short-name matches do not establish a server binding.
- AGY file offsets are decimal bytes in the installed native executable. scan.py reads Go function boundaries, type metadata and JSON tags. agy.py also reads protobuf JSON names from the embedded hook descriptor, handler call sites, selected constants, embedded release notes and help lines. Go tags do not establish required fields or model-specific support. Hook descriptors include internal wrapper types. Each transport has its own framing, IDs and response rules. Flag counts include aliases. The stream section includes errors and non-events. The separate ACP catalog is preserved for reference.
- The driver comparison uses local seatd source, including test and simulated-child code. Its revision and file digests are recorded. Samples are structural placeholders. No captured conversation, logged-in test, live model session, private configuration or transcript contents were used. Source paths stay relative to the named roots. Protocol fields referring to credentials are names only.
- validate.py checks input hashes, membership, counts, source bounds, Go function ranges, JSON field tags, dispatch call targets, fixture set differences, HTML anchors and search behavior with a small local DOM stub. Static checks cannot verify timing, backend acceptance, service routing, dynamic plugin names or completeness.

## Native process review

[Process map](process-map.html) · [Structured map](process-map.json) · [Operations](operations.html) · [Structured operations](operations.json)

The map covers eight areas. Its button example follows the observed one-click batch scope. The installed renderer and terminal traces describe conditional routes. The original static map involved no runs. Later live and isolated trials have separate evidence pages. The primary mapping excludes the separate ACP reference.

The semantic types are review proposals. Bind once to the available adapter profile, project an intent, then correlate only identified observations. A pending attempt can remain uncertain. No second session, durable queue or provider-specific pair implementation follows from these tables. The 12 example signatures are independent of wire casing. The retained source keys describe Desktop and AGY projections separately. An unknown field type stays open.

- process_map.py joins installed function and type locations, local driver sources and selected simulated test locations. steering.py records the grouped renderer algorithm and mid-turn paths. trace.py checks direct targets in the pinned Go image, selected field offsets, declarations and constants. Indirect dispatch, captures and conditions are reviewed manually. Byte references into the binary identify evidence without shipping its contents.
- operations.py and bindings.py generate the searchable mapping. The Desktop key is group, direction, exact name. Reverse coverage uses the native groups, six hooks, print and hook declarations, management, settings, launch flags and interactive metadata. The mixed resume reference is reduced to its native launch projection. Excluded categories are historical comparisons, the driver overlay, alternate protocol methods, flags, variants, and types belonging to those separate protocols.
- The labels describe the named effect in its stated mode. A composed result can have unmet prerequisites. Internal means no supported wrapper path was established. An unsupported route is limited to that particular interface. A host-only classification is a scope choice. Unknown is a research gap. Reverse references include negative comparisons.
- The historical comparison needs only names, preserved in baseline-names.json. A changed seatd checkout can alter file digests and line references. Review those changes before regenerating. The bundled method references and selected comparison files are local provenance. Only version, help and existing source facts were used. No authentication, network or installed-program changes are required.

## Offline Desktop mock

[Open the review](offline.html) · [Inspect the synthetic exchanges](offline.json) · [Historical trials](live.html)

Run `python3 -B offline.py` in this directory to regenerate only the isolated review. It uses this seatd checkout, Bun, strace, the local checks group, the pinned Desktop archives, the redacted fixture and both catalogs. It has no live switch. Leave `live_probe.py` out of this workflow.

* The Desktop mock uses the translator’s typed wire vocabulary and encoder. The actual translator, shared binding and direct adapter run in the foreground process. The adapter is constructed with an isolation sink and without a process owner, task launcher, credentials or transcript reader. It records the proposed arguments, JSON line, query scope, hook reply or EOF. The only writable test evidence is temporary local data, including the shared SQLite journal. The exported records use synthetic IDs and values.
* `desktop_reference.py` executes selected installed decision functions in memory with controlled dependencies. `sdk_reference.py` runs selected SDK and UI builders and the installed callback dispatcher. Archive hashes are pinned. No entire application bundle or Electron session starts. The SDK comparison checks request bodies and the supplied callback results. Other field sets come from the source catalog. The redacted historical corpus is compared by shape only.
* The mock applies conditional inputs deliberately. It models eligible local rows, a caller-held late arrival, a fresh control address, supplied steps and two open child invocation hooks. One selected renderer snapshot can have multiple manager writes. A removed manager entry never reaches the adapter. The supplied branch outcomes are independent of the adapter’s responses. They do not model an active UI’s scheduling, retries, cancellation success or backend timing.
* The report separates the first sample of each control from additional variants. A host-only or unavailable route can yield an accurate refusal and still lack a native mapping. A typed command crossing the binding does not demonstrate native support. A projected hook answer does not prove receipt or execution. Empty handler bodies use supplied host callbacks. UI dialogs, arbitrary edits, hot settings, unsupported permission changes and host-managed state are not emulated.
* For reproduction the helper validates journal ordering, all control keys and directions, field-set drift, exact projections, source comparisons and links. Its process trace covers exec, connection, send, bind, listen and signal calls on the isolated Bun runner. See the linked focused integration test for deterministic routing checks. No broad repository validation or release workflow belongs to this reproduction.
* The older live queue trials used hand-assembled frames that differ from the installed decisions. In particular one old test split a single user ID into two native inputs, and another omitted a held sibling. The [failure register](failures.md) distinguishes both source-verified branches from the measured [live trials](matrix.html). Real grouped pickup required an open root question. A caller-held late arrival stayed outside the group.

## Controlled native trials

The [typed client](desktop-client.ts) is shared by the [matrix](matrix.py) and [task cases](task_trials.py). The default task script checks the installed manager builder offline. Live runs require explicit flags, an installed, authenticated AGY subscription and an isolated synthetic workspace. They may consume subscription quota. Review the allowlist and current installed version before running. [Wire capture](wire_capture.py) is isolated test instrumentation. Keep all per-run traces outside a checkout. Only reviewed aggregate evidence belongs here.

## Coordinated behavior suite

[Run provenance and the first-visible-event regression](provenance.md) · [Behavior report](behavior.html)

From this directory, run the following for the isolated offline cases. No live backend is started by default.

```sh
seatd-pipe --group checks --kind worker --ephemeral -- ./batch.py
```

### Continue an existing review

The old unrestricted live sweep is disabled. Current continuations require the saved batch, its prepared private Desktop fixture and the read-only AGY roster. The installed roster offered Helium Low, Medium, High and XHigh. The runner uses only `gemini-helium-low`. It checks the native argv and initialization before forwarding input and confirms the actual planner from the resulting transcript. It does not use alternate models to fill coverage.

To regenerate the report and check the retained evidence without starting an application or a model turn, run this from the catalog directory.

```sh
seatd-pipe --group checks --kind worker --ephemeral -- ./batch.py \
  --resume-from "$PREVIOUS_BATCH" --roster "$ROSTER_BATCH" \
  --display-profile "$ISOLATED_DESKTOP" --remaining reconcile
```

* Replace `reconcile` with `withdrawal` for the offline withdrawal regressions. For an authorized targeted graphical test, specify only unresolved cases. For example, `--remaining ordinary question` exercises both physical Send Now buttons. Real prompts consume subscription quota. The launcher restricts the isolated session to Helium Low and the disposable project. It will stop if it cannot verify the requested scope.
* A private Xvfb fixture requires a separate user data directory, managed wrapper and validated launcher paths. Per-session AGY stores remain separate. The wrapper passes inherited file descriptors to a private socket, checks the calling profile and rejects other models. The graphical stage uses the existing trusted folder. Neither a personal display nor an unrelated session is eligible.
* Open `behavior.html` in the new private run directory or read `behavior.json`. [History reconciliation](batch_history.py) groups by mode and stable case, preserving older failures and original source digests. [Evidence readback](batch_followthrough.py) can resolve an early snapshot against the complete owner transcript and SQLite journal without sending another message. Every row carries the source number and measurement scope. The runner also retains a raw incremental `stages.json` and start and end manifests. Count individual assertions separately from turns, models and wire capabilities.
* A successful assertion about a negative reply tests correlation and safe failure. It does not turn the corresponding operation into a native success. A failed grouping check stays failed even if all messages eventually finish. The earlier PTY picker and two-model cases retain their original evidence.
* `./batch.py --self-test` checks continuation and failure handling without launching a model. Keep private profiles, raw evidence and screenshots outside the repository. Only reviewed aggregate evidence belongs here.

### Native pending input continuation

Run from this directory with the saved user-only fixtures. The following command can use the existing AGY subscription for unresolved cases. The runner keeps successful prior results under their original source digests.

```sh
seatd-pipe --group checks --kind worker --ephemeral -- ./batch.py \
  --resume-from "$PREVIOUS_BATCH" --roster "$ROSTER_BATCH" \
  --display-profile "$ISOLATED_DESKTOP" --picker-profile "$ISOLATED_TERMINAL" \
  --remaining native-steer
```

[The steering stage](batch_steer.py) checks the pinned renderer and Desktop SDK, focused offline binding scenarios, the native pending rows, the user-step transcript and real private-window clicks. The opted-in interactive launcher starts one isolated terminal owner with a verified model. The print and interactive results stay separate. [Read the evidence boundaries](provenance.md) before interpreting per-UUID starts or cancellation results.

### Staged Desktop entry

Run from this directory using the existing approved, private display and picker fixtures. This continuation uses the current AGY subscription only for Gemini Helium Low. It requires the installed managed Splice launcher, local AGY login, isolated workspace mounts and an earlier successful Helium planner observation. It does not install anything over a personal binary.

```sh
seatd-pipe --group checks --kind worker --ephemeral -- ./batch.py \
  --resume-from "$PREVIOUS_BATCH" --roster "$ROSTER_BATCH" \
  --display-profile "$DISPLAY_FIXTURE" --picker-profile "$PICKER_FIXTURE" \
  --remaining standard
```

[The runner](batch_standard.py) checks the Desktop builder corpus, framing and binding before it stages the production pipe in a private mount. It invokes the managed launcher with the original Desktop model alias and low effort. The executable that would otherwise start Claude is inaccessible in the test namespace. The guard verifies the installed binary in both ancestor processes, the launcher arguments, the translator stand-in, the AGY binary and model settings. It checks native planner records separately. The test harness owns the disposable launch environment. No Desktop flag selects a wire.

Read the **standard** rows independently of earlier explicit PTY and print runs. A control response proves correlation only. Follow the named semantic assertions for actual owner outcomes. The standard fixture excludes competing providers, a second model, unpinned subagents, external connector accounts and changes to a personal workspace. The [one-use parent picker trial](provenance.md#one-parent-with-two-running-shell-commands) recorded a separate, scoped authorization. It ended before sending the model change. Use the saved report for review. Native-address resume and reopening a Desktop history entry are separate tests.

### Tool discovery

[Launch policy and native loading](tool-lookup.html) links the installed Desktop and AGY catalogs to fourteen operation variants. The [generator](tool_lookup.py) runs last in the static catalog build. [Trace the decision](provenance.md#native-lookup-and-the-first-planner-call) from the host launcher into the native MCP client. The heading **Ordinary** in the [batch report](behavior.html) selects first-turn cases without tool recipes. Earlier path-directed diagnostic tests remain separate. The managed entry uses the same host decision for real UI and typed-caller checks.

The standard path keeps SDK registration private to the AGY owner. Desktop's own ccd servers retain their original addresses. The controlled registration case checks the two namespaces before sending a prompt. See [first-turn discovery and the verified outcomes](failures.md#first-turn-discovery).

To rebuild the searchable private and sanitized views from completed evidence, run the following command here. It reads prior stage files and regenerates the two report views and index. It never launches Desktop or a model. The check reconciles source hashes, original and reused assertions, the 734 catalog identifiers, the fourteen lookup mappings, internal links and privacy markers.

```sh
seatd-pipe --group checks --kind worker --ephemeral -- python3 -B batch_views.py "$FINISHED_BATCH"
```

## Production mapping source

From the repository root, run `bun scripts/desktop-mapping.ts` to emit the two pure TypeScript modules. The pipe and multicall builds compare both modules byte for byte with fresh output in memory. Run `bun scripts/desktop-mapping.ts --check` for the same read-only comparison. The script never updates `scripts/desktop-mapping.review.json`, which holds the reviewed control binding digest, the two emitted-source digests and the entry, binding and wire module digests. Review changes to those entry points before updating their SHA-256 values, including formatting changes. The binding digest covers the UTF-8 JSON encoding of the array of control ID and intent pairs, sorted by ID without whitespace.

The compiler consumes the directional control vocabulary, 16 command mappings, user priority mapping, lifecycle states and nine field copies. These include native picker selection and observation, task and queue targets, permission and MCP requests and facts replies. The interactive translator leaves local diagnostics in the journal while preserving correlated control replies and native terminal events. Print retains its own framing. Copy keys are destination fields and values are typed source fields. Envelope identity and native picker provenance are fixed. Documentation and mechanism descriptions are inert. Catalog regeneration preserves copies by row ID and intent.

The endpoint still validates payloads, owns approval exchanges and drives the native terminal. The picker observation projects the existing confirmed target. The projections do not establish that the shared binding, device lifecycle or terminal interaction are stateless.
