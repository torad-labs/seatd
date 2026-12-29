import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import type { Receipt, Request } from "../src/run/reactions.policy.ts";
import {
  type AgentTurn,
  appFact,
  type FactPlace,
  makeFact,
  readPriorText,
  runAgentAdapter,
  runAgentProcess,
  runToolAdapter,
  toolCatalog,
} from "./_cluster-capabilities.ts";
import { runTrainerProcess } from "./_multi-role-gym-k3-trainer.ts";

const GYM_K3_PEER: string = import.meta.path;
const APP_ID_LEN = 8;
const WARMUP_VERDICTS = ["clean", "wrong", "clean"] as const;

const studentCatalog: AdapterCatalog = {
  adapter: "agent-turn:gym-student",
  revision: "1",
  interfaces: ["seatd/agent-turn@1"],
  evidenceKinds: ["protocol"],
  actions: { prompt: { type: "object", required: ["brief"], properties: { brief: { type: "string" } } } },
  facts: {
    "turn.started": {
      type: "object",
      required: ["id", "turnId", "generation"],
      properties: { id: { type: "string" } },
    },
    "turn.output": {
      type: "object",
      required: ["id", "turnId", "text"],
      properties: { id: { type: "string" } },
    },
    "turn.completed": {
      type: "object",
      required: ["id", "turnId", "outcome", "generation"],
      properties: { id: { type: "string" } },
    },
    application: appFact,
  },
};

async function appendLedger(path: string, entry: Record<string, unknown>): Promise<void> {
  const prior = await readPriorText(path);
  await Bun.write(path, `${prior}${JSON.stringify(entry)}\n`);
}

async function runPracticeProcess(ledgerPath: string): Promise<void> {
  let warmupIndex = 0;
  let practiceRound = 0;
  for await (const line of console) {
    const { id, request }: { readonly id: string; readonly request: Request } = JSON.parse(line);
    const application = `prac-${crypto.randomUUID().slice(0, APP_ID_LEN)}`;
    let receipt: Receipt;
    if (request.action.endsWith("warmup")) {
      const verdict = WARMUP_VERDICTS[warmupIndex] ?? "clean";
      const slotIndex = warmupIndex;
      warmupIndex += 1;
      receipt = { request, application, outcome: "episode.finished", fields: { verdict, slot: slotIndex } };
    } else if (request.action.endsWith("reset")) {
      receipt = { request, application, outcome: "practice.reset", fields: { cleaned: true } };
    } else {
      practiceRound += 1;
      receipt = {
        request,
        application,
        outcome: "practice.completed",
        fields: { ref: `practice:w${practiceRound + 1}`, wave: `w${practiceRound + 1}` },
      };
    }
    await appendLedger(ledgerPath, {
      action: request.action,
      operation: request.operation,
      outcome: receipt.outcome,
    });
    await Bun.stdout.write(`${JSON.stringify({ id, receipt })}\n`);
  }
}

interface SealedWave {
  readonly checkpoint: string;
  readonly clean: number;
  readonly damaged: number;
  readonly transfer: readonly { readonly student: number; readonly reference: number }[];
}

async function runExaminerProcess(ledgerPath: string, answerKeyPath: string): Promise<void> {
  const keyData: { readonly waves: Record<string, SealedWave> } = JSON.parse(
    await Bun.file(answerKeyPath).text(),
  );
  let examIndex = 0;
  const order = ["w2", "w3", "w4"];
  for await (const line of console) {
    const { id, request }: { readonly id: string; readonly request: Request } = JSON.parse(line);
    const waveId = order[examIndex] ?? "w4";
    examIndex += 1;
    const wave = keyData.waves[waveId];
    if (wave === undefined) {
      throw new Error(`Missing sealed wave ${waveId}`);
    }
    const receipt: Receipt = {
      request,
      application: `exam-${wave.checkpoint}-${crypto.randomUUID().slice(0, APP_ID_LEN)}`,
      outcome: "exam.reported",
      fields: {
        checkpoint: wave.checkpoint,
        clean: wave.clean,
        damaged: wave.damaged,
        transfer: wave.transfer.map((arm) => ({ student: arm.student, reference: arm.reference })),
      },
    };
    await appendLedger(ledgerPath, {
      action: request.action,
      checkpoint: wave.checkpoint,
      clean: wave.clean,
    });
    await Bun.stdout.write(`${JSON.stringify({ id, receipt })}\n`);
  }
}

function studentTurnFacts(
  { id, turnId, brief }: AgentTurn,
  { sequence, generation, index }: FactPlace,
): unknown[] {
  const text = `proposal:${brief}`;
  return [
    makeFact(`st-${sequence}-${index}`, "turn.started", { generation, payload: { id, turnId, generation } }),
    makeFact(`out-${sequence}-${index}`, "turn.output", { generation, payload: { id, turnId, text } }),
    makeFact(`dn-${sequence}-${index}`, "turn.completed", {
      generation,
      payload: { id, turnId, outcome: "completed", generation },
    }),
    makeFact(`ap-${sequence}-${index}`, "application", {
      generation,
      payload: {
        id,
        receipt: {
          application: `student-${turnId}`,
          generation,
          outcome: "completed",
          turnId,
          model: "student-policy-1",
          checkpoint: "w1",
          summary: text,
        },
      },
    }),
  ];
}

if (Bun.main === GYM_K3_PEER) {
  const [, , mode, arg1, arg2] = process.argv;
  if (mode === "practice-adapter") {
    await runToolAdapter(toolCatalog("gym-practice", ["warmup", "run", "reset"]), "prac");
  } else if (mode === "practice-proc" && arg1 !== undefined) {
    await runPracticeProcess(arg1);
  } else if (mode === "examiner-adapter") {
    await runToolAdapter(toolCatalog("gym-examiner", ["score"]), "exam");
  } else if (mode === "examiner-proc" && arg1 !== undefined && arg2 !== undefined) {
    await runExaminerProcess(arg1, arg2);
  } else if (mode === "trainer-adapter") {
    await runToolAdapter(toolCatalog("gym-trainer", ["seed", "learn"]), "trn");
  } else if (mode === "trainer-proc" && arg1 !== undefined) {
    await runTrainerProcess(arg1, appendLedger);
  } else if (mode === "student-adapter") {
    await runAgentAdapter(studentCatalog, studentTurnFacts);
  } else if (mode === "student-proc" && arg1 !== undefined) {
    await runAgentProcess(arg1, "student-turn");
  }
}

export { GYM_K3_PEER };
