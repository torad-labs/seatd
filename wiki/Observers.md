# Observers and policy choices

A dashboard wants to display sample quality. A supervisor wants to decide whether to resample. These are different permissions. An observer can read a filtered history without participating in the program. A policy role can answer a particular menu, but cannot invent an action. If a result is necessary for success, require it in the program's evidence or proof contract.

## Follow a binding

Put signal declarations on the binding. The admitted issuer, event and suite determine what a reader may see. A subscriber follows the run and admitted plan, then consumes the committed decision path. No application-written decision annotations are needed. Separate actor, policy mode and serving checkpoint; denied learning, an assisted turn or a disputed receipt cannot be exported as an autonomous success. Read a corrected allocation as a retraction, not a second sample.

## Grant a reader only the fields it needs

Suppose `lot42` is an existing run that reports a Boolean `clear` field. Save this profile as `display.json`:

```json
{
  "id": "display",
  "revision": 1,
  "reader": "viewer",
  "fields": ["phase", "receipt.fields.clear", "annotation.fields.grade"],
  "retention": 128
}
```

The host registers this profile on the authenticated program service. The provisioned `viewer` role can then read a first page. `ROOT` selects the service root.

```sh
seatd --root "$ROOT" tap subscribe lot42 display.json
seatd --root "$ROOT" events lot42 display 1 0 16 --role viewer
```

The last three numbers are profile revision, position **after** which to read and maximum page size. The profile revision identifies the grant, not the current program revision. Each run, subscriber ID and revision has its own position. A reader cannot grant access, annotate, revoke, inspect the full run or acknowledge another role's page by virtue of this grant.

Select up to 32 exact paths. The result uses flat keys: access `delta.fields["receipt.fields.clear"]`. Missing fields are omitted; absence is different from `false`. An entry may have no selected fields.

| Data | Paths |
| --- | --- |
| Reaction | `input.kind`, `phase`, `event`, `rule`, `selected`, `disposition` |
| Request and result | `operation`, `action`, `receipt.outcome`, `receipt.served` |
| Policy | `selection.decision`, `selection.revision`, `selection.checkpoint`, `selection.option` |
| Named scalar | `values.NAME`, `receipt.fields.NAME`, `receipt.findings.NAME`, `annotation.fields.NAME` |

Use a single name starting with an ASCII letter and continuing with letters, digits, underscores or hyphens, at most 64 characters in total. Wildcards, nested paths and sensitive field names are not supported. Only grant fields whose **values** are appropriate for that reader.

## Persist a page before acknowledging

A page contains `head` (latest position), `through` (end of this page), `acknowledged` (saved acknowledgement), `deltas` and possibly `gap`. Positions order program reactions and host annotations together. Do not substitute a reaction sequence number for the page cursor.

1. Start at zero. Request between 1 and 64 changes.
2. Apply deltas in cursor order. Persist the changes and `through` together. Use the grant identity and cursor to recognize a repeated delivery.
3. Acknowledge that saved position. Read again from it. If the first page ended at 7, the commands are:

```sh
seatd --root "$ROOT" events lot42 ack display 1 7 --role viewer
seatd --root "$ROOT" events lot42 display 1 7 16 --role viewer
```

Reading advances delivery, not acknowledgement. An acknowledgement cannot move backwards or exceed delivery. A read cannot skip ahead of delivery. After a lost response, resume from the last saved position rather than guessing `head`.

Retention is 1–4096 positions. For example, with retention 128 and head 150, reading from zero reports `gap: {from: 1, through: 22}` and begins at 23. Record the missing interval and mark totals incomplete or rebuild from an authorized baseline. Acknowledging the next page cannot restore missing history. Slow readers never stop dispatch.

The host can close this grant:

```sh
seatd --root "$ROOT" tap revoke lot42 display 1
```

If a profile changes, publish a new revision and retire the old grant explicitly. For an unavailable observation, confirm the run, exact revision, reader role and revocation status with the host.

## Add optional context after a result

Suppose a later inspection assigns a grade. The host copies the exact `operation` from an accepted receipt on this run into `grade.json`. Replace the illustrative operation below with that value.

```json
{
  "key": "finish",
  "version": 1,
  "operation": "example-operation",
  "kind": "inspection",
  "fields": { "grade": "B" }
}
```

```sh
seatd --root "$ROOT" tap annotate lot42 grade.json
```

Use a positive version and scalar fields. A pending dispatch is not an accepted receipt. The first annotation adds an observation. Repeating identical data for the same run, key, version, operation and kind does not add another. Conflicting fields for that identity retract the accepted observation once and record a dispute. Apply negative signs as removals rather than counting every delta as a new sample. Use a new version for an intentionally separate assessment.

Annotations never replace a verdict or satisfy a mandatory check. For downstream consumers that derive labels or credit allocations from tap streams without touching `workflows.sqlite`, use `@seatd/signals` (`SignalSubscriber` over `deltas`/`ack`, handling `sign: -1` contradiction retractions) or `@seatd/gym/views` (`GymViewProjector`). See [Portable programs](Portability.md) and the [observer scenarios](https://github.com/torad-labs/seatd/blob/main/apps/programs/e2e/observer.e2e.test.ts) for conflicting reports, independent readers and permission boundaries.

## Offer a bounded choice

Unlike a subscription, a policy is part of the independent objective. In an attended program, import `on` and `choose` from `@seatd/program`. Suppose the `scanner` capability declares two actions with empty inputs: `sample` and `certify`. Initialize `clear` to `false` and have a reducer copy it from each `sampled` result. Add this controller to `rules`:

```ts
on(
  {
    id: "next",
    when: "sampled",
    reads: ["clear"],
    chooses: ["review"],
    requests: [scanner.actions.certify, scanner.actions.sample],
  },
  () => choose("review", {
    context: ["clear"],
    options: {
      yes: scanner.actions.certify({}),
      no: scanner.actions.sample({}),
    },
  }),
)
```

The supervisor sees `clear` and decides whether to certify or sample again. Selecting `yes` requests certification; it does not supply the required proof. Include this member in the objective:

```json
{
  "policy": {
    "rule": "next",
    "role": "supervisor",
    "checkpoint": "sampling",
    "visible": ["clear"],
    "limit": 1,
    "mode": "control"
  }
}
```

`rule` names the controller, not the event. Declare at least two named options and list each context key in `reads`. List at most 64 distinct initial state keys for context. The policy limit is 1–64 and is separate from the contract's request budget.

Supported `policy.mode` values are `"rule"`, `"control"`, `"shadow"`, `"human"`, and `"model"`:

- **Control / human / model:** the program pauses at a committed choice after applying the reducer. Only the named role can supply the live selection. A selection can choose any offered branch; it cannot assert the chosen action succeeded.
- **Shadow:** the program's own rule still chooses the actual request. A policy answer is recorded separately for comparison. Use this to assess a proposed policy without steering the run.
- **Rule:** evaluates the program's own choice directly without waiting on an external role.

```sh
seatd --root "$ROOT" choose lot42 --role supervisor
```

Copy the live menu identifiers into `choice.json` and add exactly one offered option, `yes` or `no`. If the menu revision is 4:

```json
{"run":"lot42","decision":"next","revision":4,"checkpoint":"sampling","option":"yes"}
```

```sh
seatd --root "$ROOT" choose lot42 choice.json --role supervisor
seatd --root "$ROOT" decisions lot42
```

The host reads `decisions`. The selecting role gets an acknowledgement, not a dispatch. Managed endpoints continue automatically; for a local outbox the host uses `seatd --root "$ROOT" reconcile lot42` to obtain the pending request. Retry an identical selection after a lost reply. A conflicting answer cannot replace it. For a stale revision, fetch the current menu. Cancellation, expiry or an exhausted allowance closes the choice.

Host routes (`forbid`, `redirect`, or `intercept`) can prohibit an action or reroute an intermediate request to a declared binding with identical inputs and outcomes. A prohibition wins. Redirects and intercepts cannot replace proof or settlement, form cycles or offer multiple destinations for one action. A selection cannot bypass these rules.

Simulation uses an ordered fixture array such as `"selections": ["yes"]` for control choices. Replay consumes recorded decisions without contacting a policy. See the [policy example](https://github.com/torad-labs/seatd/blob/main/apps/programs/e2e/policy.e2e.test.ts) for selection across restart, stale revisions and prohibited requests.

---

[Delegation](Delegation.md) · [Overview](Programming.md) · [Portability](Portability.md)
