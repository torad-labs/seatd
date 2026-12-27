import { expr } from "@seatd/program/expr";
import {
  type Binding,
  type Controller,
  cap,
  type Effect,
  type EmitIntent,
  type Port,
  port,
  type RequestIntent,
} from "@seatd/program/program";
import type { ExerciseConfig, GradingSuite } from "./gym.ts";

const input: Port = port("Candidate", { subject: "string" });
const result: Port = port("Finding", { answer: "boolean" });
const verified: Port = port("Verified", {
  reward: "number",
  evidence: "string",
  cleaned: "boolean",
  end: "string",
});
const missing: Port = port("Missing", { reason: "string" });
const inspect: Effect = { input: input.schema, outcomes: { report: result.schema } };
const production: Binding<{ inspect: Effect }> = cap.program("production", {
  cmd: ["real-command"],
  actions: { inspect },
});
const fixture = cap.program("fixture", { cmd: ["isolated"], actions: { inspect } });
const examiner = cap.program("judge", {
  cmd: ["check"],
  actions: {
    grade: {
      input: result.schema,
      outcomes: { [verified.name]: verified.schema, [missing.name]: missing.schema },
    },
  },
});
const labels: GradingSuite = { examiner, verified, missing };
const review: readonly [
  Controller & { intent: RequestIntent },
  Controller & { intent: EmitIntent; ports: Readonly<Record<string, Port["schema"]>> },
] = [
  {
    id: "inspect",
    when: input.name,
    requests: [production.actions.inspect.key],
    intent: {
      kind: "request",
      action: production.actions.inspect.key,
      cap: production.id,
      reads: {},
      payload: { subject: expr.event("subject") },
    },
  },
  {
    id: "report",
    when: "report",
    emits: [result.name],
    ports: { [result.name]: result.schema },
    intent: { kind: "emit", port: result.name, payload: { answer: expr.event("answer") } },
  },
] as const;
const config: ExerciseConfig = {
  participant: review,
  input,
  result,
  replaces: production,
  world: fixture,
  labels,
};

export { config, input, inspect, labels, production, result, review, verified };
