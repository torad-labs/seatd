import { cap, cluster, on, port, reduce, stop } from "@seatd/program";

const prepared = port<{ stdout: string }>("label.prepared", { stdout: "string" });
const printer = cap.program("printer", {
  cmd: ["tr", "a-z", "A-Z"],
  actions: {
    normalize: {
      input: { label: "string" },
      stdio: { stdin: { field: "label" } },
      outcomes: { "label.prepared": prepared.schema, "printer.failed": {} },
    },
  },
});
const scanner = cap.program("scanner", {
  cmd: ["grep", "-Ex", "[A-Z]{2}-[0-9]{3}"],
  actions: {
    validate: {
      input: { stdout: "string" },
      stdio: { stdin: { field: "stdout" } },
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
    reduce(prepared, (_, label) => ({ cleaned: label.stdout })),
    on({ when: prepared, requests: [scanner.actions.validate] }, label =>
      scanner.actions.validate({ stdout: label.stdout }),
    ),
    on({ when: "printer.failed", stops: ["failure"] }, () => stop("failure")),
    on({ when: "label.valid", stops: ["success"] }, () => stop("success")),
    on({ when: "label.invalid", stops: ["failure"] }, () => stop("failure")),
  ],
});
