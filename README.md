# Seatd

**Run programs together and decide what happens next from what they actually did.** Seatd is an orchestration runtime for command-line tools, services, interactive agents and other Seatd programs. It keeps track of the work, the evidence each program returned and the decisions that followed.

[Try a workflow](wiki/Dispatch.md) · [Developer wiki](wiki/Home.md) · [Offline handbook](docs/handbook.html) · [Install](docs/getting-started.md) · [Reference](docs/README.md)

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

The script runs both cases in a private temporary store, verifies their decisions by replay and cleans up. No daemon or account required. [Read the complete example](wiki/Dispatch.md).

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

A pipeline can transform the text. Seatd also tells you **which operation was claimed, which result justified the decision and what remains unknown**. A missing reply is not a rejection or permission to repeat a write. [Try losing a reply](wiki/First-Run.md).

## What can you build?

| Goal | Start here |
| --- | --- |
| React to typed results from existing executables | [Write a program](wiki/Programming.md) and [connect a managed worker](wiki/Managed-Lab.md) |
| Run several jobs against a limited resource | [Bound concurrency and withdraw one job](wiki/Concurrency.md) |
| Coordinate a tree of programs | [Attach children and transfer a trigger](wiki/Delegation.md) |
| Watch work without controlling it | [Grant a reader specific fields](wiki/Observers.md) or [follow pipe events](docs/pipe-events.md) |
| Supervise shells, services and agents | [Run a terminal seat](wiki/Quickstart.md), [drive a fleet](wiki/Agent-Fleet-Recipes.md) or [integrate over pipes](wiki/Desktop-Pipe-Seats.md) |
| Find out what happened after a crash | [Inspect a run](wiki/Operations.md) or [diagnose a seat](wiki/Troubleshooting.md) |

## Architecture at a glance

A **seat** identifies a running program. Terminal seats have a PTY and a readable screen. Pipe seats keep a stream interface. The separate holder can keep its PTYs alive through daemon restarts; pipe launchers can re-register surviving processes. Neither is a promise of survival through reboot.

A **run** records a decision process. It may outlast a worker or wait for several producers. The workflow coordinator and seat daemon are separate services. A local adapter can also drive an offline run without either service. [Architecture](docs/architecture.md) · [Deployment](docs/deployment.md)

## Project workflows

Author trusted TypeScript, build a portable `version: 2` `ProgramPlan`, then check it against the caller's independent objective. Plans unify pure `expr` computations, structured schemas, `emit`, `match`, `chooseMenu`, `awakeable`, `onExit` finalizers, `forbid`/`intercept` routes, stateful `hot`/`cold` `spec` monitors, `scope.keyed`, and heterogeneous `caps`/`cluster` capabilities (`pipe-tool`, `pipe-agent` with `seatd/agent-turn@1`, `terminal`, `service`, `daemon-stream`, `transform-wasm`). Compose reusable declarations at build time or attach separately running children with explicit budgets. [Language](wiki/Language.md) · [Portable programs](wiki/Portability.md) · [Workflow SDK](docs/workflow-sdk.md)

Pure Layer-2 packages build on top of the domain-blind workflow store: `@seatd/signals` projects post-commit tap deltas (including `-1` contradiction retractions) into labels and allocations, and `@seatd/gym` (`@seatd/gym/views`) composes multi-role environments (`ParticipantRole`, `WorldRole`, `ServiceRole`, optional confined `BuilderRole`, and sealed `ExaminerRole`) whose compiled plans run without the authoring library installed.

`seatd workflows` runs the single unified Program v2 engine alongside its daemon. Drained stores are fenced and accepted in place; stores with active pre-cutover workflows fail closed until drained, snapshotted via `seatd workflow drain-copy`, or moved to a fresh root. [Modes and recovery](wiki/Operations.md)

## Status and platforms

Seatd is pre-1.0 (version 0.3.0). Wire protocol 1 remains backward-compatible. Release archives include the runtime. The examples use Bun separately for their adapters.

| Release target | Requirements |
| --- | --- |
| Linux x86_64 / arm64 | glibc 2.39+ / 2.41+ respectively, libstdc++; user systemd for capped seats |
| Apple silicon | macOS 13+, launchd; group limits measured, not enforced |
| Intel Mac | Cross-built and exercised under Rosetta, not proven on Intel hardware |
| Windows | Not supported |

## Disposable seats and OS confinement

Use [ephemeral seats](docs/cli-reference.md#isolate) for trusted commands that need a clean workspace; native ephemeral seats still have host access. When untrusted code must not reach host credentials or sockets, use [OS confinement (`isolate`)](wiki/Portability.md#os-confinement-isolate-and-seatd_broker_fd) (`bwrap` on Linux, Seatbelt `sandbox-exec` on macOS, `deniedPaths`, and single-turn `SEATD_BROKER_FD` grants) or a [confined Core WebAssembly transform](wiki/Portability.md#use-a-confined-transform-for-a-bounded-text-operation). [Security policy](SECURITY.md)

## Why seatd instead of tmux

If you need a terminal that stays running, start with the [command map](wiki/Migration-from-tmux.md). Choose Seatd when other programs also need to read screens, send work, observe outcomes or coordinate recovery.

## Documentation

[Wiki](wiki/Home.md) · [CLI cheat sheet](wiki/CLI-Cheat-Sheet.md) · [Technical guides](docs/README.md) · [FAQ](wiki/FAQ.md). For offline reading, download [handbook.html](https://raw.githubusercontent.com/torad-labs/seatd/main/docs/handbook.html) and open it locally.

## Contributing, security and license

Built by [Torad Labs](https://torad.ai/seatd). [Contribute](CONTRIBUTING.md) · [Report a vulnerability privately](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
