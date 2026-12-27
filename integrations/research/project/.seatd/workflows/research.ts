import { on, port, program, reduce, type RequestIntent, stop, type StopIntent } from "@seatd/program";
import { expr } from "@seatd/program/expr";

const turn = port<{ done: boolean; channel: string }>("turn.done", { done: "boolean", channel: "string" });
const finalReceipt = port<{ ok: boolean }>("final-receipt.done", { ok: "boolean" });

// The caller supplies the action contracts and answers these requests.
const snapshot: RequestIntent = { kind: "request", action: "snapshot", reads: { protocol: "protocol" } };
const failed: StopIntent = { kind: "stop", disposition: "failure" };

export default program({
  name: "research",
  initial: {
    protocol: "",
    brief: "",
    channel: "",
    outcome: "",
    approved: false,
    valid: false,
    done: false,
    ok: false,
  },
  reducers: [
    reduce("program.started", (_, event) => ({ protocol: event.subject })),
    reduce("snapshot.done", (_, event) => ({ outcome: event.outcome, brief: event.brief })),
    reduce("framing.done", (_, event) => ({ approved: event.approved })),
    reduce("confirm.done", (_, event) => ({ valid: event.valid })),
    reduce(turn, (_, event) => ({ done: event.done, channel: event.channel })),
    reduce(finalReceipt, (_, event) => ({ ok: event.ok })),
  ],
  rules: [
    {
      id: "inspect",
      when: "program.started",
      reads: ["protocol"],
      requests: ["snapshot"],
      intent: snapshot,
    },
    {
      id: "route-snapshot",
      when: "snapshot.done",
      reads: ["protocol", "brief"],
      requests: ["framing", "turn", "pause"],
      stops: ["failure"],
      intent: {
        kind: "match",
        branches: [
          { guard: expr.eq(expr.event("outcome"), expr.lit("refused")), intent: failed },
          {
            guard: expr.eq(expr.event("outcome"), expr.lit("framing")),
            intent: { kind: "request", action: "framing", reads: { protocol: "protocol" } },
          },
          {
            guard: expr.eq(expr.event("outcome"), expr.lit("wake")),
            intent: { kind: "request", action: "turn", reads: { brief: "brief" } },
          },
          { intent: { kind: "request", action: "pause", reads: { protocol: "protocol" } } },
        ],
      },
    },
    {
      id: "after-framing",
      when: "framing.done",
      reads: ["approved", "protocol"],
      requests: ["confirm"],
      stops: ["failure"],
      intent: {
        kind: "choose",
        field: "approved",
        yes: { kind: "request", action: "confirm", reads: { protocol: "protocol" } },
        no: failed,
      },
    },
    {
      id: "after-confirm",
      when: "confirm.done",
      reads: ["valid", "protocol"],
      requests: ["snapshot"],
      stops: ["failure"],
      intent: { kind: "choose", field: "valid", yes: snapshot, no: failed },
    },
    {
      id: "after-pause",
      when: "pause.done",
      reads: ["protocol"],
      requests: ["snapshot"],
      stops: ["failure"],
      intent: {
        kind: "match",
        branches: [
          { guard: expr.eq(expr.event("resume"), expr.lit(true)), intent: snapshot },
          { intent: failed },
        ],
      },
    },
    {
      id: "after-turn",
      when: turn.name,
      reads: ["channel", "protocol"],
      requests: ["final-receipt", "snapshot"],
      intent: {
        kind: "match",
        branches: [
          {
            guard: expr.eq(expr.event("done"), expr.lit(true)),
            intent: { kind: "request", action: "final-receipt", reads: { channel: "channel" } },
          },
          { intent: snapshot },
        ],
      },
    },
    on({ when: finalReceipt, stops: ["success", "failure"] }, event =>
      event.ok ? stop("success") : stop("failure"),
    ),
  ],
});
