# Portable programs and confined transforms

A program can be portable in two different ways. You can reuse its declarations across hosts without installing a library at runtime. Or you can ship a small computation with a fixed execution interface. Use fragments and build modules for the first job, a confined WebAssembly endpoint for the second. Import restrictions on trusted TypeScript do not turn it into a sandbox.

## Compose a measurement with a decision

A meter reports whether a lamp is lit. A release check needs a lit lamp, but a recording needs only a measurement. Both consume the same event. Only the terminal rule differs.

```ts
on({ when: "measured", stops: ["success", "failure"] }, sample =>
  sample.lit ? stop("success") : stop("failure"),
)
```

For a recording, replace that rule with `on({ when: "measured", stops: ["success"] }, () => stop("success"))`. The [complete example](https://github.com/torad-labs/seatd/blob/main/examples/workflows/portable/lamp.ts) imports the constructors from `@seatd/program` and composes the meter and reader using `@seatd/program/fragments`.

## Understand what gets renamed

Wrapping a program as a fragment gives private state and rule names a prefix. In the direct example, `lamp` becomes `meter.lamp`. The public action `inspect`, event `measured` and field `lit` keep their names. Fragments communicate through events rather than reading each other's private keys.

- Use distinct instance names. Siblings `input` and `input.fast` overlap; compose the inner part first or choose unrelated names.
- One reducer and one controller can share an event. Two controllers for `measured` conflict even with different prefixes. Put the decision in one controller. The same one-owner rule applies to reducers.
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
seatd build shipping.ts --objective labels.json --modules modules.json --map shipping.map -o shipping.plan
seatd test shipping.plan unreadable.json --objective labels.json > shipping.history
seatd replay shipping.plan shipping.history --objective labels.json
```

Only build takes `--modules`. The same descriptor array is the second argument to `buildSource` . The map explains the plan digest, implementation pins, generated names, reads and assumptions. It does not grant permissions. Verification and replay use the plan and objective, not the authoring library.

If resolution fails, match the entire import string, including any subpath. Use ABI 1, supply each name once and do not override `@seatd/program` or its subpaths. Project-relative imports must stay under the entry directory and outside `node_modules`. Supplied modules should import dependencies by their exact registered names. Dynamic imports and runtime `require` are not supported. The builder does not install missing packages.

Build runs trusted source. Keep executable placement and adapter configuration separate: moving the plan does not install programs or make a host-specific endpoint portable.

## Compose capabilities and clusters

A `ProgramPlan` can declare multiple heterogeneous capabilities (`@seatd/program/capabilities`) and wire them into a single `cluster` (`@seatd/program`) with a shared budget and deterministic reverse-dependency drain order:

| Capability kind | Constructor | Purpose |
| --- | --- | --- |
| Ordinary command | `cap.program(id, {cmd, io: "stdio", actions})` | Map approved fields to stdin, literal arguments and environment. |
| Persistent process | `cap.program(id, {cmd, io: "jsonl", actions})` | Correlate replies with requests. |
| Terminal or agent | `cap.program(id, {cmd, io: "pty", actions})` or `io: "agent"` | Wait for the bound episode or conversational turn. |
| Shared provider | `cap.service(id, config).client(name, grant)` | Pin a revision and a bounded ticket. |
| Daemon stream | `cap.stream(id, {source, events})` | Select only named observations; preserve gaps. |

Use `cluster(name, {seats, clients, wires, budget, rules})` for a bounded group. Dependencies drain in reverse order. Admission checks the whole declared native tool set and rejects a missing executable before the first effect. A fragment may stop its enclosing program only when the host names its instance in `compose(name, parts, {terminals})`.

## Layer-2 packages: `@seatd/signals` and `@seatd/gym`

`@seatd/gym` exposes `environment`, `lesson`, `episode`, `exercise`, `wrap`, `native`, `interactive`, `prepare`, `trials` and `view`. Reuse the participant’s rules; substitute only the authorized environment bindings. A separate examiner certifies the outcome after cleanup. A valid zero is a result; an interrupted attempt is not. `trialCounts` retains the operational denominator and exclusions.

`@seatd/signals/subscriber` reads grants derived from the admitted binding. Call `reader.follow(run, plan)` (or `observeProgram`) before catching up. A delayed check refers to the exact applied subject. Changing a rule creates a new view, never a new execution. Because both packages are pure Layer-2 libraries over `@seatd/program` and read-only taps, the replay core needs neither optional library, and new domain libraries or modality schemas can be added alongside them without changing the daemon.

See [Extending Seatd](Extending-Seatd.md) and [portable recipes](https://github.com/torad-labs/seatd/blob/main/examples/workflows/portable/README.md).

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
- Standard host credential directories (`.claude`, `.splice`, `.ssh`, `.config`, `.gnupg`, `.aws`, `.seatd-pipes`, `Library/Keychains`) are excluded automatically alongside any caller-supplied `deniedPaths`.
- When `hasBrokerFd: true`, the host attaches a pre-connected `AF_UNIX` socketpair as `SEATD_BROKER_FD` bound to a single-turn `(run, realm, launchKey, epoch)` grant. Aborting, revoking, or retiring the turn severs the host end immediately.

## Use a confined transform for a bounded text operation

When the work itself must travel with the plan, a program objective can pin a Core WebAssembly module or OS confinement. The host uses `confinedEndpoint` from the reactions API, not an extra import in the portable entry. Here `bytes` is a `Uint8Array` of compiled module bytes:

```ts
import { confinedEndpoint } from "@seatd/program/reactions";

const objective = {
  action: "transform",
  timeoutMs: 10000,
  endpoint: confinedEndpoint({ id: "copy", bytes, cleanupMs: 2000 }),
};
```

Use exactly those three objective fields. There are no additional actions or settlement duties. In a program with several capabilities, declare the endpoint as a `transform-wasm` capability and request its `transform` action. Each such capability transforms the run's subject once, and a finished transform is the first outcome its effect declares. An enclosing parent can request this objective at an extension port and check the returned artifact itself. Use the scoped managed service, not a local outbox.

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

Use authenticated `show` for the artifact ID, content and digest, or `links` on the parent after a child returns. When several capabilities have returned one, `show` gives the last as `artifact` and all of them as `artifacts`. Cancellation fences writes before retirement. Recovery can recover a committed artifact after a lost reply; an interrupted claim without a committed artifact is quarantined rather than transformed a second time. See the [confined module examples](https://github.com/torad-labs/seatd/blob/main/apps/programs/e2e/confined.e2e.test.ts) and [child artifact return](https://github.com/torad-labs/seatd/blob/main/apps/programs/e2e/confined-return.e2e.test.ts).

---

[Observers and choices](Observers.md) · [Overview](Programming.md) · [Operations](Operations.md)
