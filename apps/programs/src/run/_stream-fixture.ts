import { cap, type EndpointCapability, type StreamCapability } from "@seatd/program/capabilities";
import { on, program } from "@seatd/program/program";
import { compileProgram, type EvidencePort } from "@seatd/program/reactions";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { launch } from "./program.service.ts";

const readOutcome = "Read";
const run = "inspection";
const timeoutMs = 10_000;
const first = cap.stream("primary", { source: "channels", events: ["ready"] });
const second = cap.stream("secondary", { source: "channels", events: ["finished"] });

const combined = cap.stream("combined", { source: "channels", events: ["ready", "finished"] });

function streamInputs(
  tool: EndpointCapability,
  isMixed: boolean,
): {
  caps: (EndpointCapability | StreamCapability)[];
  requires: EvidencePort[];
} {
  if (isMixed) {
    return {
      caps: [tool, combined],
      requires: [
        { id: "last", event: "finished", producer: combined.source, generation: 1, after: [] },
        { id: "first", event: "ready", producer: combined.id, generation: 1, after: [] },
      ],
    };
  }
  return {
    caps: [tool, first, second],
    requires: [first.id, second.id].map((producer, index) => ({
      id: `slot${index}`,
      producer,
      generation: 1,
      after: [],
    })),
  };
}

function admit(store: WorkflowStore, isMixed = false, hasAlternates = false): void {
  const tool = cap.endpoint("checker", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: {
        id: "checker",
        cwd: "/tmp",
        workspace: "isolated",
        argv: ["check"],
        adapter: "jsonl",
        io: "jsonl",
      },
      actions: ["read"],
      cleanupMs: timeoutMs,
      catalog: { adapter: "seatd:jsonl", revision: "1" },
    },
  });
  const { caps, requires } = streamInputs(tool, isMixed);
  if (hasAlternates) {
    for (const [index, entry] of requires.entries()) {
      requires[index] = {
        ...entry,
        anyOf: requires.filter((other) => other.id !== entry.id).map((other) => other.id),
      };
    }
  }
  const plan = compileProgram(
    program({
      name: run,
      caps,
      initial: {},
      reducers: [],
      rules: [
        on({ id: "check", when: "program.started" }, ({ request }) => request("checker.read", {})),
        on({ id: "done", when: readOutcome }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps,
      requires,
      timeoutMs,
      action: "checker.read",
      contract: {
        scope: "observations",
        proof: "Read",
        limit: 1,
        effects: { "checker.read": { input: {}, outcomes: { [readOutcome]: {} } } },
      },
    },
  );
  new ReactionStore(store).admit(
    { ...launch({ plan, run, input: "sample" }, "reader"), version: 2 },
    Date.now(),
  );
}

export { admit, combined, first, run, second, timeoutMs };
