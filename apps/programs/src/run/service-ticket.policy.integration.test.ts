import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { on, program, spec } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";
import { replayProgram } from "./_replay-program.ts";
import { launch } from "./program.service.ts";
import { advance, type History, initial } from "./reactions.policy.ts";
import type { Admission, Entry, Input } from "./reactions.types.ts";
import { admittedServices } from "./service-ticket.policy.ts";

const started = 100;
const service = cap.service("lab.model", {
  serviceId: "model",
  mode: "shared-service",
  revision: "r1",
  capacity: 1,
  queue: 1,
  actions: ["predict"],
});
const plan = compileProgram(
  program({
    name: "ask",
    caps: [service],
    initial: {},
    rules: [
      on({ id: "begin", when: "program.started" }, ({ request }) => request("lab.model.predict", {})),
      on({ id: "end", when: "predicted" }, ({ stop }) => stop("success")),
    ],
  }),
  {
    action: "lab.model.predict",
    timeoutMs: 5000,
    caps: [service],
    contract: spec({
      scope: "ask",
      limit: 1,
      proof: "predicted",
      effects: { "lab.model.predict": { cap: "lab.model", input: {}, outcomes: { predicted: {} } } },
    }),
  },
);

function historyOf(admission: Admission): History {
  const entries: Entry[] = [];
  function record(input: Input): Entry["cut"] {
    const step = { input, seq: entries.length + 1, at: started };
    const cut = advance(admission, entries.at(-1)?.cut ?? initial(admission, started), step);
    entries.push({ ...step, cut });
    return cut;
  }
  record({ kind: "reduce" });
  const { request } = record({ kind: "dispatch", binding: admission.binding });
  if (!request) {
    throw new Error("Missing dispatch");
  }
  const served = request.ticket && { served: request.ticket.revision };
  const receipt = { request, application: "answer", outcome: "predicted", fields: {}, ...served };
  record({ kind: "receipt", receipt });
  record({ kind: "reduce" });
  return { admission, started, entries };
}

test("a service client with a dot in its ID gets its own ticket, but a run admitted before that replays without", async () => {
  const admission = launch({ plan, run: "question", input: "draft" }, "reader");
  const { binding } = admission;
  const services = admittedServices(plan, {
    [service.id]: { kind: "service", serviceId: "model", revision: "r1", ticketId: "ticket-1", binding },
  });
  const current = await replayProgram(historyOf({ ...admission, ...services }));
  expect(current).toMatchObject({
    disposition: "success",
    request: { ticket: { id: "ticket-1", provider: "model", revision: "r1", client: "lab.model" } },
  });
  const { hasDottedServices: _absent, ...older } = services;
  const prior = await replayProgram(historyOf({ ...admission, ...older }));
  expect(prior.disposition).toBe("success");
  expect(prior.request?.ticket).toBeUndefined();
});
