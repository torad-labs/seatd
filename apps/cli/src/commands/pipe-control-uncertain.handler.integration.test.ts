import { expect, test } from "bun:test";
import { EXIT, runCli } from "./_pipe-control-cli.ts";

/*
 * What may still take effect reaches a program as a field, never only as wording: an `uncertain` status, printed with
 * error `UNCERTAIN` at a refusal's exit code, and `mayStillLand` on a switch that a late Desktop call may follow.
 */

test("a set-model the daemon answered uncertain prints status uncertain, not refused", async () => {
  const reason = "set_model was written but the program did not answer in time; it may still take effect";
  const setModel = await runCli(["set-model", "eli", "claude-opus-4-6", "--json"], {
    reply: { ok: true, result: { seat: "eli", kind: "setModel", status: "uncertain", reason } },
  });
  expect(setModel.code).toBe(EXIT.refused);
  expect(JSON.parse(setModel.out[0] ?? "")).toEqual({
    ok: false,
    command: "setModel",
    status: "uncertain",
    seat: "eli",
    error: "UNCERTAIN",
    reason,
    result: { seat: "eli", kind: "setModel", status: "uncertain", reason },
  });
});

test("an answer the daemon answered uncertain prints status uncertain, not refused", async () => {
  const reason = "the answer was still being written to the program when 7000 ms ran out; it may still land";
  const answer = await runCli(["answer", "eli", "--deny", "--json"], {
    reply: { ok: true, result: { seat: "eli", kind: "answerQuestion", status: "uncertain", reason } },
  });
  expect(answer.code).toBe(EXIT.refused);
  expect(JSON.parse(answer.out[0] ?? "")).toEqual({
    ok: false,
    command: "answer",
    status: "uncertain",
    seat: "eli",
    error: "UNCERTAIN",
    reason,
    result: { seat: "eli", kind: "answerQuestion", status: "uncertain", reason },
  });
});

test("a switch a late Desktop call may still follow says so in mayStillLand, and one without it does not", async () => {
  const switched = {
    seat: "eli",
    kind: "setModel",
    model: "claude-opus-4-6",
    via: "pipe",
    persistedInDesktop: false,
  };
  const mayLand = await runCli(["set-model", "eli", "claude-opus-4-6", "--json"], {
    reply: { ok: true, result: { ...switched, note: "Desktop was also asked…", mayStillLand: true } },
  });
  expect(mayLand.code).toBe(EXIT.ok);
  expect(JSON.parse(mayLand.out[0] ?? "")).toMatchObject({ ok: true, via: "pipe", mayStillLand: true });

  const settled = await runCli(["set-model", "eli", "claude-opus-4-6", "--json"], {
    reply: { ok: true, result: switched },
  });
  expect(JSON.parse(settled.out[0] ?? "")).not.toHaveProperty("mayStillLand");
});
