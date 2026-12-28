import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { announceAddress } from "../adapters/host-files/program-address.adapter.ts";
import { verifyRoot } from "../adapters/host-files/program-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Respond } from "../control/socket.adapter.ts";
import { bindDaemonAddress } from "../run/daemon-address.adapter.ts";
import { acquire, WriterHeld } from "./platform.ts";
import { programHost } from "./program-host.ts";
import { preparePrograms } from "./program-router.ts";

const handoffMs = 1000;

function report(error: unknown): void {
  process.stderr.write(`${JSON.stringify({ level: "error", message: `Program host: ${String(error)}` })}\n`);
}

function unavailable(error: unknown): string {
  let hint =
    "Preserve workflows.sqlite and its sidecars, repair or restore the store offline, then restart seatd.";
  if (error instanceof WriterHeld) {
    hint = `If upgrading from v0.4.0, stop the old seatd-workflows service with ${error.stopCommand}. Programs retry automatically.`;
  }
  return `Programs unavailable: ${String(error)}. ${hint}`;
}

function opened(resources: DisposableStack, store: WorkflowStore): Writer {
  return Object.assign(resources.move(), { store });
}

type Writer = DisposableStack & { store: WorkflowStore };

async function open(root: string): Promise<Writer> {
  using resources = new DisposableStack();
  const lease = acquire(root);
  resources.defer(() => lease.release());
  const path = `${root}/workflows.sqlite`;
  await preparePrograms(path);
  return opened(resources, resources.use(new WorkflowStore(path)));
}

/** Keep the authenticated mux alive independently of the program writer.
 * A failed handoff must neither close the seat listener nor steal the lease. */
async function prepareRuntime(
  directory: string,
  bind: (respond: Respond) => Disposable,
  socketPath: string,
): Promise<Disposable & { start(): Disposable }> {
  const resources = new DisposableStack();
  let root = directory;
  let writer: Writer | undefined;
  let failure: unknown;
  try {
    root = verifyRoot(directory);
    resources.use(bindDaemonAddress(root, socketPath));
    if (directory !== root) {
      resources.use(bindDaemonAddress(directory, socketPath));
    }
    resources.use(announceAddress(directory, socketPath));
    writer = resources.use(await open(root));
  } catch (error) {
    failure = error;
  }
  return Object.assign(resources, {
    start: (): Disposable => start(root, bind, { writer, failure }),
  });
}

function start(
  root: string,
  bind: (respond: Respond) => Disposable,
  { writer, failure }: { writer: Writer | undefined; failure: unknown },
): Disposable {
  const lifetime = new DisposableStack();
  let respond: Respond | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reason = "";
  lifetime.defer(() => clearTimeout(timer));
  lifetime.use(
    bind((request, authenticated, matches) => {
      if (respond) {
        return respond(request, authenticated, matches);
      }
      if (
        !isJsonObjectValue(request) ||
        typeof request.token !== "string" ||
        !matches.accepts(request.token)
      ) {
        throw new Error("Programs unavailable; contact the daemon owner");
      }
      throw new Error(reason);
    }),
  );
  function startHost(current: Writer): void {
    try {
      lifetime.use(
        programHost(current.store, root, {
          failed: report,
          bind(handler: Respond): Disposable {
            respond = handler;
            return {
              [Symbol.dispose](): void {
                respond = undefined;
              },
            };
          },
        }),
      );
    } catch (error) {
      current[Symbol.dispose]();
      offline(error);
    }
  }
  async function retry(): Promise<void> {
    try {
      using next = await open(root);
      if (!lifetime.disposed) {
        const current = lifetime.use(Object.assign(next.move(), { store: next.store }));
        startHost(current);
      }
    } catch (error) {
      if (!lifetime.disposed) {
        offline(error);
      }
    }
  }
  function offline(error: unknown): void {
    const message = unavailable(error);
    if (reason !== message) {
      report(message);
      reason = message;
    }
    if (error instanceof WriterHeld) {
      timer = setTimeout(() => void retry().catch(report), handoffMs);
    }
  }
  if (writer) {
    startHost(writer);
  } else {
    offline(failure);
  }
  return lifetime;
}

export { prepareRuntime };
