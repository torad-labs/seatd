import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import { cap, on, program, type Source } from "./program.types.ts";
import { verifyReactions } from "./reactions.policy.ts";

const found = "Found";
const failed = "Failed";
const absent = "Absent";

function search(
  io: "stdio" | "agent" | "pty" | "jsonl",
  isSingle: boolean,
  exitCodes?: Readonly<Record<string, string>>,
): Source {
  const outcomes: Record<string, Record<string, never>> = { [found]: {} };
  if (!isSingle) {
    outcomes[failed] = {};
    outcomes[absent] = {};
  }
  let action = "read";
  if (io === "agent") {
    action = "prompt";
  }
  const binding = cap.program("tool", {
    cmd: ["inspect"],
    io,
    actions: {
      [action]: { input: {}, outcomes, ...(exitCodes && { exitCodes }) },
    },
  });
  const rules = [
    on({ id: "open", when: "program.started" }, ({ request }) => request(`tool.${action}`, {})),
    on({ id: "success", when: "Found" }, ({ stop }) => stop("success")),
  ];
  if (!isSingle) {
    rules.push(on({ id: "absent", when: "Absent" }, ({ stop }) => stop("failure")));
    rules.push(on({ id: "error", when: "Failed" }, ({ stop }) => stop("failure")));
  }
  return program({ name: "search", caps: [binding], rules });
}

test("unmapped native outcomes are rejected at admission, before executing the program", () => {
  for (const io of ["stdio", "pty", "agent"] as const) {
    expect(() => compile("program", search(io, true))).toThrow("success and failure");
  }
  expect(compile("program", search("jsonl", true)).objective.contract?.proof).toBe("Found");
});

test("stdio exit mappings must name a declared result and survive independent verification", () => {
  const plan = compile("program", search("stdio", false, { "0": "Found", "1": "Absent", "2": "Failed" }));
  const [tool] = plan.caps ?? [];
  if (tool?.kind !== "pipe-tool") {
    throw new Error("Missing native tool");
  }
  expect(tool.endpoint.outcomes?.read?.exitCodes?.["1"]).toBe("Absent");
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  for (const code of ["-1", "01", "256", "1.5", " 2"]) {
    expect(() => search("stdio", false, { [code]: "Absent" })).toThrow("invalid exit mapping");
  }
  expect(() => search("stdio", false, { "3": "Other" })).toThrow("invalid exit mapping");
  expect(() => search("jsonl", false, { "1": "Absent" })).toThrow("native stdio");
  const changed = compile("program", search("stdio", false, { "1": "Found" }));
  expect(() => verifyReactions(changed, plan.objective)).toThrow("capabilities");
});

const judgeTimeoutMs = 2500;

test("stdio outcomeField supports multi-outcome discriminators and action timeouts", () => {
  const multi = cap.program("runner", {
    cmd: ["evaluate"],
    io: "stdio",
    actions: {
      judge: {
        input: {},
        outcomeField: "event",
        timeoutMs: judgeTimeoutMs,
        outcomes: { [found]: {}, [absent]: {}, [failed]: {} },
      },
    },
  });
  const multiPlan = compile(
    "program",
    program({
      name: "multi-stdio",
      caps: [multi],
      rules: [
        on({ id: "open", when: "program.started" }, ({ request }) => request("runner.judge", {})),
        on({ id: "ok", when: found }, ({ stop }) => stop("success")),
        on({ id: "miss", when: absent }, ({ stop }) => stop("failure")),
        on({ id: "err", when: failed }, ({ stop }) => stop("failure")),
      ],
    }),
  );
  const [multiTool] = multiPlan.caps ?? [];
  expect(multiTool?.kind === "pipe-tool" && multiTool.endpoint.outcomes?.judge).toEqual({
    success: found,
    failure: absent,
    outcomeField: "event",
  });
  expect(multiTool?.kind === "pipe-tool" && multiTool.endpoint.timeouts).toEqual({ judge: judgeTimeoutMs });
  expect(verifyReactions(JSON.parse(JSON.stringify(multiPlan)), multiPlan.objective)).toEqual(multiPlan);
});

test("stdio outcomeField permits mapped single-outcome actions and rejects non-stdio transports", () => {
  const single = cap.program("singleRunner", {
    cmd: ["probe"],
    io: "stdio",
    actions: {
      probe: {
        input: {},
        outcomeField: "outcome",
        outcomes: { [found]: { stdout: "string" } },
      },
    },
  });
  const singlePlan = compile(
    "program",
    program({
      name: "single-stdio",
      caps: [single],
      rules: [
        on({ id: "open", when: "program.started" }, ({ request }) => request("singleRunner.probe", {})),
        on({ id: "ok", when: found }, ({ stop }) => stop("success")),
      ],
    }),
  );
  const [singleTool] = singlePlan.caps ?? [];
  expect(singleTool?.kind === "pipe-tool" && singleTool.endpoint.outcomes?.probe).toEqual({
    success: found,
    outcomeField: "outcome",
  });
  expect(verifyReactions(JSON.parse(JSON.stringify(singlePlan)), singlePlan.objective)).toEqual(singlePlan);

  expect(() =>
    cap.program("badIo", {
      cmd: ["peer"],
      io: "jsonl",
      actions: { read: { input: {}, outcomeField: "outcome", outcomes: { [found]: {}, [failed]: {} } } },
    }),
  ).toThrow("native stdio");
});
