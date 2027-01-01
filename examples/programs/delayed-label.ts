// seatd run --program examples/programs/delayed-label.ts --input '{"label":"ab-123"}'
import { cap, delay, on, program, stop } from "@seatd/program";

const printer = cap.program("printer", {
  cmd: ["tr", "a-z", "A-Z"],
  actions: {
    print: {
      input: { text: "string" },
      timeoutMs: 5000,
      stdio: { stdin: { field: "text" } },
      outcomes: { Printed: { stdout: "string" }, Failed: {} },
    },
  },
});

export default program({
  name: "delayed-label",
  input: { label: "string" },
  caps: [printer],
  timeoutMs: 15_000,
  limit: 1,
  rules: [
    on({ when: "program.started", requests: [printer.actions.print] }, ev =>
      delay(250, printer.actions.print({ text: ev.label })),
    ),
    on({ when: printer.ports.Printed, stops: ["success"] }, ev => stop("success", { label: ev.stdout })),
    on({ when: printer.ports.Failed, stops: ["failure"] }, () => stop("failure")),
  ],
});
