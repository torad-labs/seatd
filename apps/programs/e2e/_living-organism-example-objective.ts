import { spec } from "@seatd/program";
import {
  type CheckObjective,
  deriveObjective,
  type ExtensionPort,
  type Source,
} from "@seatd/program/reactions";

const CHILD_TIMEOUT_MS = 600_000;
const PORT_RESERVE_MS = 5000;
const FAST_GATE_EFFECT = "fastGate.check";

function effectsWhere(source: Source, isKept: (name: string) => boolean): NonNullable<Source["effects"]> {
  return Object.fromEntries(Object.entries(source.effects ?? {}).filter(([name]) => isKept(name)));
}

/** What the example's own declarations leave to its launcher: its two ports, and what a child of either may do. */
function livingOrganismObjective(source: Source): CheckObjective {
  const { contract, ...derived } = deriveObjective(source);
  const child: CheckObjective = {
    action: FAST_GATE_EFFECT,
    timeoutMs: CHILD_TIMEOUT_MS,
    caps: (source.caps ?? []).filter(({ id }) => id === "fastGate"),
    specs: source.specs ?? [],
    contract: spec({
      scope: "evolve-branch-envelope",
      limit: 8,
      proof: "gateClean",
      effects: effectsWhere(source, (name) => name === FAST_GATE_EFFECT),
    }),
  };
  const ports = ["evolveBranch", "loops"].map(
    (id): ExtensionPort => ({
      id,
      isOpenTopology: true,
      actions: [FAST_GATE_EFFECT],
      reserveMs: PORT_RESERVE_MS,
      child,
    }),
  );
  return {
    ...derived,
    extension: { maxProposals: 16, maxChildren: 8, maxActions: 64, maxDepth: 2, ports },
    // The example never runs a subprogram to its end, so it has no rule for how one ends.
    ...(contract && {
      contract: { ...contract, effects: effectsWhere(source, (name) => name !== "loops.run") },
    }),
  };
}

export { livingOrganismObjective };
