import { numberField, parseJsonRecordLine, stringField, wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { TranscriptSource } from "../../adapters/agy-state/agy-state.types.ts";
import type { Command, Observation } from "../../stream/operation.types.ts";

type Query = Extract<Command, { kind: "settings" | "usage" | "context" | "status" }>;

interface Tokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
}

/** A fresh read from the owner. No totals, transcript or settings are held across requests. */
function reportOf(text: string): { readonly usage: JsonRecord; readonly latest: JsonRecord | undefined } {
  const byModel = new Map<string, Tokens>();
  let latest: JsonRecord | undefined;
  for (const line of text.split("\n")) {
    const step = parseJsonRecordLine(line);
    const model = stringField(step, "model");
    if (step?.type === "PLANNER_RESPONSE" && step.status === "DONE" && model !== undefined) {
      latest = step;
      const totals = byModel.get(model) ?? { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 };
      totals.inputTokens += numberField(step, "input_tokens") ?? 0;
      totals.outputTokens += numberField(step, "output_tokens") ?? 0;
      totals.cacheReadInputTokens += numberField(step, "cache_read_tokens") ?? 0;
      byModel.set(model, totals);
    }
  }
  const usage = Object.fromEntries([...byModel].map(([name, counts]) => [name, { ...counts }]));
  return { usage, latest };
}

async function directReport(
  command: Query,
  scope: {
    readonly conversation: string;
    readonly model: string | undefined;
    readonly source: TranscriptSource;
  },
): Promise<Observation> {
  const read = await scope.source.readTranscript(scope.conversation, { from: 0 });
  return observedReport(command, scope.model, new TextDecoder().decode(read?.bytes));
}

function observedReport(command: Query, initialModel: string | undefined, body: string): Observation {
  const { id, kind } = command;
  const { usage, latest } = reportOf(body);
  const model = stringField(latest, "model") ?? initialModel;
  if (kind === "settings" && model !== undefined) {
    return { kind, id, facts: { effective: { model }, sources: ["native"], errors: [] } };
  }
  if (!latest) {
    return { kind: "unavailable", id, reason: "unavailable" };
  }
  if (kind === "usage") {
    const session = wireObject([["model_usage", usage]]);
    return {
      kind,
      id,
      facts: wireObject([
        ["session", session],
        ["rate_limits_available", false],
        ["rate_limits", null],
      ]),
    };
  }
  if (kind === "context") {
    const tokens = numberField(latest, "input_tokens");
    if (tokens !== undefined) {
      return { kind, id, facts: { totalTokens: tokens, source: "latest_model_input" } };
    }
  }
  return { kind: "unavailable", id, reason: "unavailable" };
}

export { directReport, observedReport };
