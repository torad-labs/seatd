import { announceAddress } from "../adapters/host-files/program-address.adapter.ts";
import { verifyRoot } from "../adapters/host-files/program-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Respond } from "../control/socket.adapter.ts";
import { bindDaemonAddress } from "../run/daemon-address.adapter.ts";
import { acquire } from "./platform.ts";
import { programHost } from "./program-host.ts";
import { preparePrograms } from "./program-router.ts";

/** Start only under the daemon lease, once managed requests can reach the socket. */
async function prepareRuntime(
  directory: string,
  bind: (respond: Respond) => Disposable,
  socketPath: string,
): Promise<Disposable & { start(): Disposable }> {
  const root = verifyRoot(directory);
  using resources = new DisposableStack();
  const lease = acquire(root);
  resources.defer(() => lease.release());
  resources.use(bindDaemonAddress(root, socketPath));
  // Peer authorization uses the listener's directory; the writer uses its physical path.
  // On macOS these can be /tmp and /private/tmp respectively.
  if (directory !== root) {
    resources.use(bindDaemonAddress(directory, socketPath));
  }
  resources.use(announceAddress(directory, socketPath));
  const path = `${root}/workflows.sqlite`;
  await preparePrograms(path);
  return prepared(resources, resources.use(new WorkflowStore(path)), { root, bind });
}

function prepared(
  resources: DisposableStack,
  store: WorkflowStore,
  options: { readonly root: string; bind(respond: Respond): Disposable },
): Disposable & { start(): Disposable } {
  const { root, bind } = options;
  return Object.assign(resources.move(), {
    start: (): Disposable =>
      programHost(store, root, {
        bind,
        failed(error: unknown): never {
          throw error;
        },
      }),
  });
}

export { prepareRuntime };
