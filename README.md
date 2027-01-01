# Seatd

**A general, fractal program runtime — a program for any program.** Seatd supervises processes, terminals, structured pipes and OS sandboxes, and coordinates adaptive multi-stage decisions across command-line tools, persistent GPU/RPC services, coding and analyst agents, evaluation worlds and **nested Seatd programs** from verified evidence.

Every node in a Seatd program can itself be a **full-functioning Seatd program** — an inline `cluster` or `fragment`, a concurrent multi-slot `@seatd/gym` `LessonPlan` batch, a parallel child loop waking its parent via `seatd keyed` / `seatd awake`, or a child `Source` / `ProgramPlan` synthesized at runtime by an agent and verified against an immutable parent `CheckObjective` via `attach`. Instead of hardcoding rigid conveyor-belt pipelines, you build a **living, multi-day organism** around a small deterministic core: it **expands organically** (spawning specialist agents, candidate deterministic gates, new training loops and nested Seatd programs) when an iteration hits a hard problem, **contracts back to a single verified receipt** when branches finish, co-evolves its **computational topology alongside model weights** so the program can have a genuinely new shape days later, and uses independent exams plus causal transfer credit (`@seatd/signals` `transfer@1`) so it improves itself without ever being able to redefine what improvement means.

[Developer guide](docs/development.md) · [Program SDK](docs/program-sdk.md) · [Developer wiki](wiki/Home.md) · [Glossary](docs/glossary.md) · [Offline handbook](docs/handbook.html) · [Install](docs/getting-started.md) · [Reference](docs/README.md)

## Three layers, open by design

Seatd separates **process supervision**, **reactive coordination**, and **domain libraries** so nothing in the platform boxes in what you can build:

| Layer | Workspaces | What it gives you |
| --- | --- | --- |
| **Layer 0 — Process, terminal, stream & sandbox supervision** | `seatd-daemon`, `seatd-holder`, `seatd-pipe`, `seatd-web`, `@seatd/host`, `@seatd/screen-engine`, `@seatd/pipe-adapter` | Persistent PTY seats that survive daemon restarts (`rio-vt` Rust screen engine), lossless Pipe Stream v2 journals, `systemd` resource slices, `bwrap` / Seatbelt OS confinement (`isolate`), single-turn `SEATD_BROKER_FD` grants, and protocol drivers (`stdio`, `jsonl`, `acp`, `agy`, `codex`, or custom executables). |
| **Layer 1 — Universal reactive program kernel** | `@seatd/program`, `apps/programs`, `@seatd/client` | Build-time TypeScript DSL (`program`, `cluster`, `cap.program`, `cap.service`, `cap.stream`, `callerAction`, `programAction`, `reduce`, `on`, `spec`, `scope.keyed`, `awakeable`, `attach`, `fragments`) lowered into pure `ProgramPlan` JSON data. Drives any combination of executables and long-lived services with durable operation claims, verified receipts, read-only `tap` projections, and zero-dispatch offline replay. Layer 1 hardcodes zero domain nouns. |
| **Layer 2 — Extensible domain libraries** | `@seatd/gym`, `@seatd/signals`, and your own domain packages | Multi-role environments, sealed `examiner` grading, `native` / `interactive` / `evaluate` lessons, repeatable `trials`, signed causal model credit (`isolated@1`, `shared@1`, `weighted@1`, `transfer@1`), and training export/consumption ledgers in an external `signals.sqlite`. Every Layer-2 construct compiles to Layer-1 plans and read-only taps — so multi-stage pipelines (dense continuous warmup, teacher caches, benchmark gates, closed-loop episodes, graduation) stay inside Seatd, and new modalities extend Layer 2 cleanly instead of falling back to ad-hoc outer glue scripts. |

[Message delivery](docs/cli-reference.md#sendmessage-and-deliverystatus): a saved message wakes its own seat. Idle queues no longer run a one-second scan. Send now can prioritize a held terminal turn without clearing a draft or interrupting a later turn.

[Desktop pipe inbox](docs/desktop-pipe-bridge.md): Send now waits for the bridge to confirm whether a queued message entered or was taken back. Only a confirmed withdrawal permits a priority resend.

[Claude Desktop and AGY](docs/pipe-drivers.md#desktop-operation-binding) own their respective queues and decisions. See [AGY synchronized repaint and fallback](docs/pipe-drivers.md#agy-terminal-repaint) for native library requirements and limits. Run `bun run check:pipe-ownership` to check their translation boundary and replay the regression cases offline.

## 60-second quickstart

A warehouse scanner sends `ab-123`. One program normalizes the label; another checks it. Now drop a digit. The commands still run, but the shipment must stop.

From this checkout with the current [Seatd package](docs/getting-started.md#installing-from-a-release-archive), Bun 1.4.5, Bash, `tr` and `grep` on PATH:

```sh
bash examples/workflows/dispatch.sh
```

```text
ab-123 → AB-123 → label.valid → success
ab-12 → AB-12 → label.invalid → failure
```

The script runs both cases in a private temporary directory, verifies their decisions by replay and cleans up. No daemon or account required. [Read the complete example](wiki/Dispatch.md).

```mermaid
flowchart LR
  A[Parcel ID] --> B[Seatd requests normalization]
  B --> C[tr]
  C -->|prepared label| D[Seatd requests validation]
  D --> E[grep]
  E -->|match| F[Accept]
  E -->|no match| G[Reject]
  E -.->|reply lost| H[Recover evidence]
```

A pipeline can transform the text. Seatd also tells you **which operation was claimed, which result justified the decision and what remains unknown**. A missing reply is not a rejection or permission to repeat a write. [Recover a lost reply](wiki/First-Run.md).

## What can you build?

| Goal | Start here |
| --- | --- |
| React to typed results from executables and persistent services | [Write a program](wiki/Programming.md), [Program SDK](docs/program-sdk.md) and [managed workers & services](wiki/Managed-Lab.md) |
| Run multi-role evaluations, interactive episodes and multi-stage training curricula | [Gym and evaluation](wiki/Gym-and-Evaluation.md), [Signals and credit](wiki/Signals-and-Credit.md) and [Extending Seatd](wiki/Extending-Seatd.md) |
| Review Claude Desktop and AGY support | [Ownership rules and checks](rules.md), [launch and controls](docs/pipe-drivers.md#desktop-operation-binding), [versioned catalog](docs/desktop-agy-contract/README.md) and [verified cases and limitations](docs/desktop-agy-contract/failures.md) |
| Build custom domain libraries, new modality schemas or executable pipe adapters | [Developing on and extending Seatd](docs/development.md) and [Pipe adapter contracts](docs/pipe-drivers.md) |
| Run several jobs against a limited resource or shared GPU/RPC pool | [Bound concurrency and withdraw one job](wiki/Concurrency.md) |
| Coordinate a tree of programs | [Attach children and transfer a trigger](wiki/Delegation.md) |
| Watch work without controlling it | [Grant a reader specific fields](wiki/Observers.md) or [follow pipe events](docs/pipe-events.md) |
| Supervise shells, services and coding agents | [Run a terminal seat](wiki/Quickstart.md), [drive a fleet](wiki/Agent-Fleet-Recipes.md) or [integrate over pipes](wiki/Desktop-Pipe-Seats.md) |
| Find out what happened after a crash | [Inspect a run](wiki/Operations.md) or [diagnose a seat](wiki/Troubleshooting.md) |

## Architecture at a glance

A **seat** identifies a running program. Terminal seats have a PTY and a readable screen. Pipe seats keep a stream interface. The separate holder can keep its PTYs alive through daemon restarts; pipe launchers can re-register surviving processes. Neither is a promise of survival through reboot.

A **run** records a decision process. It may outlast a worker, borrow a shared service across turns or wait for several producers. One daemon manages both seats and runs. A program store fault leaves terminal seats available. [Upgrading from 0.4.0?](docs/deployment.md) Stop the separate program writer first. Fixture simulation and replay from files are offline. [Architecture](docs/architecture.md) · [Developer guide](docs/development.md) · [Deployment](docs/deployment.md)

## Write a program

Run a command as it is, or give Seatd a TypeScript program that reacts to evidence. A workflow is just one kind of program. A shared service can outlive a request; an attended program can wait for an editor; a curriculum can coordinate warmup, sealed benchmarks and interactive rollouts end to end.

```sh
seatd run --id shell1 bash
seatd attach shell1
# After detaching:
seatd stop shell1

seatd check examples/programs/dispatch.ts
seatd run examples/programs/dispatch.ts ab-123 --id shipment7
seatd inspect shipment7
seatd run --program examples/programs/delayed-label.ts --input '{"label":"ab-123"}'
```

Import from `@seatd/program` (and Layer-2 helpers from `@seatd/gym` and `@seatd/signals`). Use `cap.program` for an owned executable, `cap.service` for a shared persistent worker, or `callerAction` / `programAction` when the caller or launch objective supplies execution. Build a plan only when you need a portable artifact. A caller with its own evidence requirements can supply `--objective FILE`. [Write rules](wiki/Language.md) · [Run a service or ask a person](wiki/Managed-Lab.md) · [Program SDK](docs/program-sdk.md) · [Recovery](wiki/Operations.md)

To watch a seat without receiving every output notification, run `seatd --json subscribe worker-1 --events exited,idle`. For a snapshot, `seatd --json list` and `seatd --json status worker-1` report how long a live seat has been quiet. [Subscription filters](docs/cli-reference.md#subscribe)

Run `seatd console` in the owner's login session to open the [local program console](docs/program-console.md). Inspect the process map, follow recorded events, answer decisions or callbacks, and message an owned terminal. Keep the printed URL private.

## Status and platforms

Seatd is pre-1.0 (version 0.5.2). See the [upgrade and rollback notes](docs/releases/0.5.2.md). Wire protocol 1 remains backward-compatible. Release archives include the runtime. The examples use Bun separately for their local tools.

| Release target | Requirements |
| --- | --- |
| Linux x86_64 / arm64 | glibc 2.39+ / 2.41+ respectively, libstdc++; user systemd for capped seats |
| Apple silicon | macOS 13+, launchd; group limits measured, not enforced |
| Intel Mac | Cross-built and exercised under Rosetta, not proven on Intel hardware |
| Windows | Not supported |

## Disposable seats and OS confinement

Use [ephemeral seats](docs/cli-reference.md#isolate) for trusted commands that need a clean workspace; native ephemeral seats still have host access. When untrusted code must not reach host credentials or sockets, use [OS confinement (`isolate`)](wiki/Portability.md#os-confinement-isolate-and-seatd_broker_fd) (`bwrap` on Linux, Seatbelt `sandbox-exec` on macOS, `deniedPaths`, and single-turn `SEATD_BROKER_FD` grants) or a [confined Core WebAssembly transform](wiki/Portability.md#use-a-confined-transform-for-a-bounded-text-operation). [Security policy](SECURITY.md)

For tools that need network access but must not read held-out files, use [filesystem masking](docs/development.md#network-and-filesystem-masking). Sandboxed agents keep their network by default. A sandboxed program must opt in with `network: "inherit"`.

## Why seatd instead of tmux

If you need a terminal that stays running, start with the [command map](wiki/Migration-from-tmux.md). Choose Seatd when other programs also need to read screens, send work, share services, grade outcomes or coordinate recovery.

## Documentation

[Developer guide](docs/development.md) · [Wiki](wiki/Home.md) · [CLI cheat sheet](wiki/CLI-Cheat-Sheet.md) · [Technical guides](docs/README.md) · [FAQ](wiki/FAQ.md). For offline reading, download [handbook.html](https://raw.githubusercontent.com/torad-labs/seatd/main/docs/handbook.html) and open it locally.

## Contributing, security and license

Built by [Torad Labs](https://torad.ai/seatd). [Contribute](CONTRIBUTING.md) · [Report a vulnerability privately](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
