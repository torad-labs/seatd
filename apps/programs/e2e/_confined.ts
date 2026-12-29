import { type CheckObjective, confinedEndpoint, type ProgramPlan } from "@seatd/program/reactions";
import { ECHO } from "../src/run/_guest.ts";
import { plan, TIMEOUT_MS } from "./_batch.ts";

// All fixture fields fit in one unsigned LEB byte.
function field(hex: string): string {
  return Uint8Array.of(Uint8Array.fromHex(hex).length).toHex() + hex;
}

function name(text: string): string {
  return field(new TextEncoder().encode(text).toHex());
}

// Preserve the memory import, add a function import, and export function 1 instead of 0.
function importing(namespace: string, service: string): Uint8Array {
  const memory = `${name("seatd")}${name("memory")}02010101`;
  const imports = field(`02${memory}${name(namespace)}${name(service)}0000`);
  return Uint8Array.fromHex(
    ECHO.toHex()
      .replace(field(`01${memory}`), imports)
      .replace("6d00000a", "6d00010a"),
  );
}

function transform(body: string): Uint8Array {
  return Uint8Array.fromHex(ECHO.toHex().replace("0601040020000b", field(`01${field(body)}`)));
}

// Trap if any byte after the input is populated; otherwise replace the leading slash with '!'.
const PROBE = transform(
  "01017f20002101034020012d00000440000b200141016a220141808004490d000b410041213a000020000b",
);
const SPIN = transform("0003400c000b20000b");

interface Submission {
  action: "run";
  plan: ProgramPlan;
  objective: CheckObjective;
  subject: string;
}

function submission(bytes: Uint8Array, subject: string): Submission {
  const objective: CheckObjective = {
    action: "transform",
    timeoutMs: TIMEOUT_MS,
    endpoint: confinedEndpoint({ id: "filter", bytes, cleanupMs: 5000 }),
  };
  return { action: "run", plan: plan("filter", objective), objective, subject };
}

export { importing, PROBE, SPIN, submission };
