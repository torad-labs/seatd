interface JsonlPeerRequest {
  readonly id: string;
  readonly name: string;
  readonly subject: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly client?: { readonly namespace: string; readonly snapshot: string };
}

const WORKER_INPUT_TOKENS = 64;
const WORKER_OUTPUT_TOKENS = 28;
const GRADER_INPUT_TOKENS = 96;
const GRADER_OUTPUT_TOKENS = 32;
const SHADOW_DELAY_MS = 20;

async function handleWorkerLine(line: string): Promise<void> {
  const { id, name, subject }: JsonlPeerRequest = JSON.parse(line);
  if (name === "prepare") {
    await Bun.stdout.write(
      `${JSON.stringify({ id, outcome: "prepared", fields: { ready: true, complexity: "high" } })}\n`,
    );
  } else if (name === "analyze") {
    await Bun.stdout.write(
      `${JSON.stringify({ id, outcome: "analyzed", fields: { verified: true, risk: "low" } })}\n`,
    );
  } else if (name === "executeFast" || name === "executeThorough") {
    const execFields = { shouldShip: true, subject, code: "pass", suite: "e2e@1" };
    await Bun.stdout.write(`${JSON.stringify({ id, outcome: "executed", fields: execFields })}\n`);
  } else {
    const fields = {
      subject,
      code: "pass",
      suite: "e2e@1",
      inputTokens: WORKER_INPUT_TOKENS,
      outputTokens: WORKER_OUTPUT_TOKENS,
    };
    await Bun.stdout.write(`${JSON.stringify({ id, outcome: "shipped", fields })}\n`);
  }
}

async function runMultiWorker(): Promise<void> {
  for await (const line of console) {
    if (line.trim().length > 0) {
      await handleWorkerLine(line);
    }
  }
}

async function runJevService(): Promise<void> {
  for await (const line of console) {
    if (line.trim().length > 0) {
      const { id, arguments: args, client }: JsonlPeerRequest = JSON.parse(line);
      const context = args?.context;
      let option = "quick";
      if (
        typeof context === "object" &&
        context !== null &&
        "complexity" in context &&
        context.complexity === "high"
      ) {
        option = "deep";
      }
      const reply = {
        id,
        outcome: "decided",
        fields: { option },
        ...(client !== undefined && { served: client.snapshot }),
      };
      await Bun.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  }
}

async function runGraderPeer(): Promise<void> {
  for await (const line of console) {
    if (line.trim().length > 0) {
      const { id, subject: baseSubject, arguments: args }: JsonlPeerRequest = JSON.parse(line);
      let subject = baseSubject;
      if (typeof args?.subject === "string" && args.subject.length > 0) {
        ({ subject } = args);
      }
      const fields = {
        subject,
        code: "ok",
        suite: "auto@1",
        inputTokens: GRADER_INPUT_TOKENS,
        outputTokens: GRADER_OUTPUT_TOKENS,
      };
      await Bun.stdout.write(`${JSON.stringify({ id, outcome: "graded", fields })}\n`);
    }
  }
}

async function runSingleMenuPolicy(preferred: string, delayMs: number): Promise<void> {
  const menu: { readonly options: readonly string[] } = await Bun.stdin.json();
  if (delayMs > 0) {
    await Bun.sleep(delayMs);
  }
  let option = menu.options[0] ?? preferred;
  if (menu.options.includes(preferred)) {
    option = preferred;
  }
  await Bun.stdout.write(`${JSON.stringify({ option })}\n`);
}

const MULTI_POLICY_PEER: string = import.meta.path;

if (Bun.main === MULTI_POLICY_PEER) {
  const mode = process.argv[2] ?? "";
  if (mode === "worker") {
    await runMultiWorker();
  } else if (mode === "jev-service") {
    await runJevService();
  } else if (mode === "grader") {
    await runGraderPeer();
  } else if (mode === "shadow-auditor") {
    await runSingleMenuPolicy("no", SHADOW_DELAY_MS);
  } else if (mode === "solve-policy") {
    await runSingleMenuPolicy("solve", 0);
  } else {
    throw new Error(`Unknown multi-policy peer mode: ${mode}`);
  }
}

export { MULTI_POLICY_PEER };
