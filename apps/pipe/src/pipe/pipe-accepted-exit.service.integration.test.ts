import { expect, test } from "bun:test";
import {
  BRIEF,
  CLEAR_UUID,
  GEMINI,
  inputOf,
  launchArgsOn,
  onSession,
  PERMISSION_ANSWER,
  typed,
} from "./_pipe-clear-scene.ts";
import { PROGRAM_EXIT, until } from "./_pipe-scene.ts";
import { LATER, MESSAGE, queueMessage, resultFor } from "./_pipe-switch-queued-scene.ts";

const A = "brief-1";

for (const hasClear of [true, false]) {
  for (const buffered of [[], [A], [MESSAGE], [A, MESSAGE]]) {
    test(`outgoing child exit pays each admitted or held message once (clear=${hasClear}, buffered=[${buffered.join(", ")}])`, async () => {
      await onSession(
        launchArgsOn(GEMINI),
        async (scene) => {
          const { host, first, seen } = scene;
          await queueMessage(scene);
          const after = typed("later personal message", "", LATER);
          const lines = [after, PERMISSION_ANSWER];
          if (hasClear) {
            lines.unshift(typed("/clear"));
          }
          host.send(`${lines.join("\n")}\n`);
          await until(
            () => inputOf(first).includes(PERMISSION_ANSWER),
            "the control after all caller input reached the old program",
          );
          expect(inputOf(first).includes("seatd_drain_before_replace")).toBe(hasClear);
          expect(inputOf(first).includes(after)).toBe(!hasClear);
          for (const uuid of buffered) {
            first?.say(resultFor(uuid));
          }
          first?.closeInput();
          first?.end({ code: PROGRAM_EXIT, signal: undefined });
          expect(await scene.running).toBe(PROGRAM_EXIT);
          host.send("");
          host.close();
          await until(() => !host.isReadingCaller(), "the caller reader finished after exit");
          const results = seen().filter((line) => line.includes('"type":"result"'));
          const ids = [...buffered, ...[A, MESSAGE].filter((id) => !buffered.includes(id))];
          if (hasClear) {
            ids.push(CLEAR_UUID);
          }
          ids.push(LATER);
          expect(results.map((line): unknown => JSON.parse(line).user_message_uuid)).toEqual(ids);
          expect(results.slice(0, buffered.length)).toEqual(buffered.map(resultFor));
          const failed = results.slice(buffered.length);
          expect(failed.every((line) => line.includes('"is_error":true'))).toBe(true);
          const expected = ids
            .slice(buffered.length)
            .map((id) => expect.stringContaining(reasonFor(id, hasClear)));
          expect(failed).toEqual(expected);
          expect(seen().join("\n")).not.toContain("conversation_reset");
          expect(scene.diagnostics.join("\n")).not.toContain("EPIPE");
          expect(host.started).toHaveLength(1);
        },
        { firstLines: [BRIEF] },
      );
    });
  }
}

function reasonFor(
  id: string,
  hasClear: boolean,
): "not cleared" | "not sent" | "exited before it returned a result" {
  if (id === CLEAR_UUID) {
    return "not cleared";
  }
  if (id === LATER && hasClear) {
    return "not sent";
  }
  return "exited before it returned a result";
}
