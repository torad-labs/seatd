import type { PolicyRunner } from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { throughPipe } from "../run/program-pipe.adapter.ts";
import type { Admission, Menu, Receipt, Request } from "../run/reactions.types.ts";
import { digest } from "../run/values.policy.ts";

interface PolicyInvokeOptions {
  readonly deadline: number;
  readonly signal: AbortSignal;
  invokeCapability?(request: Request, deadline: number): Promise<Receipt | undefined>;
}

/** Where a policy's runner works. */
interface PolicyPlace {
  /** The folder of a runner that names none. */
  readonly cwd: string;
  /** The program root of the workflows it answers, when they have one. */
  readonly root?: string;
}

interface ParsedRunnerChoice {
  readonly option: string;
  readonly servedCheckpoint?: string;
}

function menuPayloadOf(menu: Menu): JsonObject {
  const context: Record<string, JsonValue> = JSON.parse(JSON.stringify(menu.context));
  return {
    run: menu.run,
    decision: menu.decision,
    revision: menu.revision,
    checkpoint: menu.checkpoint,
    role: menu.role,
    ...(menu.policyMode !== undefined && { mode: menu.policyMode }),
    options: [...menu.options],
    context,
  };
}

function parseContentChoice(content: string, menu: Menu): ParsedRunnerChoice | undefined {
  const trimmed = content.trim();
  if (menu.options.includes(trimmed)) {
    return { option: trimmed };
  }
  if (trimmed.startsWith("{")) {
    const parsed: JsonValue = JSON.parse(trimmed);
    if (isJsonObjectValue(parsed) && typeof parsed.option === "string") {
      return {
        option: parsed.option,
        ...(typeof parsed.servedCheckpoint === "string" && { servedCheckpoint: parsed.servedCheckpoint }),
      };
    }
  }
  return undefined;
}

function extractChatChoice(
  raw: JsonObject,
  menu: Menu,
  topServed: string | undefined,
): ParsedRunnerChoice | undefined {
  if (!(Array.isArray(raw.choices) && isJsonObjectValue(raw.choices[0]))) {
    return undefined;
  }
  const [firstChoice] = raw.choices;
  if (!(isJsonObjectValue(firstChoice.message) && typeof firstChoice.message.content === "string")) {
    return undefined;
  }
  const fromChat = parseContentChoice(firstChoice.message.content, menu);
  if (fromChat === undefined) {
    return undefined;
  }
  const served = fromChat.servedCheckpoint ?? topServed;
  return { option: fromChat.option, ...(served !== undefined && { servedCheckpoint: served }) };
}

function extractCandidateChoice(raw: JsonValue | undefined, menu: Menu): ParsedRunnerChoice | undefined {
  if (!isJsonObjectValue(raw)) {
    return undefined;
  }
  let servedCheckpoint: string | undefined;
  if (typeof raw.servedCheckpoint === "string") {
    ({ servedCheckpoint } = raw);
  }
  if (typeof raw.option === "string") {
    return { option: raw.option, ...(servedCheckpoint !== undefined && { servedCheckpoint }) };
  }
  if (isJsonObjectValue(raw.selection) && typeof raw.selection.option === "string") {
    return { option: raw.selection.option, ...(servedCheckpoint !== undefined && { servedCheckpoint }) };
  }
  return extractChatChoice(raw, menu, servedCheckpoint);
}

function parseRunnerReply(raw: JsonValue | undefined, menu: Menu): ParsedRunnerChoice {
  const candidate = extractCandidateChoice(raw, menu);
  if (!(candidate && menu.options.includes(candidate.option))) {
    throw new Error(`Policy runner for ${menu.decision} must select one of [${menu.options.join(", ")}]`);
  }
  return candidate;
}

async function runJsonlPolicy(
  runner: Extract<PolicyRunner, { readonly kind: "jsonl" }>,
  payload: JsonObject,
  options: { readonly place: PolicyPlace; readonly deadline: number; readonly signal: AbortSignal },
): Promise<JsonValue> {
  const remainingMs = options.deadline - Date.now();
  if (remainingMs <= 0) {
    throw new Error("Policy JSONL runner deadline exceeded");
  }
  const callSignal = AbortSignal.any([options.signal, AbortSignal.timeout(remainingMs)]);
  const { cmd, cwd } = throughPipe(options.place.root, {
    argv: runner.cmd,
    cwd: runner.cwd ?? options.place.cwd,
    hasInput: true,
  });
  const child = Bun.spawn(cmd, {
    cwd,
    stdin: new TextEncoder().encode(`${JSON.stringify(payload)}\n`),
    stdout: "pipe",
    stderr: "pipe",
    signal: callSignal,
  });
  const [stdoutText, stderrText, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  callSignal.throwIfAborted();
  if (exitCode !== 0) {
    throw new Error(`Policy JSONL runner exited with ${exitCode}: ${stderrText.trim()}`);
  }
  const line = stdoutText
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (line === undefined) {
    throw new Error("Policy JSONL runner produced no JSON output");
  }
  return JSON.parse(line);
}

async function runHttpPolicy(
  runner: Extract<PolicyRunner, { readonly kind: "http" }>,
  payload: JsonObject,
  options: { readonly deadline: number; readonly signal: AbortSignal },
): Promise<JsonValue> {
  const remainingMs = options.deadline - Date.now();
  if (remainingMs <= 0) {
    throw new Error("Policy HTTP runner deadline exceeded");
  }
  const callSignal = AbortSignal.any([options.signal, AbortSignal.timeout(remainingMs)]);
  let body: JsonObject = payload;
  if (runner.model !== undefined) {
    body = {
      model: runner.model,
      temperature: 0,
      messages: [
        {
          role: "system",
          content: 'Select one option from options and respond with JSON {"option":"<choice>"}.',
        },
        { role: "user", content: JSON.stringify(payload) },
      ],
      menu: payload,
    };
  }
  const response = await fetch(runner.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...runner.headers },
    body: JSON.stringify(body),
    signal: callSignal,
  });
  if (!response.ok) {
    throw new Error(`Policy HTTP runner failed (${response.status})`);
  }
  return await response.json();
}

function buildCapabilityPolicyRequest(
  runner: Extract<PolicyRunner, { readonly kind: "capability" }>,
  admission: Admission,
  options: { readonly menu: Menu; readonly payload: JsonObject },
): Request {
  const { menu, payload } = options;
  const actionName = `${runner.cap}.${runner.action ?? "decide"}`;
  const operation = `policy:${menu.decision}:${menu.revision}`;
  const requestPayload = JSON.stringify({ subject: admission.input, arguments: payload });
  return {
    run: menu.run,
    operation,
    binding: admission.binding,
    action: actionName,
    payload: requestPayload,
    fingerprint: digest([menu.run, operation, requestPayload]),
    inputVersion: admission.version,
    family: actionName,
  };
}

async function executePolicyRunner(
  runner: PolicyRunner,
  admission: Admission,
  options: { readonly menu: Menu; readonly place: PolicyPlace; readonly invoke: PolicyInvokeOptions },
): Promise<ParsedRunnerChoice> {
  const { menu, place, invoke } = options;
  const payload = menuPayloadOf(menu);
  const deadline = Math.min(invoke.deadline, Date.now() + admission.plan.objective.timeoutMs);
  if (runner.kind === "jsonl") {
    return parseRunnerReply(
      await runJsonlPolicy(runner, payload, { place, deadline, signal: invoke.signal }),
      menu,
    );
  }
  if (runner.kind === "http") {
    return parseRunnerReply(await runHttpPolicy(runner, payload, { deadline, signal: invoke.signal }), menu);
  }
  if (!invoke.invokeCapability) {
    throw new Error(`Policy capability runner ${runner.cap} requires an open capability runtime`);
  }
  const request = buildCapabilityPolicyRequest(runner, admission, { menu, payload });
  const receipt = await invoke.invokeCapability(request, deadline);
  if (!receipt) {
    throw new Error(`Policy capability runner ${runner.cap} returned no receipt`);
  }
  return parseRunnerReply(receipt.fields ?? {}, menu);
}

export type { ParsedRunnerChoice, PolicyInvokeOptions, PolicyPlace };
export { executePolicyRunner };
