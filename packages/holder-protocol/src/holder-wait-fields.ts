import type { ObserveWaitMessage, WaitObservedMessage } from "./holder-messages.types.ts";
import { count, type FieldScope, flag, refuse, terminalId, text } from "./json-fields.ts";

const MAX_START = 32;
const MAX_INSTANCE = 128;
const MAX_REASON = 240;
const START_IDENTITY = /^[0-9]{1,32}$/u;

function boundedText(scope: FieldScope, name: string, max: number): string {
  const value = text(scope, name);
  if (value.length === 0 || value.length > max) {
    refuse(scope, `${name} has from 1 to ${max} characters`);
  }
  return value;
}

export function observeWaitFields(scope: FieldScope): ObserveWaitMessage {
  const startIdentity = boundedText(scope, "startIdentity", MAX_START);
  const pid = count(scope, "pid");
  if (!START_IDENTITY.test(startIdentity) || pid < 1) {
    refuse(scope, "a wait observation needs a positive pid and a decimal process start identity");
  }
  return {
    kind: "observeWait",
    request: count(scope, "request"),
    id: terminalId(scope),
    pid,
    startIdentity,
    holderInstance: boundedText(scope, "holderInstance", MAX_INSTANCE),
  };
}

export function waitObservedFields(scope: FieldScope): WaitObservedMessage {
  const fields = observeWaitFields(scope);
  const hasTerminalInputWait = flag(scope, "hasTerminalInputWait");
  let cpuTicks: number | null = null;
  if (scope.fields.cpuTicks !== null) {
    cpuTicks = count(scope, "cpuTicks");
  }
  if (hasTerminalInputWait && cpuTicks === null) {
    refuse(scope, "a positive terminal wait includes its CPU counter");
  }
  return {
    ...fields,
    kind: "waitObserved",
    sampledAt: count(scope, "sampledAt"),
    hasTerminalInputWait,
    cpuTicks,
    reason: boundedText(scope, "reason", MAX_REASON),
  };
}
