import { on, program, reduce } from "@seatd/workflow";
import { expr } from "@seatd/workflow/expr";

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
    reduce({ id: "load-protocol", when: "program.started" }, { protocol: "subject" }),
    reduce({ id: "save-snapshot", when: "snapshot.done" }, { outcome: "outcome", brief: "brief" }),
    reduce({ id: "save-framing", when: "framing.done" }, { approved: "approved" }),
    reduce({ id: "save-confirm", when: "confirm.done" }, { valid: "valid" }),
    reduce({ id: "save-turn", when: "turn.done" }, { done: "done", channel: "channel" }),
    reduce({ id: "save-final", when: "final-receipt.done" }, { ok: "ok" }),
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
    on({ id: "after-final", when: "final-receipt.done" }, ({ match, stop }) =>
      match([
        { guard: expr.eq(expr.event("ok"), expr.lit(true)), intent: stop("success") },
        { intent: stop("failure") },
      ]),
    ),
  ],
});
