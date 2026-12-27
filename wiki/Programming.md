# Orchestrating programs with Seatd

[Handbook home](Home.md) · [Run two executables](Dispatch.md) · [System design recipes](Patterns.md) · [Extending Seatd](Extending-Seatd.md)

A label arrives. A scanner checks it. Should the shipment proceed? Write the decision in TypeScript, declare what counts as evidence, and let a worker do the scanning. The journal can explain the decision later without asking the worker to repeat it. The exact same reactive kernel scales from two CLI tools to long-lived GPU services, multi-role `@seatd/gym` evaluations, causal `@seatd/signals` training pipelines and trees of delegated child programs.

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
- [Managed lab](Managed-Lab.md) — connect two Unix utilities and borrow a catalog.
- [Concurrency](Concurrency.md) — set capacity, share a provider and withdraw one item.
- [Delegation](Delegation.md) — pin a child objective and hand over a trigger.
- [Observers and policy choices](Observers.md) — grant limited visibility or delegate a bounded choice.
- [Portability](Portability.md) — compose declarations or confine a transform.
- [Gym and evaluation](Gym-and-Evaluation.md) — run sealed multi-role benchmarks and interactive training episodes.
- [Signals and credit](Signals-and-Credit.md) — project causal model credit, exports and idempotent optimizer consumption.
- [Extending Seatd](Extending-Seatd.md) — combine continuous warmup, services, custom adapters and new Layer-2 schemas in one platform.
- [Operations](Operations.md) — locate the root, inspect a run, troubleshoot and recover.

## Three things you can ship separately

| Artifact | Who controls it | What it does |
| --- | --- | --- |
| Source and optional modules | Author | Trusted build-time TypeScript constructs declarations. A callback returns data; it does not stay alive to handle events. |
| Compiled plan and optional independent objective | Caller and verifier | The objective limits acceptable work. The plan names rules, inputs and bindings. Check them together, even if the plan came from a trusted build. |
| Executable and I/O contract | Operator | The worker performs the effect. Choose standard I/O, JSON lines, a terminal or an agent. A portable plan doesn't install binaries or make native code safe. |

Changing the implementation of the scanner does not require a new branch in the workflow if its contract stays the same. Changing which outcomes count as proof does require a new verified plan. Keep old artifacts with their histories.

## Reading the handbook

Run the first example and managed lab from the matching source checkout. Other chapters use fragments and command patterns: substitute your own IDs, roots and files. The source links point to the files used in the labs. Download the [offline handbook](https://raw.githubusercontent.com/torad-labs/seatd/main/docs/handbook.html) as an HTML file and open it in a browser for search and an interactive trace.

---

[First run](First-Run.md)
