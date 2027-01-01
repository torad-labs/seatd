// seatd run --program examples/programs/stream-label.ts
import { awakeable, cap, on, port, program, reduce, stop } from "@seatd/program";

const Order = port("Order", { label: "string" });
const Tick = port("Tick", { tick: "number", at: "number" });
const orders = cap.stream("orders", {
  source: "command",
  cmd: ["printf", "%s\\n", '{"event":"Order","label":"ab-123"}'],
  events: ["Order"],
});
const clock = cap.stream("clock", { source: "timer", intervalMs: 250, events: ["Tick"] });
const printer = cap.program("printer", {
  cmd: ["tr", "a-z", "A-Z"],
  actions: {
    print: {
      input: { text: "string" },
      stdio: { stdin: { field: "text" } },
      outcomes: { Printed: { stdout: "string" }, Failed: {} },
    },
  },
});

export default program({
  name: "stream-label",
  caps: [orders, clock, printer],
  initial: { label: "" },
  timeoutMs: 15_000,
  limit: 1,
  rules: [
    on({ when: "program.started", wakes: [Order], stops: ["failure"] }, () =>
      awakeable(Order, { deadlineMs: 5000, onExpire: stop("failure") }),
    ),
    reduce(Order, (_, order) => ({ label: order.label })),
    on({ when: Order, wakes: [Tick], stops: ["failure"] }, () =>
      awakeable(Tick, { deadlineMs: 5000, onExpire: stop("failure") }),
    ),
    on({ when: Tick, requests: [printer.actions.print] }, (_, ctx) =>
      printer.actions.print({ text: ctx.state.label }),
    ),
    on({ when: printer.ports.Printed, stops: ["success"] }, ev => stop("success", { label: ev.stdout })),
    on({ when: printer.ports.Failed, stops: ["failure"] }, () => stop("failure")),
  ],
});
