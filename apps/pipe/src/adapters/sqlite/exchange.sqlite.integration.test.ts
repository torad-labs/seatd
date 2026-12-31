import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { endOwned, ownFolder, owning } from "../../acp/_acp-owned-processes.ts";
import { parseJsonRecordLine, wireObject } from "../../acp/acp-json.policy.ts";
import { directClient } from "../../stream/_direct-client.adapter.ts";
import type { Command, Observation, Observe } from "../../stream/operation.types.ts";
import { bindOperations } from "../../stream/operation-binding.service.ts";

afterAll(endOwned);

test("a real pipe records a rejected command in both directions without exposing caller material", async () => {
  const secret = crypto.randomUUID();
  const control = wireObject([
    ["type", "control_request"],
    ["request_id", secret],
    ["request", { subtype: secret, token: secret }],
  ]);
  const { lines, path } = await directClient([
    control,
    { type: "user", uuid: secret, message: { role: "user", content: secret } },
  ]);
  expect(lines).toHaveLength(2);
  expect(lines[0]?.response).toMatchObject({
    request_id: secret, subtype: "error",
    error: "seatd [unsupported] No verified translation is available for this operation.",
  });
  expect(lines.some(line=>line.state==="refused")).toBe(false);
  expect(lines[1]).toMatchObject({
    subtype:"error_during_execution",user_message_uuid:secret,is_error:true,
    result:"seatd [unavailable] Missing target, callback or owner evidence.",
  });
  const db = new Database(path, { readonly: true });
  try {
    const rows = db
      .query<{ phase: string; correlation: string; direction: string }, []>(
        "SELECT * FROM exchange ORDER BY seq",
      )
      .all();
    expect(rows.map((row) => row.phase)).toEqual([
      "attempt",
      "unsupported",
      "observation",
      "attempt",
      "unavailable",
      "observation",
    ]);
    expect(rows.map((row) => row.direction)).toContain("to-translator");
    expect(new Set(rows.map((row) => row.correlation)).size).toBe(1);
    expect(JSON.stringify(rows)).not.toContain(secret);
    const sources=db.query("SELECT json_extract(data,'$.source') as layer,json_extract(data,'$.cause') as cause FROM exchange WHERE operation='unavailable' ORDER BY seq").all();
    expect(sources).toEqual([{layer:"seatd",cause:"translation_gap"},{layer:"seatd",cause:"missing_evidence"}]);
  } finally {
    db.close();
  }
});

interface JournalEntry {
  operation: string;
  phase: string;
  correlation: string;
  details: string;
}

interface Exchange {
  request: Command;
  observations: Observation[];
}

const hidden = crypto.randomUUID();
const unknownModel = `gemini-helium-${hidden}`;
const desktopModel = "claude-antigravity--gem-4-neon[1m]";
const nativeModel = "gemini-4-neon";
const aliasPattern = /^[a-f0-9]{64}$/u;

function picker(model: string, effort: string): Exchange {
  const id = crypto.randomUUID();
  return {
    request: { kind: "selectModel", id, model },
    observations: [
      {
        kind: "ack",
        id,
        facts: wireObject([
          ["source", "native_picker"],
          ["selected_model", model],
          ["effort", effort],
          ["token", hidden],
        ]),
      },
    ],
  };
}

function journalEntries(path: string): JournalEntry[] {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query<JournalEntry, []>("SELECT operation,phase,correlation,data as details FROM exchange ORDER BY seq")
      .all();
  } finally {
    db.close();
  }
}

async function diagnosticRows(exchanges: Exchange[]): Promise<JournalEntry[]> {
  const dir = `/tmp/sd-diag-${crypto.randomUUID()}`;
  const cleanup = ownFolder(dir);
  const root = Bun.spawnSync(["/bin/pwd", "-P"], { cwd: dir, env: {} }).stdout.toString().trim();
  const sink = owning(Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: {} }));
  const bytes = new Response(sink.stdout).text();
  let receive: Observe | undefined;
  const pair = bindOperations(
    {
      translator: {
        read: (): never => {
          throw new Error("Typed commands only");
        },
        tell: (event: Observation): void => {
          sink.stdin.write(`${event.id}\n`);
        },
      },
      adapter: {
        bind(listener: Observe): void {
          receive = listener;
        },
        dispatch: (): "requested" => "requested",
        ended: Promise.resolve(),
        close: (): undefined => undefined,
      },
    },
    root,
  );
  try {
    for (const { request, observations } of exchanges) {
      if (pair.send(request) !== "requested") {
        throw new Error("Unexpected transport disposition");
      }
      for (const event of observations) {
        receive?.(event);
      }
    }
    await pair.close();
    await sink.stdin.end();
    const ids = exchanges.flatMap((exchange) => exchange.observations.map((event) => `${event.id}\n`));
    if ((await bytes) !== ids.join("") || (await sink.exited) !== 0) {
      throw new Error("Observation delivery changed");
    }
    return journalEntries(pair.path);
  } finally {
    cleanup();
  }
}

function entry(rows: JournalEntry[], operation: string): JournalEntry {
  const row = rows.find((candidate) => candidate.operation === operation);
  if (!row) {
    throw new Error(`Missing ${operation}`);
  }
  return row;
}

test("journal distinguishes Desktop selection from the native model and effort actually acknowledged", async () => {
  const exchange = picker(nativeModel, "low");
  const { id } = exchange.request;
  const rows = await diagnosticRows([
    { ...exchange, request: { kind: "selectModel", id, model: desktopModel } },
  ]);
  const attempt = entry(rows, "selectModel");
  const ack = entry(rows, "ack");
  expect(attempt.phase).toBe("attempt");
  expect(parseJsonRecordLine(attempt.details)).toMatchObject({ requestedModel: desktopModel });
  expect(ack.correlation).toBe(attempt.correlation);
  expect(ack.phase).toBe("outcome");
  expect(parseJsonRecordLine(ack.details)).toMatchObject({
    source: "native_picker",
    selectedModel: nativeModel,
    effort: "low",
  });
  expect(JSON.stringify(rows)).not.toContain(hidden);
  expect(JSON.stringify(rows)).not.toContain(id);
});

test("journal reports requested startup effort separately from the owner's observed model", async () => {
  const id = crypto.randomUUID();
  const rows = await diagnosticRows([
    {
      request: { kind: "open", id, model: "gemini-helium", effort: "medium" },
      observations: [{ kind: "ready", id, model: "gemini-helium-low", cwd: hidden }],
    },
  ]);
  expect(parseJsonRecordLine(entry(rows, "open").details)).toMatchObject({
    requestedModel: "gemini-helium",
    requestedEffort: "medium",
  });
  expect(parseJsonRecordLine(entry(rows, "ready").details)).toMatchObject({
    selectedModel: "gemini-helium-low",
    source: "execution_endpoint",
  });
  expect(JSON.stringify(rows)).not.toContain(hidden);
});

test("unknown model and effort values remain opaque with stable per-journal aliases", async () => {
  const exchange = picker(unknownModel, hidden);
  const rows = await diagnosticRows([exchange]);
  const other = await diagnosticRows([exchange]);
  const requested = parseJsonRecordLine(entry(rows, "selectModel").details);
  const selected = parseJsonRecordLine(entry(rows, "ack").details);
  expect(JSON.stringify([rows, other])).not.toContain(hidden);
  expect(requested?.requestedModelAlias).toMatch(aliasPattern);
  expect(selected?.selectedModelAlias).toBe(requested?.requestedModelAlias);
  expect(selected?.effortAlias).toMatch(aliasPattern);
  expect(selected?.effortAlias).not.toBe(requested?.requestedModelAlias);
  expect(parseJsonRecordLine(entry(other, "selectModel").details)?.requestedModelAlias).not.toBe(
    requested?.requestedModelAlias,
  );
});

test("picker timeout remains uncertain and an unrelated acknowledgement is never a selection", async () => {
  const id = crypto.randomUUID();
  const other = crypto.randomUUID();
  const rows = await diagnosticRows([
    {
      request: { kind: "selectModel", id, model: "gemini-4-carbon" },
      observations: [{ kind: "unavailable", id, reason: "uncertain" }],
    },
    {
      request: { kind: "status", id: other },
      observations: [
        {
          kind: "ack",
          id: other,
          facts: wireObject([
            ["selected_model", hidden],
            ["source", hidden],
          ]),
        },
      ],
    },
  ]);
  const timeout = entry(rows, "unavailable");
  expect(timeout.correlation).toBe(entry(rows, "selectModel").correlation);
  expect(parseJsonRecordLine(timeout.details)).toEqual({
    source: "seatd",
    reason: "uncertain",
    cause: "unknown_outcome",
  });
  expect(entry(rows, "ack").phase).toBe("observation");
  expect(JSON.stringify(rows)).not.toContain("selectedModel");
  expect(JSON.stringify(rows)).not.toContain(hidden);
});

const failures = [
  ["review_blocked", "desktop_block", "originating_endpoint"],
  ["review_cancelled", "desktop_cancel", "originating_endpoint"],
  ["review_error", "desktop_error", "originating_endpoint"],
  ["review_missing", "review_context", "seatd"],
  ["review_disconnected", "review_disconnect", "seatd"],
] as const;

for (const [reason, cause, source] of failures) {
  test(`journal attributes ${reason} to the original submission without interpreting callback bodies`, async () => {
    const id = crypto.randomUUID();
    const callback = crypto.randomUUID();
    const rows = await diagnosticRows([
      {
        request: { kind: "submit", id, parts: [hidden] },
        observations: [{ kind: "promptReview", id: callback, callback: hidden, cwd: hidden, prompt: hidden }],
      },
      {
        request: { kind: "hostReply", id: callback, result: { decision: "block", message: hidden } },
        observations: [{ kind: "unavailable", id, isInput: true, reason }],
      },
    ]);
    const outcome = entry(rows, "unavailable");
    expect(parseJsonRecordLine(outcome.details)).toEqual({ reason, source, cause });
    expect(outcome.correlation).toBe(entry(rows, "submit").correlation);
    expect(outcome.correlation).not.toBe(entry(rows, "hostReply").correlation);
    expect(entry(rows, "hostReply").phase).toBe("attempt");
    expect(entry(rows, "promptReview").correlation).toBe(entry(rows, "hostReply").correlation);
    expect(JSON.stringify(rows)).not.toContain(hidden);
    expect(JSON.stringify(rows)).not.toContain(callback);
    expect(JSON.stringify(rows)).not.toContain(id);
  });
}

test("a picker acknowledgement with no selected model cannot confirm a selection", async () => {
  const id = crypto.randomUUID();
  const facts = wireObject([["source", "native_picker"], ["selected_model", { token: hidden }]]);
  const rows = await diagnosticRows([{
    request: {kind: "selectModel", id, model: nativeModel},
    observations: [{kind: "ack", id, facts}],
  }]);
  expect(entry(rows, "ack").phase).toBe("observation");
  expect(parseJsonRecordLine(entry(rows, "ack").details)?.ownerSelection).toBeUndefined();
  expect(JSON.stringify(rows)).not.toContain(hidden);
});
