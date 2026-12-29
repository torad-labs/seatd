# Research workflow integration (opt-in)

This directory is an adapter for the research project's existing validator,
supervisor receipts and Splice MCP. Building, installing or starting seatd
does **not** activate it. The [plan](project/.seatd/workflows/research.ts),
[policy](project/.seatd/workflows/research-policy.ts) and
[client](project/scripts/research_workflow.py) live here as target project
files, not daemon plugins. [bindings.edits](bindings.edits) adds the two
tools to the existing mod and exposes the canonical framing check. Only new
lines are distributed. The [installer helper](../source-patch.ts) reads the
original file blobs from the target's local Git database for both install
and removal. Retain that history. The package contains neither a second
engine nor research data.

Use a trusted local research checkout with the existing research MCP, an
engine-free base, Python 3.11+, Git, Bash and Bun. The live client requires
a matching seatd CLI, daemon and managed pipe launcher, plus a Codex
app-server on the daemon's PATH. Run the commands below from this directory.
All checkout, build and database paths are supplied by the operator.

## Observe, then switch owners

Before installing anything, compare the current legacy generation in place.
Use the **old checkout's** private state database, not a different worktree's.
Only the local reader and pure policy run. The reader opens SQLite read-only;
it neither sends a wake nor acknowledges one. The result contains counts and
discrepant event sequences, not raw prompts. Add `--generation N` to select
an earlier generation.

```bash
python3 -I -B project/scripts/research_workflow_observation.py "$LEGACY_STATE_DB"
```

A mismatch, unconfirmed decision or empty history does not pass. Inspect
differences before cutover. Stop the old owner with its own controls and
reconcile outstanding messages, supervisors and handoffs. Do not switch a
running checkout to a different branch, copy an active DB or run both owners.
An engine-free installation can also use `loop` action `observe` for its own
checkout. Different checkout paths have separate state; the client cannot
fence an owner in another checkout.

## Install deliberately

```bash
bash install.sh "$RESEARCH_CHECKOUT"
```

This is a dry run. Check the payload and binding changes before applying;
project tools execute as the user with the folder's trust. Apply to the
engine-free project root only. Resolve incompatible bindings in the adapter
rather than forcing the patch.

```bash
bash install.sh "$RESEARCH_CHECKOUT" --apply
```

The installer applies one Git patch to the working tree only. It does not
stage, commit, edit an experiment, open a session, touch a database or start
a service. Review the changes including new files. Use the
[operator guide](project/.seatd/workflows/README.md) in the target to
preview `loop start`, pin a protocol and run label, and opt into one managed
run with `execute:true`. The calling session is never a delivery target.
Framing is a versioned receipt, not a model-supplied yes. Reuse the label on
retry.

## Roll back

For a running workflow, use `loop_workflow` action `rollback`. It cancels the run
and starts a replacement with the plan it had before the last `apply`, because
seatd can't change the plan of a run that has started. This restores pinned plan
bytes, not external effects. To remove the
source integration, first finish or cancel the run and verify all managed
seats have retired. Preserve receipts and reconcile uncertain effects before
returning ownership. Source removal is separate and explicit:

```bash
bash install.sh "$RESEARCH_CHECKOUT" --check-remove
```

```bash
bash install.sh "$RESEARCH_CHECKOUT" --remove
```

Removal reverses the same patch. A conflicting edit causes refusal, not a
reset. Neither operation changes the index or deletes workflow state.

## Verify against the real target

Supply a trusted local repository containing the target revision and a
directory of freshly built `seatd`, `seatd-daemon`,
`seatd-pipe` and the screen library. The verifier fetches only a temporary
checkout from that local history. It checks collision refusal, installation,
the target's Python and Bun tests, the real CLI/daemon cutover and rollback
with a deterministic local protocol peer, and source removal with an unrelated
staged file intact. The optional last argument runs the legacy engine's
reviewed fixture in the disposable Linux checkout. **Use only trusted
revisions**; the fixtures and project hooks are executable code.

```bash
bash verify.sh "$RESEARCH_CHECKOUT" "$SEATD_BUILD_DIR" "$BASE_REF" "$LEGACY_REF"
```

Omit the last argument when the legacy branch is unavailable. The rehearsal
uses private state, no model account, and no real experiment or installed
daemon. Run the target's usual verification separately on the installed tree.
