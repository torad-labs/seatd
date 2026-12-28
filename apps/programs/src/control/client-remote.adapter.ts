import type { ProgramClient, ProgramJsonObject } from "@seatd/client/program-types";
import { jsonOrInlineObject, LINK_ARITY, linkRequest, TAP_ARITY, tapRequest } from "./program.adapter.ts";

interface RemoteOptions {
  readonly id: string | undefined;
  readonly output: string | undefined;
  readonly path: string | undefined;
  readonly role: string | undefined;
  readonly slotId?: string | undefined;
  readonly servedCheckpoint?: string | undefined;
  readonly eventId?: string | undefined;
  readonly awakeableId?: string | undefined;
  readonly usage: string;
  programsAt(path: string | undefined, role?: string): Promise<ProgramClient>;
}

const REMOTE_ARITY: Readonly<Record<string, number>> = {
  ...LINK_ARITY,
  ...TAP_ARITY,
  awake: 4,
  awakeable: 4,
  keyed: 6,
  list: 1,
  show: 2,
  inspect: 2,
  cancel: 2,
  "reset-workspace": 2,
};

function fieldsOf(fields: object): ProgramJsonObject {
  return JSON.parse(JSON.stringify(fields));
}

function needWord(word: string | undefined, usage: string): string {
  if (word === undefined) {
    throw new Error(usage);
  }
  return word;
}

function validateRemoteCommand(words: readonly string[], action: string, options: RemoteOptions): void {
  const { id, output, awakeableId, eventId, servedCheckpoint, usage } = options;
  const isAwake = action === "awake" || action === "awakeable";
  if (awakeableId !== undefined && !isAwake) {
    throw new Error(usage);
  }
  if (eventId !== undefined && action !== "keyed") {
    throw new Error(usage);
  }
  if (servedCheckpoint !== undefined && action !== "select") {
    throw new Error(usage);
  }
  if (REMOTE_ARITY[action] !== words.length || output !== undefined || id !== undefined) {
    throw new Error(usage);
  }
}

async function dispatchDirectMutation(
  words: readonly string[],
  options: RemoteOptions,
): Promise<unknown | undefined> {
  const [action = "", first, second, third, fourth, fifth] = words;
  const { path, role, eventId, awakeableId, usage } = options;
  if (action === "reset-workspace") {
    if (role !== undefined) {
      throw new Error("Workspace reset requires host credentials");
    }
    return (await options.programsAt(path)).resetWorkspace({ workspace: needWord(first, usage) });
  }
  if (action === "awake" || action === "awakeable") {
    if (role !== undefined) {
      throw new Error("Awakeable resolution requires host credentials");
    }
    const token = needWord(second, usage);
    return (await options.programsAt(path)).awakeable({
      id: needWord(first, usage),
      awakeableId: awakeableId ?? token,
      callbackToken: token,
      payload: await jsonOrInlineObject(third),
    });
  }
  if (action === "keyed") {
    if (role !== undefined) {
      throw new Error("Keyed event delivery requires host credentials");
    }
    return (await options.programsAt(path)).keyed({
      id: needWord(first, usage),
      scope: needWord(second, usage),
      key: needWord(third, usage),
      event: needWord(fourth, usage),
      ...(eventId !== undefined && { eventId }),
      payload: await jsonOrInlineObject(fifth),
    });
  }
  return undefined;
}

async function runRemoteCommand(words: string[], options: RemoteOptions): Promise<unknown> {
  const [action = "", first] = words;
  validateRemoteCommand(words, action, options);
  const direct = await dispatchDirectMutation(words, options);
  if (direct !== undefined) {
    return direct;
  }
  const { path, role, slotId, servedCheckpoint } = options;
  let request: Record<string, unknown> = { id: first };
  if (Object.hasOwn(LINK_ARITY, action)) {
    request = await linkRequest(words, role);
  } else if (Object.hasOwn(TAP_ARITY, action)) {
    request = await tapRequest(words, role);
  }
  if (slotId !== undefined) {
    request = { ...request, slotId };
  }
  if (action === "select" && servedCheckpoint !== undefined) {
    request = { ...request, servedCheckpoint };
  }
  const programs = await options.programsAt(path, role);
  const { action: override, ...fields } = request;
  if (override === "cancel") {
    return programs.call("cancel", fieldsOf(fields));
  }
  return programs.call(action, fieldsOf(fields));
}

export type { RemoteOptions };
export { fieldsOf, runRemoteCommand };
