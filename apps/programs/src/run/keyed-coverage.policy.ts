import type { EvidencePort } from "@seatd/program/reactions";

interface Frontier {
  readonly ports: readonly EvidencePort[];
  readonly consumed: readonly { readonly fact: { readonly id: string } }[];
}

// A winning producer can unlock an alternative without fabricating a second
// observation. Hard predecessors still have to finish, including on a chain.
function coveredPorts(frontier: Frontier): ReadonlySet<string> {
  const covered = new Set(frontier.consumed.map(({ fact }) => fact.id));
  for (let prior = -1; prior !== covered.size; ) {
    prior = covered.size;
    for (const port of frontier.ports) {
      if (port.anyOf?.some((id) => covered.has(id)) && port.after.every((id) => covered.has(id))) {
        covered.add(port.id);
      }
    }
  }
  return covered;
}

function obligations(frontier: Frontier): Set<string> {
  const dependencies = new Set(frontier.ports.flatMap((port) => [...port.after, ...(port.anyOf ?? [])]));
  const needed = new Set(frontier.ports.filter((port) => !dependencies.has(port.id)).map((port) => port.id));
  const connected = new Set(needed);
  const byId = new Map(frontier.ports.map((port) => [port.id, port]));
  for (const id of connected) {
    const port = byId.get(id);
    if (port !== undefined) {
      for (const dep of [...port.after, ...(port.anyOf ?? [])]) {
        connected.add(dep);
      }
    }
  }
  for (const port of frontier.ports) {
    if (!connected.has(port.id)) {
      needed.add(port.id);
    }
  }
  return needed;
}

function missingPorts(frontier: Frontier): readonly EvidencePort[] {
  const covered = coveredPorts(frontier);
  const needed = obligations(frontier);
  for (let prior = -1; prior !== needed.size; ) {
    prior = needed.size;
    for (const port of frontier.ports) {
      if (needed.has(port.id) && !covered.has(port.id)) {
        for (const id of port.after) {
          needed.add(id);
        }
      }
    }
  }
  return frontier.ports.filter((port) => needed.has(port.id) && !covered.has(port.id));
}

export { coveredPorts, missingPorts };
