# Seatd

**Run programs together and decide what happens next from what they actually did.** Seatd is an orchestration runtime for command-line tools, services, interactive agents and other Seatd programs. It keeps track of the work, the evidence each program returned and the decisions that followed.

[Try a program](wiki/Dispatch.md) · [Developer wiki](wiki/Home.md) · [Glossary](docs/glossary.md) · [Offline handbook](docs/handbook.html) · [Install](docs/getting-started.md) · [Reference](docs/README.md)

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
| React to typed results from existing executables | [Write a program](wiki/Programming.md) and [connect a managed worker](wiki/Managed-Lab.md) |
| Run several jobs against a limited resource | [Bound concurrency and withdraw one job](wiki/Concurrency.md) |
| Coordinate a tree of programs | [Attach children and transfer a trigger](wiki/Delegation.md) |
| Watch work without controlling it | [Grant a reader specific fields](wiki/Observers.md) or [follow pipe events](docs/pipe-events.md) |
| Supervise shells, services and agents | [Run a terminal seat](wiki/Quickstart.md), [drive a fleet](wiki/Agent-Fleet-Recipes.md) or [integrate over pipes](wiki/Desktop-Pipe-Seats.md) |
| Find out what happened after a crash | [Inspect a run](wiki/Operations.md) or [diagnose a seat](wiki/Troubleshooting.md) |

## Architecture at a glance

A **seat** identifies a running program. Terminal seats have a PTY and a readable screen. Pipe seats keep a stream interface. The separate holder can keep its PTYs alive through daemon restarts; pipe launchers can re-register surviving processes. Neither is a promise of survival through reboot.

A **run** records a decision process. It may outlast a worker or wait for several producers. One daemon manages both seats and runs. Fixture simulation and replay from files are offline. [Architecture](docs/architecture.md) · [Deployment](docs/deployment.md)

## Write a program

Run a command as it is, or give Seatd a TypeScript program that reacts to evidence. A workflow is just one kind of program. A shared service can outlive a request; an attended program can wait for an editor.

```sh
seatd run --id shell1 bash
seatd attach shell1
# After detaching:
seatd stop shell1

seatd check examples/programs/dispatch.ts
seatd run examples/programs/dispatch.ts ab-123 --id shipment7
seatd inspect shipment7
```

Import from `@seatd/program`. Use `cap.program` for an executable or `callerAction` for work the caller handles without a seat. Build a plan only when you need a portable artifact. A caller with its own evidence requirements can supply `--objective FILE`. [Write rules](wiki/Language.md) · [Run a service or ask a person](wiki/Managed-Lab.md) · [Program SDK](docs/program-sdk.md) · [Recovery](wiki/Operations.md)

## Status and platforms

Seatd is pre-1.0 (version 0.4.0). Wire protocol 1 remains backward-compatible. Release archives include the runtime. The examples use Bun separately for their local tools.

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
