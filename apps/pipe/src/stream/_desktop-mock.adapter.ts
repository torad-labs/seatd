import type { JsonRecord } from "../acp/acp-json.types.ts";
import { desktopOperations } from "../translators/desktop-operations.service.ts";
import { type DesktopInput, encodeDesktop, readDesktopOutput } from "../translators/desktop-wire.policy.ts";
import type { Command, Dispatch, Observation, Observe, OperationAdapter } from "./operation.types.ts";
import { bindOperations } from "./operation-binding.service.ts";

interface Exchange {
  readonly label: string;
  readonly output: JsonRecord[];
  readonly observed: Observation[];
  original?: DesktopInput;
  serialized?: string;
  decoded?: Command;
  received?: Command;
  disposition?: Dispatch;
  supplied?: JsonRecord;
}

/** Desktop is the only mock. Observe the same binding used for a foreground pipe. */
function desktopMock(adapter: OperationAdapter, root: string, sessionId: string, uuid: () => string) {
  const records: Exchange[] = [];
  let current: Exchange = { label: "bind", output: [], observed: [] };
  const translator = desktopOperations({ sessionId, uuid }, (line) => {
    const parsed = readDesktopOutput(line);
    if (!parsed) throw new Error("Unrecognized Desktop projection");
    current.output.push(parsed.frame);
  });
  let observer: Observe | undefined;
  const binding = bindOperations(
    {
      translator: {
        read(line) {
          const value = translator.read(line);
          current.decoded = structuredClone(value);
          return value;
        },
        tell(event) {
          current.observed.push(structuredClone(event));
          translator.tell(event);
        },
      },
      adapter: {
        bind(observe) {
          observer = observe;
          adapter.bind(observe);
        },
        dispatch(command) {
          current.received = structuredClone(command);
          const status = adapter.dispatch(command);
          current.disposition = status;
          return status;
        },
        close: () => adapter.close(),
        ended: adapter.ended,
      },
    },
    root,
  );
  function start(label: string) {
    current = { label, observed: [], output: [] };
    records.push(current);
    return current;
  }
  return {
    path: binding.path,
    records,
    start,
    send(label: string, input: DesktopInput) {
      const entry = start(label);
      entry.original = input;
      entry.serialized = encodeDesktop(input);
      binding.read(entry.serialized);
      return entry;
    },
    malformed(label: string, line: string) {
      const entry = start(label);
      entry.serialized = line;
      binding.read(line);
      return entry;
    },
    supply(label: string, event: Observation) {
      const entry = start(label);
      if (!observer) throw new Error("Unbound translator");
      observer(event);
      return entry;
    },
    close: binding.close,
  };
}

export type { Exchange };
export { desktopMock };
