import { isPipeSandboxedEndpoint } from "@seatd/program/capabilities";
import type { Endpoint, EndpointTemplate } from "@seatd/program/reactions";
import { COMPILED_MODULE_ROOT, isMulticallBinary } from "@seatd/protocol/compiled-program";
import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";
import { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { compileTsSourceCandidate } from "../control/author.adapter.ts";
import type { Delivery } from "./confined-grant.policy.ts";
import { bareActionName } from "./endpoint-evidence.policy.ts";
import { prepareGuest } from "./guest.adapter.ts";
import { pipeSandboxedTemplate } from "./pipe-sandbox.adapter.ts";
import type { Receipt } from "./reactions.types.ts";
import { digest } from "./values.policy.ts";

const NAME = "seatd:confined";
const RECEIVER = "--confined-receiver";
const ADAPTER = "--confined-adapter";
const VM = "--confined-vm";
const BUILD_SOURCE = "--build-source";
const READY = "wasm-v1";

function self(): string[] {
  if (!import.meta.path.startsWith(COMPILED_MODULE_ROOT)) {
    return [process.execPath, "--no-install", Bun.fileURLToPath(new URL("../main.ts", import.meta.url))];
  }
  if (isMulticallBinary()) {
    return [process.execPath, "workflows"];
  }
  return [process.execPath];
}

function launchTemplate(root: string, key: string, endpoint: Endpoint): EndpointTemplate {
  if (isPipeSandboxedEndpoint(endpoint)) {
    return pipeSandboxedTemplate(root, endpoint);
  }
  if (endpoint.confinement?.provider !== "wasm-v1") {
    return endpoint.template;
  }
  const prefix = self();
  return {
    id: endpoint.template.id,
    cwd: root,
    workspace: "isolated",
    argv: [...prefix, RECEIVER, root, key],
    adapter: JSON.stringify({ kind: "executable", argv: [...prefix, ADAPTER] }),
  };
}

const transform: PayloadSchema = {
  type: "object",
  required: ["id", "request"],
  properties: { id: { type: "string" }, request: { type: "object" } },
};
const catalog: AdapterCatalog = {
  adapter: NAME,
  revision: "1",
  interfaces: ["seatd/artifact@1"],
  evidenceKinds: ["protocol"],
  actions: { transform },
  facts: {
    claimed: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    application: {
      type: "object",
      required: ["id", "receipt"],
      properties: { id: { type: "string" }, receipt: { type: "object" } },
    },
  },
};
interface Frame {
  sequence: number;
  generation: number;
  kind: string;
  action: { id: string; name: string; payload: Delivery };
  chunk: string;
}

function translate({ id, name, payload }: Frame["action"]): string {
  const { run, operation, action } = payload.request;
  if (
    name !== "transform" ||
    bareActionName(action) !== name ||
    id !== payload.id ||
    digest([run, operation]) !== id
  ) {
    throw new Error("Invalid confined operation");
  }
  return `${JSON.stringify(payload)}\n`;
}

/** The lines given on standard input. Bun's console also gives the empty text after the last one, which is no line. */
async function* inputLines(): AsyncGenerator<string> {
  for await (const line of console) {
    if (line !== "") {
      yield line;
    }
  }
}

async function adapter(): Promise<void> {
  await Bun.stdout.write(`${JSON.stringify(catalog)}\n`);
  let tail = "";
  for await (const line of inputLines()) {
    const frame: Frame = JSON.parse(line);
    const { sequence, generation } = frame;
    const input: string[] = [];
    const facts: unknown[] = [];
    if (frame.kind === "action") {
      input.push(translate(frame.action));
    }
    if (frame.kind === "output") {
      const replies = (tail + frame.chunk).split("\n");
      tail = replies.pop() ?? "";
      for (const reply of replies) {
        const payload: { id: string; receipt?: Receipt } = JSON.parse(reply);
        let name = "claimed";
        if (payload.receipt !== undefined) {
          name = "application";
        }
        facts.push({
          id: `output-${sequence}-${facts.length}`,
          generation,
          revision: catalog.revision,
          parents: [],
          evidence: "protocol",
          name,
          payload,
        });
      }
    }
    await Bun.stdout.write(`${JSON.stringify({ sequence, input, facts, outcome: "accepted" })}\n`);
  }
}

// Only the isolated VM process instantiates bytes. No caller data or application
// authority crosses the private pipe until the engine has linked the exact ABI.
async function vm(): Promise<void> {
  let guest: ReturnType<typeof prepareGuest> | undefined;
  for await (const line of inputLines()) {
    if (guest !== undefined) {
      const content = guest.transform(JSON.parse(line));
      await Bun.stdout.write(JSON.stringify(content));
      return;
    }
    guest = prepareGuest(JSON.parse(line));
    await Bun.stdout.write(READY);
  }
}

type Runner = Bun.Subprocess<"pipe", "pipe", "ignore">;
async function negotiate(child: Runner, broker: Broker, key: string): Promise<void> {
  child.stdin.write(`${JSON.stringify(broker.pin(key))}\n`);
  await child.stdin.flush();
  const reader = child.stdout.getReader();
  try {
    const greeting = await reader.read();
    if (greeting.done || new TextDecoder().decode(greeting.value) !== READY) {
      throw new Error("Confined provider did not verify the module");
    }
  } finally {
    reader.releaseLock();
  }
}

async function outputOf(child: Runner): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  for await (const bytes of child.stdout) {
    text += decoder.decode(bytes, { stream: true });
  }
  return text + decoder.decode();
}

async function perform(child: Runner, broker: Broker, key: string, delivery: Delivery): Promise<Receipt> {
  const prior = broker.claim(key, delivery);
  if (prior) {
    return prior;
  }
  await Bun.stdout.write(`${JSON.stringify({ id: delivery.id })}\n`);
  const { subject }: { subject: string } = JSON.parse(delivery.request.payload);
  child.stdin.write(`${JSON.stringify(subject)}\n`);
  await child.stdin.end();
  const [output, status] = await Promise.all([outputOf(child), child.exited]);
  if (status !== 0) {
    throw new Error("Confined transformation did not complete");
  }
  return broker.complete(key, delivery, JSON.parse(output));
}

async function receive(root: string, key: string): Promise<void> {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const broker = new Broker(store.db);
  const timeout = broker.remaining(key);
  const child = Bun.spawn([...self(), VM], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: {},
    timeout,
    killSignal: "SIGKILL",
  });
  try {
    await negotiate(child, broker, key);
    for await (const line of inputLines()) {
      const delivery: Delivery = JSON.parse(line);
      const receipt = await perform(child, broker, key, delivery);
      await Bun.stdout.write(`${JSON.stringify({ id: delivery.id, receipt })}\n`);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await child.exited;
  }
}

async function runConfinedBuildSource(target: string, cwd?: string): Promise<void> {
  let stdinText: string | undefined;
  if (target === "-") {
    stdinText = await new Response(Bun.stdin.stream()).text();
  }
  const built = await compileTsSourceCandidate(target, {
    ...(cwd !== undefined && { cwd }),
    ...(stdinText !== undefined && { stdinText }),
  });
  await Bun.stdout.write(JSON.stringify(built));
}

function confined(args: readonly string[]): Promise<void> | undefined {
  const [mode, root, key] = args;
  if (mode === VM) {
    return vm();
  }
  if (mode === ADAPTER) {
    return adapter();
  }
  if (mode === BUILD_SOURCE && root !== undefined) {
    return runConfinedBuildSource(root, key);
  }
  if (mode === RECEIVER && root !== undefined && key !== undefined) {
    return receive(root, key);
  }
}

export { BUILD_SOURCE, confined, launchTemplate, self as workflowsSelfArgv };
