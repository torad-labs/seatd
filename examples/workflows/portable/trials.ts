import { interactive, native, type Recipe } from "@seatd/gym";
const SWITCHES = 2;
const TIMEOUT_MS = 20_000;
const CLEANUP_MS = 5000;

// Logical template only. The submitting host places the peer and pins the executable adapter.
function recipe(actions: readonly string[]): Recipe {
  return {
    name: "bench",
    capacity: 1,
    maxSteps: SWITCHES,
    timeoutMs: TIMEOUT_MS,
    trials: [
      {
        id: "first",
        caseId: "switch",
        attempt: "one",
        seed: "off",
        worldVersion: "lamp.v1",
        evidenceVersion: "reading.v1",
      },
    ],
    endpoint: {
      template: { id: "bench", cwd: "/", workspace: "shared", argv: ["bun", "world.ts"], io: "jsonl" as const, adapter: "jsonl" },
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      actions,
      cleanupMs: CLEANUP_MS,
    },
  };
}

export default {
  interactive: interactive(recipe(["reset", "step"])),
  native: native(recipe(["episode"])),
};
