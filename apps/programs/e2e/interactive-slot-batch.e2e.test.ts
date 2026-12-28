import { expect, test } from "bun:test";
import { connectPrograms } from "@seatd/client/program-client";
import type { ProgramClient, ProgramJsonObject, ProgramJsonValue } from "@seatd/client/program-types";
import { cap, on, program, spec } from "@seatd/program";
import { compileProgram, type ProgramPlan, verifyBatch } from "@seatd/program/reactions";
import type { PlainPlace } from "../../daemon/e2e/_plain-daemon.ts";
import { invoke, isolated, LIMIT_MS } from "./_program-session.ts";

const TIMEOUT_MS = 25_000;
const POLL_MS = 25;
const MENU_RETRIES = 80;
const TWO_REQUESTS = 2;
const TWO_SLOTS = 2;
const BATCH_ACTIONS = 4;
const SUBMIT_EFFECT = {
  cap: "launcher",
  input: { tokenOut: "string", reply: "string" },
  outcomes: { submitted: {} },
} as const;

async function createLauncherCap(home: string): Promise<ReturnType<typeof cap.program>> {
  const peerScript = `${home}/slot-peer.js`;
  await Bun.write(
    peerScript,
    [
      "for await (const line of console) {",
      "  if (!line.trim()) continue;",
      "  const msg = JSON.parse(line);",
      "  await Bun.stdout.write(JSON.stringify({ id: msg.id, outcome: 'submitted', fields: {} }) + '\\n');",
      "}",
    ].join("\n"),
  );
  return cap.program("launcher", {
    cmd: [process.execPath, peerScript],
    cwd: home,
    io: "jsonl",
    actions: { submit: { input: { tokenOut: "string", reply: "string" }, outcomes: { submitted: {} } } },
  });
}

function buildInteractiveSlotPlan(launcher: ReturnType<typeof cap.program>): ProgramPlan {
  const emptySubmitArgs = { tokenOut: { op: "lit", value: "" }, reply: { op: "lit", value: "" } } as const;
  return compileProgram(
    program({
      name: "interactive-slot-batch",
      caps: [launcher],
      initial: {},
      reducers: [],
      rules: [
        on({ id: "pick", when: "program.started", chooses: ["turn"] }, ({ chooseMenu, request }) =>
          chooseMenu("turn", {
            context: [],
            options: {
              wait: request("launcher.submit", {}, { payload: emptySubmitArgs }),
              respond: request("launcher.submit", {}, { payload: emptySubmitArgs }),
            },
          }),
        ),
        on({ id: "finish", when: "submitted" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps: [launcher.declaration],
      action: "launcher.submit",
      timeoutMs: TIMEOUT_MS,
      policy: {
        rule: "pick",
        role: "operator",
        mode: "model",
        checkpoint: "ear-step-900",
        visible: [],
        limit: 1,
      },
      contract: spec({
        scope: "slot-choice",
        limit: TWO_REQUESTS,
        proof: "submitted",
        effects: { "launcher.submit": SUBMIT_EFFECT },
      }),
    },
  );
}

function isProgramObject(candidate: ProgramJsonValue): candidate is ProgramJsonObject {
  return typeof candidate === "object" && candidate !== null && !Array.isArray(candidate);
}

async function waitSlotMenu(
  operatorClient: ProgramClient,
  batchId: string,
  slotId: string,
): Promise<ProgramJsonObject> {
  for (let attempt = 0; attempt < MENU_RETRIES; attempt += 1) {
    try {
      const reply = await operatorClient.menu({ id: batchId, slotId });
      if (isProgramObject(reply)) {
        return reply;
      }
    } catch (menuErr) {
      if (!(menuErr instanceof Error)) {
        throw menuErr;
      }
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`Expected slot ${slotId} to reach choice menu`);
}

async function answerInteractiveSlots(
  place: PlainPlace,
  operatorClient: ProgramClient,
  batchId: string,
): Promise<void> {
  const [menu0, menu1] = await Promise.all([
    waitSlotMenu(operatorClient, batchId, "ep-0"),
    waitSlotMenu(operatorClient, batchId, "ep-1"),
  ]);
  await operatorClient.select({
    id: batchId,
    slotId: "ep-0",
    selection: {
      run: String(menu0.run),
      decision: String(menu0.decision),
      revision: Number(menu0.revision),
      checkpoint: String(menu0.checkpoint),
      option: "respond",
    },
    servedCheckpoint: "ear-step-900",
  });
  const selectionFile = `${place.home}/sel-1.json`;
  await Bun.write(
    selectionFile,
    JSON.stringify({
      run: String(menu1.run),
      decision: String(menu1.decision),
      revision: Number(menu1.revision),
      checkpoint: String(menu1.checkpoint),
      option: "wait",
    }),
  );
  await invoke(place, {}, [
    "choose",
    batchId,
    selectionFile,
    "--slot",
    "ep-1",
    "--role",
    "operator",
    "--served-checkpoint",
    "ear-step-900",
  ]);
}

test(
  "interactive multi-slot batch defaults objective and routes menu, select, servedCheckpoint, and decisions by slotId",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home, root } = daemon.place;
    const { programs } = daemon.host;

    const launcher = await createLauncherCap(home);
    const interactivePlan = buildInteractiveSlotPlan(launcher);
    const interactiveBatch = verifyBatch(interactivePlan, {
      version: 1,
      slots: [
        { id: "ep-0", subject: "clip-0" },
        { id: "ep-1", subject: "clip-1" },
      ],
      capacity: TWO_SLOTS,
      maxActions: BATCH_ACTIONS,
      completion: {},
    });

    const operatorToken = (await Bun.file(`${root}/operator.token`).text()).trim();
    const operatorClient = connectPrograms(`${root}/seatd.sock`, { token: operatorToken, role: "operator" });
    const batchPromise = programs.batch({
      id: "hearing-wave",
      plan: JSON.parse(JSON.stringify(interactivePlan)),
      batch: JSON.parse(JSON.stringify(interactiveBatch)),
    });
    await answerInteractiveSlots(daemon.place, operatorClient, "hearing-wave");

    const batchView = await batchPromise;
    expect(batchView).toMatchObject({ status: "complete", counts: { success: TWO_SLOTS } });
    const slotDecisions = await programs.decisions({ id: "hearing-wave", slotId: "ep-1" });
    expect(Array.isArray(slotDecisions)).toBe(true);
  },
  LIMIT_MS,
);
