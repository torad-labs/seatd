import { compose, effectPort, fragment } from "@seatd/workflow/fragments";
import { on, program, reduce, type Source } from "@seatd/workflow/program";

const meter = effectPort("inspect", {
  input: { lamp: "string" },
  outcomes: { measured: { lit: "boolean" } },
});
const measurement = meter.result("measured");

// A measurement reports a fact. Only the caller decides whether darkness is acceptable.
const lamp = program({
  name: "lamp",
  initial: { lamp: "" },
  reducers: [reduce({ id: "identify", when: "program.started" }, { lamp: "subject" })],
  rules: [on({ id: "sample", when: "program.started" }, () => meter.request({ lamp: "lamp" }))],
});

function host(work: Source, policy: "requireLight" | "record"): Source {
  const reader = program({
    name: policy,
    initial: { lit: false },
    reducers: [measurement.reduce("read", { lit: "lit" })],
    rules: [
      on({ id: "finish", when: measurement.when }, ({ choose, stop }) => {
        if (policy === "record") {
          return stop("success");
        }
        return choose("lit", { yes: stop("success"), no: stop("failure") });
      }),
    ],
  });
  return compose(policy, [fragment("meter", work), fragment("reader", reader)]);
}

export { host, lamp };
