# Orchestrate programs with Seatd

Seatd runs programs, observes their results and coordinates what runs next. Connect two command-line tools, keep an interactive worker alive or give a whole team of programs a shared objective. Each decision can depend on evidence from the last one.

[Run the dispatch example](Dispatch.md) · [Set up Seatd](Quickstart.md) · [Recover interrupted work](Operations.md)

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
| Keep a process available | A named terminal or pipe seat | Process state, screen or stream |
| Describe the decision | A program, optionally checked against a caller's objective | Verified rules, action budget and proof |
| Connect an existing executable | A command and its standard I/O contract | Operation identity, typed result and application receipt |
| Coordinate the work | A run in a private store | Journal, current state, pending obligations and disposition |
| Split a job safely | Bounded items or child programs | Capacity, authority, deadlines and retirement |

A seat is not a run. A single run can coordinate several programs, and an offline run may use no seats at all. A running process is not evidence that its assignment succeeded.

## Learn by building

1. [Connect ordinary executables](Dispatch.md). Follow the normalized value into a second request.
2. [Write the rules](Programming.md). Learn [state and choices](Language.md), then [combine evidence](Evidence.md) from several sources.
3. [Move execution to a managed worker](Managed-Lab.md). Follow two correlated receipts and verify cleanup.
4. [Share capacity](Concurrency.md) or [delegate a subtree](Delegation.md). Stop one item without treating the provider as disposable.
5. [Grant observation or a choice](Observers.md). Compare a policy answer without silently giving it control.
6. [Compose reusable code](Portability.md). Decide when a native executable is appropriate and when a confined transform fits.

## Choose your operating path

- **I run services.** Start with [setup](Quickstart.md), then [identify the writer](Operations.md) and [diagnose failures](Troubleshooting.md). A graph root stays a graph root.
- **I drive interactive tools.** Use the [CLI cheat sheet](CLI-Cheat-Sheet.md), [terminal migration guide](Migration-from-tmux.md), [agent fleet recipes](Agent-Fleet-Recipes.md) or [desktop pipe integration](Desktop-Pipe-Seats.md).
- **I design systems.** Read the [composition recipes](Patterns.md), [FAQ](FAQ.md) and [technical index](https://github.com/torad-labs/seatd/blob/main/docs/README.md).

## Keep a local copy

Download the [offline handbook](https://raw.githubusercontent.com/torad-labs/seatd/main/docs/handbook.html) and open the file directly. Press `/` to search. The walkthrough illustrates decisions; only commands you run in your own shell execute programs. The repository wiki is the source for the handbook.
