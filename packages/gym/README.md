# `@seatd/gym` — Layer-2 multi-role environments, exercises & trial settlement

`@seatd/gym` is an open Layer-2 library that compiles reproducible evaluations, interactive training episodes and multi-repeat manifests (`environment`, `lesson`, `exercise`, `episode`, `trials`, `view`) directly into standard Layer-1 `@seatd/program` plans and batch manifests. Neither a daemon import nor a live scoring process is needed to replay the resulting plan, and `workflows.sqlite` remains completely domain-agnostic. The host chooses how to settle a grade; a verified loss is a grade, not an interruption.

Because `@seatd/gym` compiles down to ordinary `@seatd/program` primitives (`cluster`, `cap.service`, `spec`, `attach`), multi-stage training and evaluation curricula — such as dense continuous latent/frame warmup on a resident GPU service, pre-gym sealed benchmark gates (`mode: "evaluate"`), closed-loop interactive rollout waves (`mode: "interactive"`), and checkpoint graduation — belong inside one Seatd program or parent-child tree rather than an external glue script. See [`docs/development.md`](../../docs/development.md) for multi-stage curriculum recipes and how to extend `@seatd/gym`.

## Mount an existing participant

```ts
const trial = exercise("sample", {
  participant: review,
  input: Candidate,
  result: Finding,
  replaces: [Inspector, Publisher],
  world: fixture,
  labels: { examiner, verified: Verified, missing: Missing },
})

export default program({
  name: "campaign",
  ...trial,
  rules: [
    on({ when: Started, emits: [trial.open] }, item => emit(trial.open, item)),
    ...trial.rules,
    on({ when: trial.graded, stops: ["graded"], successStops: ["graded"] }, grade => stop("graded", grade)),
    on({ when: trial.incomplete, stops: ["incomplete"] }, gap => stop("incomplete", gap)),
  ],
})
```

The explicit success label means the exercise completed. The sealed examiner
records batch eligibility separately: only a verified reward of one counts
toward a success target. A zero is a completed loss, not a retry or a win.
Spread the trial before setting the host rules to carry its scoped state,
schemas, monitors, membership and required application receipts into the host.

The fixture implements matching action names, inputs and outcomes, including
disposable sinks for production writes. Requests are rebound in the local copy,
including branches and finalizers. Production declarations never enter the
host's grants. A missing or incompatible replacement is forbidden, not dispatched
to production. The participant must emit its result rather than settle the
host. A stateful source or fragment contributes scoped initial state.

The separate examiner's `grade` action accepts the result shape. Its verified
outcome carries numeric `reward`, a nonempty string `evidence`, string `end`
(`terminated` or `truncated`) and Boolean `cleaned`; its missing outcome
carries a string `reason`. A sealed monitor follows the actual independent
outcome, not a participant claim. The examiner must verify underlying evidence,
including subject, coverage and cleanup, before attesting to it. A world may
declare a `cleanup` finalizer keyed by opening fields.

## Episodes and ordered evidence

`episode(name, { world, limits: { turns: 8, duration: "2m" }, labels, rules })`
uses the same grading boundary. Pass the returned initial state, limit and
timeoutMs along with rules, caps and specs. Interactive worlds expose reset and
apply. The first or explicitly named success outcomes supply string epoch and
observationVersion; apply also reports Boolean terminal. The default step
forwards the declared inputs. Custom rules consume Opened and emit Closed
(or supply explicit input and result ports). The wrapper pins each apply to
the current reset epoch and revision. A nonterminal step at the turn bound
is truncated without inventing a reward. For native operation set mode to
"native" and declare one episode action with an independently gradable outcome.

`trials` expands each manifest row into `repeats` independently seeded slots in
row-major order. `reduceTrials` checks a complete one-receipt-per-slot view.
For bounded replacements, supply `replacements` and call `settleTrials` with
the ordered admission history and unordered receipts. Only a fenced or invalid
head with the same baseline can be superseded. The optional fourth argument
is an authorized stop boundary, never inferred from how many receipts arrived.
Preparation accepts imported cases or an explicit generator, with separate
sealed-input, audited-manifest and publication outcomes for generation.

A bounded `episode` also accepts the unchanged participant configuration
above. Pass `participant`, `input`, `result`, `replaces`, `world`, `labels`
and `limits: { turns: 8, duration: "2m" }`. The episode uses the same scoped
binding substitution, exit cleanup and independent grading as an exercise.
Pass its `initial`, `limit` and `timeoutMs` to the outer program. Do not
supply a second controller through `rules` or a native mode for that participant.

Every interactive reset must declare `goalAlreadyMet: "boolean"` on its success
outcome and report the state **after** injection. Each successful apply must
advance the observation version within that same epoch.
The episode requires false before handing the observation to the participant.
For a wrapped participant, `episode` uses these checks by default when
the world provides both `reset` and `apply`. Use `exercise` for an ordinary
participant; its limits alone never opt into interactive behavior. To request
the same fences explicitly on an exercise, set `mode: "interactive"`.
Participant state stays separate from the world fence. Reductions on the
same observation read the same prior state.
A service may return only the move: the world request uses the pinned epoch
and version. If a reply echoes either field, both must match. Interactive
lessons and `interactive(recipe)` require the reset flag and return the epoch
and a new observation version on both `advanced` and `closed`.

Builder, service and auxiliary world calls consume requests, not turns.
Budget for the whole path: reset, planning and application for each turn,
any terminal summary, then the independent grade. Two turns with one plan
per turn and a final summary need seven requests. Expansion rejects an
interactive path that exceeds the participant allowance or the program
maximum of 256 requests.

A failed `apply` does not consume a turn or advance the observation. If a
typed failure can retry, or a service can call itself again before the next
turn, give the episode a finite request budget. For example,
`limits: { turns: 2, duration: "1m", requests: 6 }` covers reset, a rejected
apply, one replanning request, two successful applies and the independent
grade. The same option works with world rules and participant rule arrays.
Without a retry path the request count can still be inferred.

`limits.requests` includes the grade. A participant program's own `limit`
excludes it, so a participant limit of five covers the same example. When
both are set, the tighter ceiling wins. Budget for at least one recovery
and the full successful path. Repeated failures can still exhaust a finite
allowance; exhaustion is not a verified grade.

A contracted veto becomes a scoped refusal event at the original request.
It cannot dispatch even if the host uses just the rules, bindings and
monitors. An allowed request to the same fixture action remains independent.
A refusal is not an application receipt. An uncontracted veto still fails
expansion. For a native or wrapped task the examiner may also attest
`goalAlreadyMet`; an already solved task cannot certify a positive grade.
