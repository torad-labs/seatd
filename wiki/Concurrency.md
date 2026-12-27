# Concurrency

Use a batch when several subjects need the same managed program but each needs its own result. A batch of three scans with capacity two can finish the second and third scans while the first is still running. It does not wait for a whole group to finish before admitting more work.

## Size a worklist

Suppose a scanner can request up to two operations per sample and has one settlement duty. Use a managed Program v2 plan and its matching objective. Save this worklist as `samples.json`:

```json
{
  "version": 1,
  "capacity": 2,
  "maxActions": 9,
  "slots": [
    { "id": "first", "subject": "tile-A" },
    { "id": "second", "subject": "tile-B" },
    { "id": "repeat", "subject": "tile-A" }
  ]
}
```

The manifest version describes the worklist, not the plan. Each slot gets a distinct run, endpoint assignment, journal and deadline. Repeating a subject is intentional here. Reusing the slot ID `first` instead would reject the entire submission before any launch.

- `slots` must be nonempty. An ID starts with an ASCII letter or digit, followed by up to 100 letters, digits, dots, underscores or hyphens. The subject is a string.
- `capacity` is the maximum number of occupied places in this batch. It is not a lifetime launch count.
- `maxActions` covers **all** slots. Use the contract limit, otherwise the criterion limit, otherwise one request. Add the number of duties per slot, then multiply by the slot count. Here `3 × (2 + 1) = 9`. The budget must cover settlement even if every request allowance is exhausted.

Both limits are positive safe integers. If admission reports that nine actions are needed, reducing capacity to one won't help. Raise the total allowance if appropriate, or submit a smaller worklist.

## Submit and follow a single item

Use the authenticated program service. In these commands `ROOT` selects its configured root. The plan and objective must describe a managed endpoint; a local outbox has no endpoint for the scheduler to retire.

```sh
seatd workflow --root "$ROOT" batch scan.plan samples.json --objective scan.json --id tiles
seatd workflow --root "$ROOT" show tiles
seatd workflow --root "$ROOT" show tiles --slot second
seatd workflow --root "$ROOT" replay tiles --slot second
```

Use a second terminal for inspection while submission is in progress. With both places occupied, the third item waits without a process. Once either endpoint retires successfully and releases its place, the next eligible item can start. Replay reads the selected history; it does not repeat a scan.

Read `state` and `disposition` separately. A settled item with disposition `failure` is a completed negative result. It does not mean the scheduler failed. Correlate output by slot ID and run, not by subject or arrival order.

## Share one provider across batches

Suppose all scanners call one measurement service that can handle only one client at a time. Add this top-level member to the worklist:

```json
{
  "service": {
    "id": "meter",
    "revision": "r4",
    "capacity": 1,
    "queue": 2
  }
}
```

The example now has room for one active client and two waiting. Admission requires at least `slots.length - min(capacity, service.capacity)` queue places for this worklist. A queue of zero is legal when no waiting places are needed. The host also accounts for other outstanding clients of the same provider, so a worklist that fits alone can still meet a full queue.

Use the same revision, capacity and queue for concurrent clients of one service ID. The scheduler rotates among waiting clients. Increasing local capacity cannot override provider capacity. For a conflicting binding, align the declarations or drain the old binding before changing it. For a full queue, wait for capacity or split the submission.

The service declaration does not start a provider. The adapter forwards the issued request ticket (`id`, `provider`, `revision`, `client`) to the independently operated service. Preserve the original request in the application receipt and set `receipt.served` to the revision that actually handled it. An edited ticket or a different revision cannot prove the requested work. Arrange for the provider to withdraw work on client disconnect.

## Withdraw one item or cancel the batch

Choose the scope deliberately. These are alternatives:

```sh
seatd workflow --root "$ROOT" withdraw tiles repeat
seatd workflow --root "$ROOT" cancel tiles
```

| State when withdrawn | Expected result |
| --- | --- |
| Queued | Cancelled before launch. |
| Active | Enters withdrawal. Its endpoint still occupies capacity during cleanup. |
| Withdrawing | Cleanup must finish; a repeated request cannot free the place early. |
| Settled or cancelled | Late completion cannot reopen the item. |

Withdrawal of `repeat` leaves `first` alone even though they share a subject. Cancellation is not rollback of work already applied by an external service.

## Recover occupied capacity

If retirement was interrupted, keep the original service state and use the original batch ID:

```sh
seatd workflow --root "$ROOT" recover tiles
seatd workflow --root "$ROOT" show tiles
```

Recovery can complete cleanup without inventing a new operation. If the endpoint has retired but proof is disputed, a quarantined item still occupies capacity. Inspect the member history. Only if you intend to give up that result, copy the exact member `run` from `show` into `ORIGINAL_RUN` and use:

```sh
seatd workflow --root "$ROOT" abandon tiles second "$ORIGINAL_RUN"
```

Abandonment requires verified retirement. It frees the place without declaring success or issuing a replacement. Do not submit the same subject under a new ID as a recovery mechanism.

For a generated worklist see the [portable trial recipes](https://github.com/torad-labs/seatd/blob/main/examples/workflows/portable/trials.ts). The [batch examples](https://github.com/torad-labs/seatd/blob/main/apps/workflows/e2e/batch.e2e.test.ts) show two places serving twelve items, including one deliberately held open.

---

[Managed lab](Managed-Lab.md) · [Overview](Programming.md) · [Delegation](Delegation.md)
