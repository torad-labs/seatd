import { on, program, reduce, stop } from "@seatd/program";
import { expr } from "@seatd/program/expr";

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
    reduce("turn.done", (_, event) => ({ done: event.done, channel: event.channel })),
    reduce("final-receipt.done", (_, event) => ({ ok: event.ok })),
  ],
  rules: [
    on({ id: "inspect", when: "program.started" }, ({ request }) =>
      request("snapshot", { protocol: "protocol" }),
    ),
    on({ id: "route-snapshot", when: "snapshot.done" }, ({ match, request, stop }) =>
      match([
        { guard: expr.eq(expr.event("outcome"), expr.lit("refused")), intent: stop("failure") },
        {
          guard: expr.eq(expr.event("outcome"), expr.lit("framing")),
          intent: request("framing", { protocol: "protocol" }),
        },
        {
          guard: expr.eq(expr.event("outcome"), expr.lit("wake")),
          intent: request("turn", { brief: "brief" }),
        },
        { intent: request("pause", { protocol: "protocol" }) },
      ]),
    ),
    on({ id: "after-framing", when: "framing.done" }, ({ choose, request, stop }) =>
      choose("approved", {
        yes: request("confirm", { protocol: "protocol" }),
        no: stop("failure"),
      }),
    ),
    on({ id: "after-confirm", when: "confirm.done" }, ({ choose, request, stop }) =>
      choose("valid", {
        yes: request("snapshot", { protocol: "protocol" }),
        no: stop("failure"),
      }),
    ),
    on({ id: "after-pause", when: "pause.done" }, ({ match, request, stop }) =>
      match([
        {
          guard: expr.eq(expr.event("resume"), expr.lit(true)),
          intent: request("snapshot", { protocol: "protocol" }),
        },
        { intent: stop("failure") },
      ]),
    ),
    on({ id: "after-turn", when: "turn.done" }, ({ match, request }) =>
      match([
        {
          guard: expr.eq(expr.event("done"), expr.lit(true)),
          intent: request("final-receipt", { channel: "channel" }),
        },
        { intent: request("snapshot", { protocol: "protocol" }) },
      ]),
    ),
    on({ when: "final-receipt.done", stops: ["success", "failure"] }, event =>
      event.ok ? stop("success") : stop("failure"),
    ),
  ],
});
