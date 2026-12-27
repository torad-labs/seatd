import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";
import type { Receipt, Request } from "../src/run/reactions.policy.ts";
import { runTrainerProcess } from "./_multi-role-gym-k3-trainer.ts";

const GYM_K3_PEER: string = import.meta.path;
const APP_ID_LEN = 8;
const APP_FACT_OFFSET = 3;
const WARMUP_VERDICTS = ["clean", "wrong", "clean"] as const;

const toolCommand: PayloadSchema = {
  type: "object",
  required: ["id", "request"],
  properties: { id: { type: "string" }, request: { type: "object" } },
};
const appFact: PayloadSchema = {
  type: "object",
  required: ["id", "receipt"],
  properties: { id: { type: "string" }, receipt: { type: "object" } },
};

function toolCatalog(adapter: string, actions: readonly string[]): AdapterCatalog {
  return {
    adapter,
    revision: "1",
    interfaces: [`example/${adapter}@1`],
    evidenceKinds: ["protocol"],
    actions: Object.fromEntries(actions.map((name) => [name, toolCommand])),
    facts: { application: appFact },
  };
}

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

interface ToolFrame {
  readonly sequence: number;
  readonly generation: number;
  readonly kind: string;
  readonly action: { readonly payload: { readonly id: string; readonly request: Request } };
  readonly chunk: string;
}

interface AgentFrame {
  readonly sequence: number;
  readonly generation: number;
  readonly kind: string;
  readonly action: { readonly id: string; readonly payload: { readonly brief: string } };
  readonly chunk: string;
}

async function appendLedger(path: string, entry: Record<string, unknown>): Promise<void> {
  let prior = "";
  if (await Bun.file(path).exists()) {
    prior = await Bun.file(path).text();
  }
  await Bun.write(path, `${prior}${JSON.stringify(entry)}\n`);
}

async function runToolAdapter(catalog: AdapterCatalog, prefix: string): Promise<void> {
  await Bun.stdout.write(`${JSON.stringify(catalog)}\n`);
  let tail = "";
  for await (const line of console) {
    const frame: ToolFrame = JSON.parse(line);
    const input: string[] = [];
    if (frame.kind === "action") {
      input.push(`${JSON.stringify(frame.action.payload)}\n`);
    }
    const facts: unknown[] = [];
    if (frame.kind === "output") {
      const lines = (tail + frame.chunk).split("\n");
      tail = lines.pop() ?? "";
      for (const result of lines) {
        facts.push({
          id: `${prefix}-${frame.sequence}-${facts.length}`,
          generation: frame.generation,
          revision: catalog.revision,
          parents: [],
          evidence: "protocol",
          name: "application",
          payload: JSON.parse(result),
        });
      }
    }
    await Bun.stdout.write(
      `${JSON.stringify({ sequence: frame.sequence, input, facts, outcome: "accepted" })}\n`,
    );
  }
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

function buildStudentFacts(
  msg: { readonly id: string; readonly turnId: string; readonly brief: string },
  frame: Pick<AgentFrame, "sequence" | "generation">,
  offset: number,
): unknown[] {
  const b = {
    generation: frame.generation,
    revision: studentCatalog.revision,
    parents: [],
    evidence: "protocol",
  };
  return [
    {
      ...b,
      id: `st-${frame.sequence}-${offset}`,
      name: "turn.started",
      payload: { id: msg.id, turnId: msg.turnId, generation: frame.generation },
    },
    {
      ...b,
      id: `out-${frame.sequence}-${offset + 1}`,
      name: "turn.output",
      payload: { id: msg.id, turnId: msg.turnId, text: `proposal:${msg.brief}` },
    },
    {
      ...b,
      id: `dn-${frame.sequence}-${offset + 2}`,
      name: "turn.completed",
      payload: { id: msg.id, turnId: msg.turnId, outcome: "completed", generation: frame.generation },
    },
    {
      ...b,
      id: `ap-${frame.sequence}-${offset + APP_FACT_OFFSET}`,
      name: "application",
      payload: {
        id: msg.id,
        receipt: {
          application: `student-${msg.turnId}`,
          generation: frame.generation,
          outcome: "completed",
          turnId: msg.turnId,
          model: "student-policy-1",
          checkpoint: "w1",
          summary: `proposal:${msg.brief}`,
        },
      },
    },
  ];
}

async function runStudentAdapter(): Promise<void> {
  await Bun.stdout.write(`${JSON.stringify(studentCatalog)}\n`);
  let tail = "";
  for await (const line of console) {
    const frame: AgentFrame = JSON.parse(line);
    const input: string[] = [];
    if (frame.kind === "action") {
      input.push(`${JSON.stringify({ id: frame.action.id, brief: frame.action.payload.brief })}\n`);
    }
    const facts: unknown[] = [];
    if (frame.kind === "output") {
      const lines = (tail + frame.chunk).split("\n");
      tail = lines.pop() ?? "";
      for (const raw of lines) {
        facts.push(...buildStudentFacts(JSON.parse(raw), frame, facts.length));
      }
    }
    await Bun.stdout.write(
      `${JSON.stringify({ sequence: frame.sequence, input, facts, outcome: "accepted" })}\n`,
    );
  }
}

async function runStudentProcess(ledgerPath: string): Promise<void> {
  let count = 0;
  for await (const line of console) {
    const { id, brief }: { readonly id: string; readonly brief: string } = JSON.parse(line);
    count += 1;
    const turnId = `student-turn-${count}`;
    await appendLedger(ledgerPath, { turnId, brief });
    await Bun.stdout.write(`${JSON.stringify({ id, turnId, brief })}\n`);
  }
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
    await runStudentAdapter();
  } else if (mode === "student-proc" && arg1 !== undefined) {
    await runStudentProcess(arg1);
  }
}

export { GYM_K3_PEER };
