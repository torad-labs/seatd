# Program migration (isolated fixtures)

The watcher accepts `--workflow observe|seatd|legacy`. The choice is per run,
under the existing exclusive watch lock. Restarting without the flag (including
through the operator) preserves it. Runs with no selection use `legacy`.
Switch modes between watchers, never by starting a second owner. Reversal to
`legacy` needs no working coordinator, restores the existing decision path
and keeps the ledger, seats, accepted work and delivery receipts intact.

The [adapter](src/workflow/) submits a compiled program to `seatd run`
per card attempt. The coordinator grants host cases: build, independent
review, PR publication if applicable, verification and landing. It selects
the next case or abort from the verdict and check result. Only the existing
campaign adapters may dispatch, check, push or merge. No program
or agent is given those effects. The ledger remains authoritative for
dependencies, capacity, repairs, wave checks, termination and export.

- `observe` compares the next case, its accepted inputs and the final receipt
  against the same work without a second actuator. See
  `workflow-comparisons.ndjson` under the run directory for matches and drift.
- `seatd` requires a matching current case before each stage. A missing service,
  changed receipt, expired case or divergent plan stops that action. Use a fresh
  fixture: a legacy approval without a checked commit cannot be upgraded by
  guessing from a tree ref. The caller needs the coordinator's host authority.
- Branch landing binds the effective parent, commit, tree and ordered check
  definitions. Git atomically verifies the candidate ref, mutable base ref and
  prior destination while updating the delivery ref. PR landing additionally
  requires successful current-head checks; publication can produce a different
  commit than the builder's. GitHub can atomically match only the head, not the
  target base. The transport rechecks the exact base and inspection before
  merge. The adapter refuses to attest a different first parent or merged tree.
  An uncertain merge must be reconciled before retrying.

Default tests use an in-memory coordinator fixture. For the source integration
suite, `CAMPAIGN_TEST_SEATD_SOURCE` points to a seatd source checkout with its
workspace dependencies installed and native screen engine built. The tests use
the real CLI, a private daemon
and its control socket, disposable local repositories and a simulated PR transport.
They need no installed runner, model access or GitHub credentials.
