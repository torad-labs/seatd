# Orchestrate any program with Seatd

Seatd is a general, fractal program runtime and orchestrator language — **a program for any program**, where **every node in a Seatd program can itself be a full-functioning Seatd program**. It supervises processes, terminals, structured pipes and OS sandboxes (**Layer 0**), coordinates adaptive multi-stage work across CLIs, persistent GPU/RPC services, coding and analyst agents, replaceable policy models (`choose`), and runtime-synthesized child Seatd programs (`attach`) through a domain-agnostic reactive kernel (**Layer 1**: `@seatd/program`), and ships open domain dialects for environments, sealed evaluation, fail-open diagnosis (`trainingReview`), and causal training signals (**Layer 2**: `@seatd/gym`, `@seatd/signals`).

[Run the dispatch example](Dispatch.md) · [Extend Seatd](Extending-Seatd.md) · [Developer guide](https://github.com/torad-labs/seatd/blob/main/docs/development.md) · [Set up Seatd](Quickstart.md) · [Recover interrupted work](Operations.md)

## One missing digit

A shipping desk gets two labels. The same pair of tools processes both. Only one passes.

```text
             normalize       validate       decision
ab-123   ──► AB-123      ──► match      ──► accept
ab-12    ──► AB-12       ──► no match   ──► reject
```

With the current package, Bash, Bun 1.4.5, `tr` and `grep`, run this from the repository root:

```sh
bash examples/workflows/dispatch.sh
```

No running service required. The [full example](Dispatch.md) includes the rehearsal script. The worker reports a rejection explicitly. If it vanishes before reporting, the right question is different: **did the operation happen?** [Rehearse recovery](First-Run.md) without repeating the work.

## How the pieces fit

| You need to… | Use | What to inspect |
| --- | --- | --- |
| Keep a process available | A named terminal or pipe seat (`seatd-daemon`, `seatd-holder`, `seatd-pipe`) | Process state, `rio-vt` screen or Pipe Stream v2 journal |
| Describe a reactive decision or multi-stage pipeline | `@seatd/program` (`program`, `cluster`, `spec`, `scope.keyed`), checked against an optional caller `--objective` | Verified rules, action/time budget, safety monitors and proof |
| Connect executables, shared GPU/RPC pools or custom protocols | `cap.program` (`stdio`, `jsonl`, `pty`, `agent`), `cap.service` or `@seatd/pipe-adapter` | Operation identity, served ticket revision, typed outcome and application receipt |
| Run sealed evaluations, interactive episodes or causal model credit | `@seatd/gym` (`environment`, `lesson`, `exercise`, `episode`, `trials`) and `@seatd/signals` (`observeProgram`, `SqliteSignalStore`) | Sealed examiner grade, signed (`+1`/`-1`) allocations, exports and consumption leases |
| Coordinate or delegate work at scale | A run, `seatd batch` worklist or attached child program (`seatd link`) in a private store | Journal, capacity, epoch handover, quarantine and zero-dispatch replay |

A seat is not a run. A single run can coordinate several programs and shared services, and an offline run may use no seats at all. A running process is not evidence that its assignment succeeded.

## Learn by building

1. [Connect ordinary executables](Dispatch.md). Follow the normalized value into a second request.
2. [Write the rules](Programming.md). Learn [state and choices](Language.md), then [combine evidence](Evidence.md) from several sources.
3. [Move execution to a managed worker or shared service](Managed-Lab.md). Follow correlated receipts and verify cleanup.
4. [Share capacity](Concurrency.md) or [delegate a subtree](Delegation.md). Stop one item without treating the provider as disposable.
5. [Grant observation or a choice](Observers.md). Compare a policy answer without silently giving it control.
6. [Evaluate and train in closed loops](Gym-and-Evaluation.md), attribute [causal model credit](Signals-and-Credit.md), [compose portable fragments and sandboxes](Portability.md), and [extend Seatd across modalities](Extending-Seatd.md).

## Choose your operating path

- **I build multi-stage systems, training pipelines or extensions.** Start with [Extending Seatd](Extending-Seatd.md) and the [developer guide](https://github.com/torad-labs/seatd/blob/main/docs/development.md).
- **I run services.** Start with [setup](Quickstart.md), then [identify the writer](Operations.md) and [diagnose failures](Troubleshooting.md). A graph root stays a graph root.
- **I drive interactive tools.** Use the [CLI cheat sheet](CLI-Cheat-Sheet.md), [terminal migration guide](Migration-from-tmux.md), [agent fleet recipes](Agent-Fleet-Recipes.md) or [desktop pipe integration](Desktop-Pipe-Seats.md).
- **I design systems.** Read the [composition recipes](Patterns.md), [FAQ](FAQ.md) and [technical index](https://github.com/torad-labs/seatd/blob/main/docs/README.md).

## Keep a local copy

Download the [offline handbook](https://raw.githubusercontent.com/torad-labs/seatd/main/docs/handbook.html) and open the file directly. Press `/` to search. The walkthrough illustrates decisions; only commands you run in your own shell execute programs. The repository wiki is the source for the handbook.
