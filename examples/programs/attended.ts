import { cap, choose, on, program, stop } from "@seatd/program";

const preview = cap.program("preview", {
  cmd: ["cat"],
  io: "stdio",
  actions: {
    render: { input: { title: "string" }, outcomes: { Rendered: {}, Unavailable: {} } },
  },
});

export default program({
  name: "proofreading",
  mode: "attended",
  caps: [preview],
  timeoutMs: 900_000,
  limit: 2,
  policy: { rule: "proof", role: "editor", checkpoint: "draft", visible: [], limit: 1, mode: "human" },
  rules: [
    on({ when: "program.started", requests: [preview.actions.render] }, start =>
      preview.actions.render({ title: start.subject }),
    ),
    on({ id: "proof", when: "Rendered", chooses: ["review"], stops: ["success", "failure"] }, () =>
      choose("review", {
        context: [],
        options: { accept: stop("success"), reject: stop("failure") },
      }),
    ),
    on({ when: "Unavailable", stops: ["failure"] }, () => stop("failure")),
  ],
});
