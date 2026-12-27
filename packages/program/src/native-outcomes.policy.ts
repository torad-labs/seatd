import type { CheckObjective, Endpoint } from "./program-data.types.ts";

const maxExit = 255;
function validateCodes(
  codes: Readonly<Record<string, string>>,
  outcomes: Readonly<Record<string, unknown>>,
  label: string,
): void {
  if (!codes || typeof codes !== "object" || Array.isArray(codes) || !Object.keys(codes).length)
    throw new Error(label + ": expected an exit code map");
  for (const [key, target] of Object.entries(codes)) {
    const code = Number(key);
    if (
      String(code) !== key ||
      !Number.isSafeInteger(code) ||
      code < 0 ||
      code > maxExit ||
      typeof target !== "string" ||
      !Object.hasOwn(outcomes, target)
    )
      throw new Error(label + ": invalid exit mapping " + key + " → " + String(target));
  }
}

function checkNativeOutcomes(objective: CheckObjective): void {
  const effects = objective.contract?.effects;
  if (!effects) return;
  function endpointFor(endpoint: Endpoint, names: readonly string[], prefix: string): void {
    const io = endpoint.template.io;
    if (io === undefined || io === "jsonl") return;
    for (const name of names) {
      const qualified = prefix + name;
      const effect = effects?.[qualified] ?? effects?.[name];
      if (!effect) continue;
      const pair = endpoint.outcomes?.[name];
      if (
        !pair ||
        pair.success === pair.failure ||
        !Object.hasOwn(effect.outcomes, pair.success) ||
        !Object.hasOwn(effect.outcomes, pair.failure)
      ) {
        throw new Error(
          qualified + ": native " + io + " requires distinct declared success and failure outcomes",
        );
      }
      if (pair.exitCodes !== undefined) {
        if (io !== "stdio") throw new Error(qualified + ": exit codes require native stdio");
        validateCodes(pair.exitCodes, effect.outcomes, qualified);
      }
    }
  }
  if (objective.endpoint) endpointFor(objective.endpoint, objective.endpoint.actions, "");
  for (const cap of objective.caps ?? []) {
    if (cap.kind !== "daemon-stream" && cap.endpoint)
      endpointFor(cap.endpoint, cap.kind === "service" ? cap.actions : cap.endpoint.actions, cap.id + ".");
  }
}

export { checkNativeOutcomes, validateCodes };
