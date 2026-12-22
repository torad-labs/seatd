import { verifierFor } from "@seatd/workflow/verification";
import type { Activation, Graph } from "./graph.types.ts";
import { digest } from "./values.policy.ts";

const KEY_LENGTH = 40;

// The actual activation number of a verifier depends on sibling interleaving.
// Name its slot from the producer attempt instead, before reserving either.
function bundleOf(run: Graph): void {
  const pending = run.effects.filter(
    (effect) => effect.session !== undefined && effect.state === "intended" && effect.bundle === undefined,
  );
  const bundle = digest(pending.map((effect) => effect.id));
  for (const effect of pending) {
    effect.bundle = bundle;
    const node = verifierFor(run.plan, effect.node);
    if (!effect.recovery && node !== undefined) {
      effect.verifier = { node, id: `wf-${digest([effect.id, node]).slice(0, KEY_LENGTH)}` };
    }
  }
}

function membersOf(run: Graph, bundle: string): string[] {
  const ids = new Set<string>();
  for (const effect of run.effects) {
    if (effect.bundle === bundle) {
      ids.add(effect.id);
      if (effect.verifier !== undefined) {
        ids.add(effect.verifier.id);
      }
    }
  }
  return [...ids];
}

// Transfer the reservation in the transaction accepting the producer. Later
// retries and operator substitutions acquire fresh slots rather than reusing one.
function reservedSlot(run: Graph, step: Activation): { id: string; bundle: string } | undefined {
  if (step.attempts !== 1) {
    return undefined;
  }
  for (const ref of step.sources) {
    const accepted = run.accepted[ref.version];
    const parent = run.effects.find(
      (effect) =>
        effect.activation === accepted?.activation &&
        effect.receipt !== undefined &&
        effect.verifier?.node === step.node,
    );
    if (parent?.verifier !== undefined && parent.bundle !== undefined) {
      return { id: parent.verifier.id, bundle: parent.bundle };
    }
  }
  return undefined;
}

export { bundleOf, membersOf, reservedSlot };
