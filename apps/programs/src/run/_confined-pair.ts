import { cap } from "@seatd/program/capabilities";
import { on, program, spec } from "@seatd/program/program";
import { compileProgram, confinedEndpoint, type ProgramPlan } from "@seatd/program/reactions";
import { ECHO } from "./_guest.ts";

const TIMEOUT_MS = 30_000;
const endpoint = confinedEndpoint({ id: "echo", bytes: ECHO, cleanupMs: 5000 });
/** The IDs of the pair's capabilities, in the order it asks them. */
const members = ["first", "text.second"] as const;
const caps = members.map((id) => cap.endpoint(id, { kind: "transform-wasm", mode: "exclusive", endpoint }));

/** A program that has two confined modules transform its subject, one after the other. */
const pair: ProgramPlan = compileProgram(
  program({
    name: "pair",
    caps,
    initial: {},
    rules: [
      on({ id: "begin", when: "program.started" }, ({ request }) => request("first.transform", {})),
      on({ id: "next", when: "converted" }, ({ request }) => request("text.second.transform", {})),
      on({ id: "done", when: "finished" }, ({ stop }) => stop("success")),
    ],
  }),
  {
    action: "first.transform",
    timeoutMs: TIMEOUT_MS,
    caps,
    contract: spec({
      scope: "pair",
      limit: 2,
      proof: "finished",
      effects: {
        "first.transform": { cap: "first", input: {}, outcomes: { converted: {} } },
        "text.second.transform": { cap: "text.second", input: {}, outcomes: { finished: {} } },
      },
    }),
  },
);

export { endpoint, members, pair };
