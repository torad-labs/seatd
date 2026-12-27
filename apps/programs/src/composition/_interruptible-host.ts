import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { serve } from "../control/_socket.ts";
import type { Respond } from "../control/socket.adapter.ts";
import { programHost as compose } from "./program-host.ts";

/** Test-only writer disconnection independent of the managed PTY transport. */
export function programHost(
  store: WorkflowStore,
  root: string,
  options: { failed(error: unknown): void },
): Disposable {
  return compose(store, root, {
    ...options,
    bind: (respond: Respond): Disposable => serve(`${root}/workflows.sock`, respond),
  });
}
