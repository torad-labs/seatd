# Gym and evaluation

`@seatd/gym` is an open Layer-2 library that lowers multi-role evaluations and interactive training episodes into ordinary Layer-1 `@seatd/program` plans and batch manifests. Replay and verification need only the compiled `ProgramPlan` and its history — never a live environment or grading process — and `workflows.sqlite` contains zero hardcoded gym tables.

Because `@seatd/gym` compiles to standard `@seatd/program` primitives, multi-stage curricula — such as dense continuous latent/frame warmup on a shared GPU `cap.service`, pre-gym sealed benchmark gates (`mode: "evaluate"`), reactive interactive rollout waves (`mode: "interactive"`), and checkpoint graduation — compose directly inside one Seatd program or parent-child `attach` tree rather than an external wrapper script. See [Extending Seatd](Extending-Seatd.md).

## Core roles

An `environment` separates what the participant can touch from how its work is judged:

| Role | Binding mode | Responsibility |
| --- | --- | --- |
| `world` | `exclusive` | Resets state before each trial, serves actions or interactive `step` transitions and runs optional `cleanup` duties on exit. |
| `participant` | rules or `partitioned` `pipe-agent` | Acts on unsealed observations and emits or applies candidate moves without seeing sealed fields or calling sealed examiner actions. |
| `examiner` | sealed monitor + capability | Verifies the world's actual post-action state and emits `reward`, `evidence`, `end` (`"terminated"` or `"truncated"`) and `cleaned`. |
| `services` | `shared-service` | Optional shared read/compute pools borrowed across concurrent slots in a batch. |

## Mount a participant in an exercise

Use `exercise` when you already have a participant program or fragment and want to run it against a fixture world in place of its production capabilities:

```ts
import { emit, on, program, stop } from "@seatd/program";
import { exercise } from "@seatd/gym";

const trial = exercise("review-sample", {
  participant: reviewFragment,
  input: Candidate,
  result: Finding,
  replaces: [Repository, Commenter],
  world: gitFixture,
  labels: { examiner, verified: Verified, missing: Missing },
  limits: { turns: 6, duration: "2m" },
});

export default program({
  name: "review-campaign",
  ...trial,
  rules: [
    on({ when: "program.started", emits: [trial.open] }, (task) => emit(trial.open, task)),
    ...trial.rules,
    on({ when: trial.graded, stops: ["graded"], successStops: ["graded"] }, (grade) => stop("graded", grade)),
    on({ when: trial.incomplete, stops: ["incomplete"] }, (gap) => stop("incomplete", gap)),
  ],
});
```

Spreading `...trial` carries the scoped initial state, capability substitutions, sealed examiner monitor and required receipts into the host program. Production capability bindings never enter the exercise grants.

For `episode`, a participant using a world with `reset` and `apply` inherits the interactive fence. For an ordinary `exercise`, set `mode: "interactive"` to request that protocol. Limits alone do not turn a repository action named `apply` into an interactive step. A world-only `episode` defaults to interactive mode; use `mode: "native"` for a single `episode` action.

The request budget includes reset, each turn’s work, the terminal response path and grading. An explicit episode budget may exceed the 64-request default, up to 256 requests. Participant state and world observation fences are independent.

Declare `goalAlreadyMet: "boolean"` on reset success. After injecting the task, the world must report `goalAlreadyMet: false` and nonempty strings for `epoch` and `observationVersion`. Each `apply` uses the current pair and returns the same epoch, a previously unused nonempty version and a boolean `terminal`. A nonterminal result at the turn limit is incomplete, not a scored loss.

## Lessons: native, interactive, collect and evaluate modes

`lesson(name, { mode, environment, trials, views, capture, labels })` builds a complete `LessonPlan` (`source`, `objective` and `batch` manifest):

- **`"native"`** — Dispatches one `episode` request per trial slot and settles on the verified `closed` outcome.
- **`"interactive"`** — Drives a multi-step `reset` → `ready` → `step` → `advanced` … → `closed` loop, pinning every `step` to the exact `epoch` and `observationVersion` returned by the world.
- **`"collect"`** — Uses the interactive loop to collect observations.
- **`"evaluate"`** — Uses the same world and sealed examiner for benchmark runs while mechanically rejecting any `view` with `purpose: "training"`, preventing evaluation trials from leaking into training stores.

In non-native lessons and `interactive(recipe)`, `ready` must report the same eligible reset baseline. Each `step` uses the latest pair. Both `advanced` and `closed` must return the reset epoch and a new, nonempty `observationVersion`. Reusing an earlier version or changing epochs invalidates the observation.

## Settling trials and replacements

`trials` expands cases and seeds into repeatable batch slots. In a batch, a completed exercise with reward `0` is a verified **loss**, not an interruption or a retryable fault. Only unissued or quarantined attempts with a clean baseline can be superseded within `maxReplacements`; `settleTrials` and `trialCounts` compute the canonical denominator, wins, losses and unresolved slots. See [Concurrency](Concurrency.md), [Signals and credit](Signals-and-Credit.md) and [Extending Seatd](Extending-Seatd.md).
