import type { CheckObjective, ExtensionPort } from "./program.types.ts";
import { eligible, named } from "./requirements.policy.ts";

function exclusive(goal: CheckObjective, holding: boolean): Set<string> {
  const ids = new Set<string>();
  for (const resource of goal.resources ?? []) {
    if (!named(resource.id) || !Number.isSafeInteger(resource.capacity) || resource.capacity < 1)
      throw new Error("Invalid resource capacity");
    if (resource.capacity === 1 && (!holding || resource.held)) ids.add(resource.id);
  }
  if (goal.endpoint?.template.workspace === "shared") ids.add("workspace:" + goal.endpoint.template.cwd);
  for (const cap of goal.caps ?? []) {
    if (cap.mode !== "exclusive") continue;
    if (cap.kind === "service") {
      if (cap.capacity === 1) ids.add("service:" + (cap.serviceId ?? cap.id));
    } else if (cap.endpoint.template.workspace === "shared")
      ids.add("workspace:" + cap.endpoint.template.cwd);
  }
  return ids;
}

/** A producer is independent only once all its AND edges and a real OR alternative can progress. */
function checkWaits(parent: CheckObjective, ports: readonly ExtensionPort[]): void {
  const held = exclusive(parent, true);
  if (!held.size) return;
  const blocked = new Map<string, string[]>();
  const queue = ports.map((port) => ({ root: port.id, child: port.child, path: [parent.action, port.id] }));
  for (const { root, child, path } of queue) {
    if (blocked.has(root)) continue;
    const resource = [...exclusive(child, false)].find((id) => held.has(id));
    if (resource) {
      blocked.set(root, [...path, resource, parent.action]);
      continue;
    }
    for (const nested of child.extension?.ports ?? [])
      queue.push({ root, child: nested.child, path: [...path, nested.id] });
  }
  const done = new Set<string>();
  const waits = parent.requires ?? [];
  for (let size = -1; size !== done.size; ) {
    size = done.size;
    for (const wait of waits) if (!blocked.has(wait.id) && eligible(wait, done)) done.add(wait.id);
  }
  const witnesses: string[][] = [];
  for (const wait of waits) {
    const path = blocked.get(wait.id);
    if (path && !wait.anyOf?.some((id) => done.has(id))) witnesses.push(path);
  }
  const witness = witnesses.toSorted((a, b) => a.length - b.length)[0];
  if (witness)
    throw new Error(
      "WAIT_CYCLE: " +
        witness.join(" → ") +
        "; release the exclusive resource before attaching or use an independent workspace",
    );
}
export { checkWaits };
