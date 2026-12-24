import { expect, test } from "bun:test";
import { EXIT, runCli } from "./_pipe-control-cli.ts";

/*
 * What may still take effect reaches a program as a field, never only as wording: an `uncertain` status, printed with
 * error `UNCERTAIN` at a refusal's exit code, and `mayStillLand` on a switch that a late Desktop call may follow.
 */

test("an uncertain pipe write returns exit 4 and UNCERTAIN with the daemon's full result", async () => {
  for (const [args, command, kind, reason] of [
    [
      ["set-model", "eli", "claude-opus-4-6"],
      "setModel",
      "setModel",
      "set_model was written but the program did not answer in time; it may still take effect",
    ],
    [
      ["answer", "eli", "--deny"],
      "answer",
      "answerQuestion",
      "the answer was still being written to the program when 7000 ms ran out; it may still land",
    ],
  ] as const) {
    const result = { seat: "eli", kind, status: "uncertain", reason };
    const ran = await runCli([...args, "--json"], { reply: { ok: true, result } });
    expect(ran.code, command).toBe(EXIT.refused);
    expect(JSON.parse(ran.out[0] ?? ""), command).toEqual({
      ok: false,
      command,
      status: "uncertain",
      seat: "eli",
      error: "UNCERTAIN",
      reason,
      result,
    });
  }
});
