# Portable programs and confined transforms

A program can be portable in two different ways. You can reuse its declarations across hosts without installing a library at runtime. Or you can ship a small computation with a fixed execution interface. Use fragments and build modules for the first job, a confined WebAssembly endpoint for the second. Import restrictions on trusted TypeScript do not turn it into a sandbox.

## Compose a measurement with a decision

Suppose a scanner reports whether a label is legible. A shipping host requires legibility, but an inventory host only needs to know that the scan completed. Keep the action and measurement common. Give each host its own interpretation of the result.

```ts
import { compose, effectPort, fragment } from "@seatd/workflow/fragments";
import { on, program, reduce } from "@seatd/workflow/program";

const scan = effectPort("scan", {
  input: { label: "string" },
  outcomes: { scanned: { legible: "boolean" } },
});
const result = scan.result("scanned");

const capture = program({
  name: "capture",
  initial: { code: "" },
  reducers: [
    reduce({ id: "load", when: "program.started" }, { code: "subject" }),
  ],
  rules: [
    on({ id: "read", when: "program.started" }, () =>
      scan.request({ label: "code" }),
    ),
  ],
});

const release = program({
  name: "release",
  initial: { ok: false },
  reducers: [result.reduce("save", { ok: "legible" })],
  rules: [
    on({ id: "finish", when: result.when }, ({ choose, stop }) =>
      choose("ok", { yes: stop("success"), no: stop("failure") }),
    ),
  ],
});

export default compose("shipping", [
  fragment("scanner", capture),
  fragment("gate", release),
]);
```

Read the mappings in opposite directions. In `scan.request({ label: "code" })` the public input `label` reads local state `code`. In `result.reduce("save", { ok: "legible" })` the local state `ok` receives public field `legible`. The reducer runs before the controller for that event, so the choice uses the new reading.

The independent objective still has to authorize the request and identify the proof:

```json
{
  "action": "scan",
  "timeoutMs": 10000,
  "contract": {
    "scope": "labels",
    "limit": 1,
    "proof": "scanned",
    "effects": {
      "scan": {
        "input": { "label": "string" },
        "outcomes": { "scanned": { "legible": "boolean" } }
      }
    }
  }
}
```

For subject `box7` the request payload is `{"label":"box7"}`. With the following simulation fixture, the shipping program finishes with `failure`:

```json
{
  "subject": "box7",
  "reports": [
    {"application":"reading7","outcome":"scanned","fields":{"legible":false}}
  ]
}
```

For an inventory program, replace the `finish` rule with `on({ id: "finish", when: result.when }, ({ stop }) => stop("success"))`. The same reading now succeeds. Both programs still require the `scanned` proof. Neither one changes the reading.

## Understand what gets renamed

`fragment(instance, source)` takes a snapshot. `compose(name, parts)` flattens those snapshots into one source, not a set of independently scheduled programs. In the shipping example:

| Declaration | Composed name |
| --- | --- |
| Local state `code` and `ok` | `scanner.code` and `gate.ok` |
| Controller `read` and reducer `save` | `scanner.read` and `gate.save` |
| Action `scan`, event `scanned`, fields `label` and `legible` | Unchanged |

Wrapping the composed source in `fragment("outer", shipping)` adds another prefix, for example `outer.gate.ok`. Request reads, patches and choice fields follow their local state. A fragment cannot read a sibling's local key by guessing its qualified name. Exchange data through declared events.

- Use distinct instance names. Siblings `input` and `input.fast` overlap; compose the inner part first or choose unrelated names.
- One reducer and one controller can share an event. Two controllers for `scanned` conflict even with different prefixes. Put the decision in one controller. The same one-owner rule applies to reducers.
- Use distinct reducer and controller IDs. Keep fully qualified names within 128 characters, starting with a letter and using letters, digits, dots, underscores or hyphens.
- Fragments may contribute distinct named capabilities in a multi-capability program (`caps`); they are merged automatically while conflicting definitions for the same capability ID or a single-endpoint disagreement are rejected. Keep deployment choices in the independent objective.

Compare the shipped [lamp definition](https://github.com/torad-labs/seatd/blob/main/examples/workflows/portable/lamp.ts), [direct entry](https://github.com/torad-labs/seatd/blob/main/examples/workflows/portable/direct.ts), [wrapped entry](https://github.com/torad-labs/seatd/blob/main/examples/workflows/portable/wrapped.ts) and [nested entry](https://github.com/torad-labs/seatd/blob/main/examples/workflows/portable/nested.ts). A dark lamp fails the direct and nested hosts but passes the recording wrapper.

## Supply an exact authoring module

For a helper shared across projects, give the builder trusted TypeScript source under an exact name. For example, `modules.json` could contain:

```json
[
  {
    "name": "@example/labels",
    "abi": 1,
    "source": "export const scannerName = 'scanner';"
  }
]
```

In the entry, statically import `{ scannerName }` from `"@example/labels"` and use `fragment(scannerName, capture)`. Build that variant, simulate the fixture and replay the resulting history:

```sh
seatd workflow build shipping.ts --spec labels.json --modules modules.json --map shipping.map -o shipping.plan
seatd workflow test shipping.plan unreadable.json --spec labels.json > shipping.history
seatd workflow replay shipping.plan shipping.history --spec labels.json
```

Only build takes `--modules`. The same descriptor array is the second argument to `buildSource` or `buildWorkflow`. The map explains the plan digest, implementation pins, generated names, reads and assumptions. It does not grant permissions. Verification and replay use the plan and objective, not the authoring library.

If resolution fails, match the entire import string, including any subpath. Use ABI 1, supply each name once and do not override `@seatd/workflow` or its subpaths. Project-relative imports must stay under the entry directory and outside `node_modules`. Supplied modules should import dependencies by their exact registered names. Dynamic imports and runtime `require` are not supported. The builder does not install missing packages.

Build runs trusted source. Keep executable placement and adapter configuration separate: moving the plan does not install programs or make a host-specific endpoint portable.

## Compose capabilities and clusters

A `ProgramPlan` v2 program can declare multiple heterogeneous capabilities (`@seatd/workflow/capabilities`) and wire them into a single `cluster` (`@seatd/workflow/cluster`) with a shared budget and deterministic reverse-dependency drain order:

| Capability kind | Constructor | Purpose |
| --- | --- | --- |
| `pipe-tool` | `cap.endpoint(id, { kind: "pipe-tool", mode, endpoint })` | Managed pipe process for deterministic tools and utilities. |
| `pipe-agent` | `cap.endpoint(id, { kind: "pipe-agent", mode, endpoint })` | Managed pipe agent implementing the `seatd/agent-turn@1` catalog interface with turn provenance. |
| `terminal` | `cap.endpoint(id, { kind: "terminal", mode, endpoint })` | Interactive PTY seat bound to a workflow capability. |
| `service` | `cap.service(id, { mode, revision, capacity, queue, actions })` | Shared provider issuing concurrent tickets with bounded capacity and queue slots. |
| `daemon-stream` | `cap.stream(id, { source, events })` | Read-only (`observe`) subscription to daemon lifecycle or activity events. |
| `transform-wasm` | `cap.endpoint(id, { kind: "transform-wasm", mode, endpoint })` | Confined Core WebAssembly text transform (see below). |

Binding modes (`"observe" | "shared-service" | "partitioned" | "exclusive" | "admin"`) state how each capability is held. `cluster(name, { caps, wires?, budget, drainOrder?, fragments? })` computes `drainOrder` automatically from `dependsOn` so dependents drain before their dependencies.

## Layer-2 packages: `@seatd/signals` and `@seatd/gym`

Two pure Layer-2 packages build on top of `ProgramPlan` v2 without adding domain tables to `workflows.sqlite`:

- **`@seatd/signals`** (`@seatd/signals/types`, `./rules`, `./memory`, `./sqlite`, `./subscriber`): `SignalSubscriber` reads post-commit tap deltas (`deltas` / `ack`) into a `MemorySignalStore` or `SqliteSignalStore` and evaluates `SignalRule` mappings into labels, exclusions and credit allocations. Conflicting annotations arrive with `sign: -1` so downstream totals retract cleanly while `workflows.sqlite` stays domain-blind.
- **`@seatd/gym`** (`@seatd/gym`, `@seatd/gym/views`): constructs structured multi-role environments (`environment`, `prepare`, `trials`, `lesson`, `exercise`, `wrapExercise`) with strict role separation:
  - `ParticipantRole` (`pipe-agent` or `policy`) — cannot read sealed fields, invoke sealed actions, or self-certify completion.
  - `WorldRole` (`pipe-tool` or `terminal`, `mode: "exclusive"`) — owns environment reset, step and cleanup.
  - `ServiceRole` — shared concurrent services (`cap.service`).
  - Optional confined `BuilderRole` (`pipe-tool` with `isolate` confinement).
  - Sealed `ExaminerRole` — owns `sealedFields`, `sealedActions`, a `SpecMonitor`, and optional `forbid`/`intercept` routes.
  - `@seatd/gym/views` exports `GymViewProjector` and `toSignalSubscription` to project tap deltas into `training`, `evaluation` or `diagnostics` views via `@seatd/signals`.

The [portable recipes](https://github.com/torad-labs/seatd/blob/main/examples/workflows/portable/README.md) show how to supply `@seatd/gym` at build time: once compiled, the resulting `ProgramPlan` is plain data and runs without `@seatd/gym` installed on the target host.

## OS confinement (`isolate`) and `SEATD_BROKER_FD`

When a capability must run untrusted native code rather than a Core WebAssembly module, pin an OS confinement specification on its endpoint:

```json
{
  "provider": "isolate",
  "profile": "strict",
  "hasBrokerFd": true,
  "deniedPaths": ["/path/to/host/secrets"]
}
```

- **Linux** uses bubblewrap (`bwrap`) with an empty `tmpfs` root and bind-mounted disposable workspace.
- **macOS** uses Seatbelt (`sandbox-exec`) with explicit deny rules for `deniedPaths` and host credential directories.
- Both backends run a **fail-closed preflight** before launch: if the host cannot enforce file denial, launch fails rather than falling back to an unconfined process.
- Standard host credential directories (`.claude`, `.splice`, `.ssh`, `.config`, `.gnupg`, `.aws`, `Library/Keychains`) are excluded automatically alongside any caller-supplied `deniedPaths`.
- When `hasBrokerFd: true`, the host attaches a pre-connected `AF_UNIX` socketpair as `SEATD_BROKER_FD` bound to a single-turn `(run, realm, launchKey, epoch)` grant. Aborting, revoking, or retiring the turn severs the host end immediately.

## Use a confined transform for a bounded text operation

When the work itself must travel with the plan, a Program v2 objective can pin a Core WebAssembly module or OS confinement. The host uses `confinedEndpoint` from the reactions API, not an extra import in the portable entry. Here `bytes` is a `Uint8Array` of compiled module bytes:

```ts
import { confinedEndpoint } from "@seatd/workflow/reactions";

const objective = {
  action: "transform",
  timeoutMs: 10000,
  endpoint: confinedEndpoint({ id: "copy", bytes, cleanupMs: 2000 }),
};
```

Use exactly those three objective fields. There are no additional actions or settlement duties. An enclosing parent can request this objective at an extension port and check the returned artifact itself. Use the scoped managed service, not a local outbox.

This identity transform illustrates the interface in WebAssembly text format. Supply its **binary**, not this text, to the endpoint:

```wat
(module
  (import "seatd" "memory" (memory 1 1))
  (func (export "transform") (param $length i32) (result i32)
    local.get $length))
```

The host writes the UTF-8 subject at offset zero. The guest returns the number of output bytes starting at the same offset. Returning the original length without modifying memory copies the input. For `café` the length is five bytes, not four characters.

| Boundary | Limit |
| --- | --- |
| Module | 1–32,768 bytes, pinned by digest |
| Imports | Only `seatd.memory`, one unshared 64 KiB page, minimum and maximum one |
| Exports | Only `transform(i32) -> i32` |
| Initialization | No start function, tables or private memory |
| Input and output | At most 4,096 UTF-8 bytes each; the memory page size is not the payload allowance |
| Lifetime | Single-use VM and memory; no ambient filesystem, network or system imports |

If linking fails, inspect generated imports and exports, including compiler-added memory exports or runtime initialization. If output fails, check the returned byte count and UTF-8 encoding. A changed binary needs a newly pinned objective and plan.

Use authenticated `show` for the artifact ID, content and digest, or `links` on the parent after a child returns. Cancellation fences writes before retirement. Recovery can recover a committed artifact after a lost reply; an interrupted claim without a committed artifact is quarantined rather than transformed a second time. See the [confined module examples](https://github.com/torad-labs/seatd/blob/main/apps/workflows/e2e/confined.e2e.test.ts) and [child artifact return](https://github.com/torad-labs/seatd/blob/main/apps/workflows/e2e/confined-return.e2e.test.ts).

---

[Observers and choices](Observers.md) · [Overview](Programming.md) · [Operations](Operations.md)
