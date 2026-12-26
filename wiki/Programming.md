# Orchestrating programs with Seatd

[Handbook home](Home.md) · [Run two executables](Dispatch.md) · [System design recipes](Patterns.md)

A label arrives. A scanner checks it. Should the shipment proceed? Write the decision in TypeScript, give Seatd a separate contract for acceptable evidence, and let a worker do the scanning. The journal can explain the decision later without asking the worker to repeat it.

[Start with a local check](First-Run.md) or [run the managed route lab](Managed-Lab.md).

## Follow one label

```text
Caller            Seatd journal and rules            Scanner
  │ AB-123 ─────► program.started                       │
  │               load: code = "AB-123"                │
  │               ask: request scan                    │
  │               claim operation ────────────────────►│
  │                                   check the format│
  │               label.valid ◄──── receipt + request ┘
  │ success ◄──── accept: stop
```

The caller owns the goal and the subject. Seatd records **what should happen**, the scanner reports **what happened**, and the controller decides whether that report proves the goal. A lost connection between claim and receipt leaves a question for recovery, not permission to issue another scan.

## Pick a chapter

- [First run](First-Run.md) — simulate a decision, run a checker, then lose a reply.
- [Language](Language.md) — map event fields to state and state to requests. Branch on a measurement.
- [Evidence](Evidence.md) — require independent inputs, evaluate findings and settle obligations.
- [Managed lab](Managed-Lab.md) — launch a private service and coordinate two Unix utilities through a worker.
- [Concurrency](Concurrency.md) — set capacity, share a provider and withdraw one item.
- [Delegation](Delegation.md) — pin a child objective and hand over a trigger.
- [Observers and policy choices](Observers.md) — grant limited visibility or delegate a bounded choice.
- [Portability](Portability.md) — compose declarations or confine a transform.
- [Operations](Operations.md) — identify the writer, inspect a run, troubleshoot and recover.

## Three things you can ship separately

| Artifact | Who controls it | What it does |
| --- | --- | --- |
| Source and optional modules | Author | Trusted build-time TypeScript constructs declarations. A callback returns data; it does not stay alive to handle events. |
| JSON objective and compiled plan | Caller and verifier | The objective limits acceptable work. The plan names rules, inputs and bindings. Check them together, even if the plan came from a trusted build. |
| Worker and adapter | Operator | The worker performs the effect. The adapter translates between Seatd frames and the worker's protocol. A portable plan doesn't install binaries or make native code safe. |

Changing the implementation of the scanner does not require a new branch in the workflow if its contract stays the same. Changing which outcomes count as proof does require a new verified plan. Keep old artifacts with their histories.

## Reading the handbook

The first run and managed lab are complete, independent shell sessions. Other chapters use fragments and command patterns: substitute your own IDs, roots and files. External source links are optional. Download the [offline handbook](https://raw.githubusercontent.com/torad-labs/seatd/main/docs/handbook.html) as an HTML file and open it in a browser for search and an interactive trace.

---

[First run](First-Run.md)
