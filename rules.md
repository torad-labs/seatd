# Rules for seatd translators and adapters

**seatd translators and adapters do not keep session state.**

These decisions guide new work and reviews. They make no claim about how much of the existing code complies.
Add a rule when a decision changes how we design or review this boundary.

## 1. Keep one owner for each fact

The originating application owns its UI, drafts and unsent work. The wrapped application owns execution,
its accepted queue, turns, tasks and decisions. Synchronize the two views by mapping commands to the owner
and observations back to the other endpoint.

A translator or adapter must never maintain its own queue, lifecycle model, pending decisions, session
state machine or database of reconstructed truth. Process supervision and daemon storage have separate
responsibilities. Neither gives a translator authority over an application's session.

**Enforcement** · `bun run check:pipe-ownership` follows TypeScript imports from the Desktop translator,
the shared binding and the interactive AGY adapter. It checks which fields can survive a call, the shapes
of correlation records and the dependencies of the writer. A new storage location must identify its
endpoint, the wire address or physical resource it holds and the event that releases it.
Changes to these constraints are architecture changes. A green behavior test alone cannot justify them.

**Regression test** · Delay or omit an unrelated receipt. The same input and model selection must still
reach an available editor. Deliver the receipt later and check the original address, including duplicate text.

**Review** · Which endpoint can tell us whether this item is still waiting?

## 2. Correlate only to route

Keep a short-lived association between endpoint IDs only while needed to route a request, reply or event.
Retire it when the exchange ends or its owner changes. Preserve the scope of each ID across connections.
A late reply from an old process must never resolve a new request.

**Review** · If this association disappears, can the owner still describe its own work?

## 3. Define each operation once

Give each operation kind one stable, typed definition, like a variant in a sealed type.
Define its meaning, target, inputs and possible outcomes independently of endpoint spellings.

The translator binds a replaceable adapter once. Each side exposes its own representation of the same
operation in both directions. Keep provider details at that boundary. Avoid conditional conversion chains
and a separate translator class for every pair of providers.

**Review** · Can another adapter bind to the same operation without changing the translator?

## 4. Separate a request, an observation and a verified result

For every status, identify the owner and the evidence that warrants it. Report only what that evidence proves.
A successful pipe write shows a local write. A hook reply shows an answer was sent. A process exit shows
that the process ended. A timeout shows that the wait expired. None alone proves message acceptance or
successful completion.

**Review** · What observation distinguishes requested, accepted, started and finished here?

## 5. Preserve identity, order and scope

Carry the intended effect and target through every translation. Keep equal messages distinct.
One **Send Now** click steers the eligible batch once, in order, without interrupting the active turn.
Respect the owner's batch boundary when another message arrives during delivery.
Stopping one task must leave its parent and siblings running.

**Review** · If two pending messages have identical text, what proves both ran exactly once?

## 6. Preserve uncertainty across failures

Distinguish a missing capability, an unsupported operation and an uncertain outcome.
Expose that distinction to the caller. Never retry a command that may already have executed.
Use a fallback only when non-execution is known and the alternative preserves the same target, effect,
ordering and scope. After a disconnect, ask the owner for evidence. Keep any unresolved outcome explicit.

**Review** · What rules out duplicate execution or a broader effect if we try another route?

## 7. Journal every exchange at the shared boundary

Binding any translator and adapter must automatically journal every communication in both directions
to SQLite. Install the journal once at the shared boundary for all programs. Individual adapters need
no opt-in or logging calls.

Record the order, direction, operation, correlation IDs and exchanged data needed to reconstruct the
exchange. Distinguish attempts, observations, failures and verified outcomes. Redact sensitive data
before writing. Never record credentials or secrets, including in errors.

Use this journal only for diagnosis. A journal write proves only that an entry was recorded.
Never use it to reconstruct authoritative session state, manage a queue, decide delivery or replay commands.

**Review** · Can we trace both sides of a failed exchange without adding code to either endpoint?

## 8. Translate decisions made by the owner

Route valid requests to the endpoint that owns the decision. Preserve its permissions and report a refusal
only when that endpoint actually refused. Never invent provider policy or silently replace a requested action.
When no faithful route exists, identify the missing seatd translation or transport and retain the request ID.
Distinguish malformed or misaddressed input, a host decision, failed I/O and an unknown outcome. Keep
the same attribution in the returned event and the diagnostic journal.

**Review** · Which endpoint made this decision, and what did it actually receive?
