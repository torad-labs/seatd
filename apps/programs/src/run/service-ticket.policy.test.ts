import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import type { ProgramPlan } from "@seatd/program/reactions";
import { admission, binding, plan as inspection } from "../composition/_inspection.ts";
import type { Admission } from "./reactions.types.ts";
import { admittedServices, ticketFor } from "./service-ticket.policy.ts";

const service = cap.service("lab.model", {
  serviceId: "model",
  mode: "shared-service",
  revision: "r1",
  capacity: 1,
  queue: 1,
  actions: ["predict"],
});
const plan: ProgramPlan = { ...inspection, caps: [service] };

test("a service client with a dot in its ID gets its own ticket, but a run admitted before that replays without", () => {
  const services = admittedServices(plan, {
    [service.id]: { kind: "service", serviceId: "model", revision: "r1", ticketId: "ticket-1", binding },
  });
  const current: Admission = { ...admission, plan, ...services };
  expect(ticketFor(current, "lab.model.predict")).toEqual({
    id: "ticket-1",
    provider: "model",
    revision: "r1",
    client: "lab.model",
  });
  const { hasDottedServices: _absent, ...older } = current;
  expect(ticketFor(older, "lab.model.predict")).toBeUndefined();
});
