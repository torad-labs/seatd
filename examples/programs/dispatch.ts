import { cap, cluster, on, port, reduce, stop } from "@seatd/program";

// tr uppercases the entire JSON line, including the field name.
const prepared = port<{ LABEL: string }>("label.prepared", { LABEL: "string" });
const printer = cap.program("printer", {
  cmd: ["tr", "a-z", "A-Z"],
  io: "stdio",
  actions: {
    normalize: {
      input: { label: "string" },
      outcomes: { "label.prepared": prepared.schema, "printer.failed": {} },
    },
  },
});
const scanner = cap.program("scanner", {
  cmd: ["grep", "-Ex", '^\\{"LABEL":"[A-Z]{2}-[0-9]{3}"\\}$'],
  io: "stdio",
  actions: {
    validate: {
      input: { LABEL: "string" },
      outcomes: { "label.valid": {}, "label.invalid": {} },
    },
  },
});

export default cluster("dispatch", {
  seats: { printer, scanner },
  clients: {},
  wires: [[printer.ports["label.prepared"], scanner.ports.validate]],
  budget: { maxActions: 2, maxWallMs: 60_000 },
  initial: { cleaned: "" },
  rules: [
    on({ when: "program.started", requests: [printer.actions.normalize] }, start =>
      printer.actions.normalize({ label: start.subject }),
    ),
    reduce(prepared, (_, label) => ({ cleaned: label.LABEL })),
    on({ when: prepared, requests: [scanner.actions.validate] }, label =>
      scanner.actions.validate({ LABEL: label.LABEL }),
    ),
    on({ when: "printer.failed", stops: ["failure"] }, () => stop("failure")),
    on({ when: "label.valid", stops: ["success"] }, () => stop("success")),
    on({ when: "label.invalid", stops: ["failure"] }, () => stop("failure")),
  ],
});
