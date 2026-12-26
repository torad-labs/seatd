import type { SeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { readLogOutputResult } from "@seatd/protocol/verb-output-log";
import { readSeatInfoResult } from "@seatd/protocol/verb-seat-info";
import type { Fields } from "@seatd/workflow/reactions";
import { bareActionName } from "./endpoint-evidence.policy.ts";
import { checkTime, type Limit } from "./endpoint-wait.adapter.ts";
import type { TerminalLive } from "./lifetime.types.ts";
import type { Receipt, Request } from "./reactions.policy.ts";
import { digest } from "./values.policy.ts";

const SCREEN_WAIT_POLL_MS = 50;
const SCREEN_PREVIEW_LIMIT = 2048;
const RECEIPT_HASH_LENGTH = 12;

function normalizeSegments(raw: string): string[] {
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (part === "..") {
      parts.pop();
    } else if (part !== "" && part !== ".") {
      parts.push(part);
    }
  }
  return parts;
}

function isConfinedPath(workspace: string, candidate: string): boolean {
  if (!candidate.startsWith("/") || candidate.includes("\0")) {
    return false;
  }
  const base = normalizeSegments(workspace);
  const target = normalizeSegments(candidate);
  if (target.length < base.length) {
    return false;
  }
  return base.every((segment, index) => target[index] === segment);
}

interface ParsedRequestPayload {
  readonly subject?: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
}

function parsePayload(raw: string): ParsedRequestPayload {
  const parsed: JsonValue = JSON.parse(raw);
  if (!isJsonObjectValue(parsed)) {
    return {};
  }
  let subject: string | undefined;
  if (typeof parsed.subject === "string") {
    ({ subject } = parsed);
  }
  let args: Readonly<Record<string, unknown>> | undefined;
  if (isJsonObjectValue(parsed.arguments)) {
    args = parsed.arguments;
  }
  return { ...(subject !== undefined && { subject }), ...(args !== undefined && { arguments: args }) };
}

function optionalString(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = record[key];
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

async function waitForScreenPattern(
  client: SeatdClient,
  seat: string,
  options: { readonly expectText?: string | undefined; readonly limit: Limit },
): Promise<string> {
  const { expectText, limit } = options;

  async function poll(): Promise<string> {
    checkTime(limit);
    const screen = await client.readScreen(seat);
    if (!screen.ok) {
      throw new Error(`Terminal readScreen failed for ${seat}`);
    }
    let text = "";
    if ("frame" in screen.value) {
      text = screen.value.frame;
    }
    if (expectText === undefined || text.includes(expectText)) {
      return text;
    }
    await Bun.sleep(Math.min(SCREEN_WAIT_POLL_MS, Math.max(1, limit.deadline - Date.now())));
    return await poll();
  }

  return await poll();
}

async function runLogOutput(
  client: SeatdClient,
  live: TerminalLive,
  args: Readonly<Record<string, unknown>>,
  fields: Record<string, Fields[string]>,
): Promise<void> {
  const path = optionalString(args, "path");
  if (path !== undefined && !isConfinedPath(live.cwd, path)) {
    throw new Error(`Terminal logOutput path outside workspace confinement: ${path}`);
  }
  let maxBytes: number | undefined;
  if (typeof args.maxBytes === "number") {
    ({ maxBytes } = args);
  }
  const reply = await client.call("logOutput", {
    args: {
      seat: live.seat,
      ...(path !== undefined && { path }),
      ...(maxBytes !== undefined && { maxBytes }),
    },
    read: readLogOutputResult,
  });
  if (!reply.ok) {
    throw new Error(`Terminal logOutput refused for ${live.seat}`);
  }
  if (reply.value.outputLog !== undefined) {
    fields.outputLog = reply.value.outputLog;
  }
}

async function runSubmitOrWrite(
  client: SeatdClient,
  live: TerminalLive,
  options: {
    readonly bare: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly subject?: string;
    readonly limit: Limit;
    readonly fields: Record<string, Fields[string]>;
  },
): Promise<void> {
  const { bare, args, subject, limit, fields } = options;
  const text = optionalString(args, "text") ?? optionalString(args, "command") ?? subject ?? "";
  if (bare === "write") {
    const wrote = await client.write({ seat: live.seat, bytes: text });
    if (!wrote.ok) {
      throw new Error(`Terminal write failed for ${live.seat}`);
    }
  } else {
    const submitted = await client.submit({ seat: live.seat, text });
    if (!submitted.ok) {
      throw new Error(`Terminal submit failed for ${live.seat}`);
    }
  }
  const screen = await waitForScreenPattern(client, live.seat, {
    expectText: optionalString(args, "expect"),
    limit,
  });
  fields.screen = screen.slice(0, SCREEN_PREVIEW_LIMIT);
}

async function runInspectScreen(
  client: SeatdClient,
  live: TerminalLive,
  options: {
    readonly args: Readonly<Record<string, unknown>>;
    readonly limit: Limit;
    readonly fields: Record<string, Fields[string]>;
  },
): Promise<void> {
  const screen = await waitForScreenPattern(client, live.seat, {
    expectText: optionalString(options.args, "expect"),
    limit: options.limit,
  });
  options.fields.screen = screen.slice(0, SCREEN_PREVIEW_LIMIT);
  const seatDetails = await client.call("seatInfo", { args: { seat: live.seat }, read: readSeatInfoResult });
  if (seatDetails.ok) {
    options.fields.state = seatDetails.value.state;
    if (seatDetails.value.pid !== undefined) {
      options.fields.pid = seatDetails.value.pid;
    }
  }
}

async function runLifecycleVerb(
  client: SeatdClient,
  live: TerminalLive,
  bare: string,
  fields: Record<string, Fields[string]>,
): Promise<boolean> {
  if (bare === "waitExit" || bare === "result") {
    const seatResult = await client.result({ seat: live.seat });
    if (!seatResult.ok) {
      throw new Error(`Terminal seatResult failed for ${live.seat}`);
    }
    fields.state = seatResult.value.state;
    if (seatResult.value.state === "exited" && seatResult.value.end?.exitCode !== undefined) {
      fields.exitCode = seatResult.value.end.exitCode;
    }
    return true;
  }
  if (bare === "kill" || bare === "stop" || bare === "close") {
    const killed = await client.kill(live.seat);
    if (!killed.ok) {
      throw new Error(`Terminal kill failed for ${live.seat}`);
    }
    fields.isKilled = killed.value.isKilled;
    return true;
  }
  return false;
}

async function runTerminalVerb(
  client: SeatdClient,
  live: TerminalLive,
  options: {
    readonly bare: string;
    readonly parsed: ParsedRequestPayload;
    readonly limit: Limit;
    readonly fields: Record<string, Fields[string]>;
  },
): Promise<void> {
  const { bare, parsed, limit, fields } = options;
  const args = parsed.arguments ?? {};
  if (bare === "logOutput") {
    await runLogOutput(client, live, args, fields);
    return;
  }
  if (bare === "submit" || bare === "write" || bare === "exec") {
    await runSubmitOrWrite(client, live, {
      bare,
      args,
      ...(parsed.subject !== undefined && { subject: parsed.subject }),
      limit,
      fields,
    });
    return;
  }
  if (bare === "readScreen" || bare === "inspect" || bare === "status") {
    await runInspectScreen(client, live, { args, limit, fields });
    return;
  }
  if (await runLifecycleVerb(client, live, bare, fields)) {
    return;
  }
  const seatDetails = await client.call("seatInfo", { args: { seat: live.seat }, read: readSeatInfoResult });
  if (seatDetails.ok) {
    fields.state = seatDetails.value.state;
  }
}

async function executeTerminalAction(
  client: SeatdClient,
  live: TerminalLive,
  options: { readonly request: Request; readonly limit: Limit },
): Promise<Receipt> {
  const { request, limit } = options;
  const fields: Record<string, Fields[string]> = { seat: live.seat, episode: live.episode };
  await runTerminalVerb(client, live, {
    bare: bareActionName(request.action),
    parsed: parsePayload(request.payload),
    limit,
    fields,
  });
  return {
    request,
    application: `terminal:${live.seat}:${digest([request.run, request.operation]).slice(0, RECEIPT_HASH_LENGTH)}`,
    outcome: "check.passed",
    fields,
    ...(request.ticket && { served: request.ticket.revision }),
  };
}

export { executeTerminalAction, isConfinedPath };
