# Operate a program

One daemon supervises seats and owns program runs under its root. Use `seatd doctor` to confirm which daemon and identity you are using. Use `seatd ps` for the inventory and `seatd inspect ID` for an explanation. A terminal process can stay alive after a single request finishes; a run can be waiting with no process at all.

## Read one wait

Suppose the printer has finished but shipment7 has not. Start with the current obligation, not the entire log.

| Question | What to follow |
| --- | --- |
| What is waiting? | The scope, rule and outstanding request |
| Which fact is needed? | Scanner outcome for this label version, not an earlier scan |
| Who owns it? | The endpoint, client ticket or person holding this decision |
| Can it repeat? | The original operation and the owner's replay or reconciliation guarantees |
| What evidence is missing? | Application receipt, independent verdict or cleanup confirmation |

Use `seatd replay shipment7` to reconstruct decisions. A stale version, duplicate receipt or lost reply is not a new business request. Look up the original operation in the owner's records. Never issue a fresh write to discover whether the first write happened.

## Choose the right intervention

- For a terminal, use `seatd attach NAME`. A pipe has no terminal screen.
- For a decision, use `seatd choose ID` and submit only a current selection. For a reader, use [events and acknowledgements](Observers.md).
- To end owned work, use `seatd stop ID`. Check retirement separately. Do not kill a provider used by other clients.
- If a root is busy, identify its owner. Never delete a lock or start another writer. Preserve active work with its original runtime before changing versions. Rehearse upgrades on a new private root.

Build, check, fixture simulation and replay from files need no daemon. A run ID, unlike a history file, belongs to the daemon that admitted it. See [the command reference](CLI-Cheat-Sheet.md).
