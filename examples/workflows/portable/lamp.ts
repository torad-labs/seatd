import { compose, fragment } from "@seatd/program/fragments";
import { on, program, reduce, type Source, stop } from "@seatd/program";

const meter = {
  input: { lamp: "string" },
  outcomes: { measured: { lit: "boolean" } },
} as const;

// A measurement reports a fact. Only the caller decides whether darkness is acceptable.
const lamp = program({
  name: "lamp",
  initial: { lamp: "" },
  reducers: [reduce("program.started", (_, start) => ({ lamp: start.subject }))],
  rules: [on({ id: "sample", when: "program.started" }, ({ request }) => request("inspect", { lamp: "lamp" }))],
});

function host(work: Source, policy: "requireLight" | "record"): Source {
  const reader = program({
    name: policy,
    initial: { lit: false },
    reducers: [reduce("measured", (_, sample) => ({ lit: sample.lit }))],
    rules: [
      policy === "record"
        ? on({ when: "measured", stops: ["success"] }, () => stop("success"))
        : on({ when: "measured", stops: ["success", "failure"] }, sample =>
            sample.lit ? stop("success") : stop("failure"),
          ),
    ],
  });
  return { ...compose(policy, [fragment("meter", work), fragment("reader", reader)], {terminals:["reader"]}), effects: { inspect: meter }, limit: 1, timeoutMs: 20_000 };
}

export { host, lamp };
