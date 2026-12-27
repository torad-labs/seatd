import { verifyRoot } from "../adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Respond } from "../control/socket.adapter.ts";
import { acquire } from "./platform.ts";
import { programHost } from "./program-host.ts";
import { preparePrograms } from "./programs.ts";

/** Start only under the daemon lease, once managed requests can reach the socket. */
export async function prepareRuntime(directory: string, bind: (respond: Respond) => Disposable): Promise<Disposable & { start(): Disposable }> {
  const root = verifyRoot(directory);
  using resources = new DisposableStack();
  const lease = acquire(root);
  resources.defer(() => lease.release());
  const path = `${root}/workflows.sqlite`;
  await preparePrograms(path);
  const store = resources.use(new WorkflowStore(path));
  const opened = resources.move();
  return {
    [Symbol.dispose]: () => opened.dispose(),
    start: () => programHost(store, root, {
    bind,
    failed(error: unknown): never {
      throw error;
    },
    }),
  };
}
