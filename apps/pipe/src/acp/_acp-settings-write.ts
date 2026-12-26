import { letSessionRun, scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { JsonValue } from "./acp-json.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/** What Desktop reads of the reply to one settings write, and what the session sent on to agy. */
interface WriteAnswer {
  readonly subtype: string | undefined;
  readonly text: string;
  readonly code: string | undefined;
  /** What the person was shown in the session. */
  readonly notices: readonly string[];
  readonly agyCalls: readonly { readonly method: string; readonly params: JsonRecord }[];
}

/** Sends one settings write to a running session and returns what Desktop would read of the reply. */
async function answerTo(settings: JsonValue | undefined): Promise<WriteAnswer> {
  const agy = scriptedAgy();
  const harness = createSessionHarness({ argv: [], agy });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [agy]), stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(controlLine("write-1", { subtype: "apply_flag_settings", settings }));
  await waitUntil(() => findControlReply(harness.emitted, "write-1") !== undefined, "the write's answer");
  await letSessionRun();
  stdin.end();
  await running;
  const response = recordField(findControlReply(harness.emitted, "write-1"), "response");
  return {
    subtype: stringField(response, "subtype"),
    text: stringField(response, "error") ?? stringField(recordField(response, "response"), "message") ?? "",
    notices: harness.emitted.flatMap((line) => {
      if (line.subtype !== "informational") {
        return [];
      }
      return [stringField(line, "content") ?? ""];
    }),
    code: stringField(response, "error_code"),
    agyCalls: agy.calls,
  };
}

export type { WriteAnswer };
export { answerTo };
