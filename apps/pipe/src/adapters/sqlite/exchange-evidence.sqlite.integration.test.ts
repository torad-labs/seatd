import { afterAll, expect, test } from "bun:test";
import { endOwned, ownFolder, owning } from "../../acp/_acp-owned-processes.ts";
import { parseJsonRecordLine, wireObject } from "../../acp/acp-json.policy.ts";
import type { Command, Observation, Observe } from "../../stream/operation.types.ts";
import { bindOperations } from "../../stream/operation-binding.service.ts";
import { exchangeRecords } from "./exchange.sqlite.ts";

afterAll(endOwned);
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

/** A model request, and the answer the adapter gives when it has typed the program's own model command. */
function typed(model: string): Exchange {
  const id = crypto.randomUUID();
  return {
    request: { kind: "selectModel", id, model },
    observations: [
      {
        kind: "ack",
        id,
        facts: wireObject([
          ["source", "native_command"],
          ["requested_model", model],
          ["token", hidden],
        ]),
      },
    ],
  };
}

function journalEntries(path: string): JournalEntry[] {
  const db = exchangeRecords(path);
  try {
    return db
      .query<JournalEntry, []>(
        "SELECT operation,phase,correlation,data as details FROM exchange ORDER BY seq",
      )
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

test("journal records a model request and the line typed for it, and never calls that the owner's selection", async () => {
  const exchange = typed(`${nativeModel}-low`);
  const { id } = exchange.request;
  const rows = await diagnosticRows([
    { ...exchange, request: { kind: "selectModel", id, model: desktopModel } },
  ]);
  const attempt = entry(rows, "selectModel");
  const ack = entry(rows, "ack");
  expect(attempt.phase).toBe("attempt");
  expect(parseJsonRecordLine(attempt.details)).toMatchObject({ requestedModel: desktopModel });
  expect(ack.correlation).toBe(attempt.correlation);
  // Typed is an observation of this side's own write. Only the program shows the model it is on.
  expect(ack.phase).toBe("observation");
  const answer = parseJsonRecordLine(ack.details);
  expect(answer).toMatchObject({ source: "native_command", requestedModel: `${nativeModel}-low` });
  expect(answer?.selectedModel).toBeUndefined();
  expect(rows.some((row) => row.phase === "outcome")).toBe(false);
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
  const exchange = typed(unknownModel);
  const opening: Exchange = {
    request: { kind: "open", id: crypto.randomUUID(), model: unknownModel, effort: hidden },
    observations: [],
  };
  const rows = await diagnosticRows([opening, exchange]);
  const other = await diagnosticRows([exchange]);
  const requested = parseJsonRecordLine(entry(rows, "selectModel").details);
  const answered = parseJsonRecordLine(entry(rows, "ack").details);
  const opened = parseJsonRecordLine(entry(rows, "open").details);
  expect(JSON.stringify([rows, other])).not.toContain(hidden);
  expect(requested?.requestedModelAlias).toMatch(aliasPattern);
  expect(answered?.requestedModelAlias).toBe(requested?.requestedModelAlias);
  expect(opened?.requestedEffortAlias).toMatch(aliasPattern);
  expect(opened?.requestedEffortAlias).not.toBe(requested?.requestedModelAlias);
  expect(parseJsonRecordLine(entry(other, "selectModel").details)?.requestedModelAlias).not.toBe(
    requested?.requestedModelAlias,
  );
});

test("an acknowledgement that does not come from the typed model command records no model", async () => {
  const other = crypto.randomUUID();
  const rows = await diagnosticRows([
    {
      request: { kind: "status", id: other },
      observations: [
        {
          kind: "ack",
          id: other,
          facts: wireObject([
            ["requested_model", hidden],
            ["source", hidden],
          ]),
        },
      ],
    },
  ]);
  expect(entry(rows, "ack").phase).toBe("observation");
  expect(JSON.stringify(rows)).not.toContain("requestedModel");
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

test("a model answer that names no model records none", async () => {
  const id = crypto.randomUUID();
  const facts = wireObject([
    ["source", "native_command"],
    ["requested_model", { token: hidden }],
  ]);
  const rows = await diagnosticRows([
    {
      request: { kind: "selectModel", id, model: nativeModel },
      observations: [{ kind: "ack", id, facts }],
    },
  ]);
  expect(entry(rows, "ack").phase).toBe("observation");
  expect(parseJsonRecordLine(entry(rows, "ack").details)?.source).toBeUndefined();
  expect(JSON.stringify(rows)).not.toContain(hidden);
});

test("journal records the owner's send-now key as typed, with no outcome of its own", async () => {
  const id = crypto.randomUUID();
  const target = crypto.randomUUID();
  const rows = await diagnosticRows([
    {
      request: { kind: "queueUpdate", id, target, priority: "now" },
      observations: [
        { kind: "ack", id, facts: { source: "native_key", sends: "all_queued", token: hidden } },
      ],
    },
  ]);
  expect(parseJsonRecordLine(entry(rows, "queueUpdate").details)).toMatchObject({ priority: "now" });
  expect(parseJsonRecordLine(entry(rows, "ack").details)).toMatchObject({ source: "native_key" });
  expect(entry(rows, "ack").phase).toBe("observation");
  expect(rows.some((row) => row.phase === "outcome")).toBe(false);
  expect(JSON.stringify(rows)).not.toContain(hidden);
  expect(JSON.stringify(rows)).not.toContain(target);
  expect(JSON.stringify(rows)).not.toContain(id);
});
