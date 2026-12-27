import { runDaemonEntry as daemon } from "../apps/feature-daemon/src/daemon-entry.ts";
import { prepareRuntime } from "../apps/workflows/src/composition/program-runtime.ts";
import { programTransport } from "../apps/workflows/src/control/socket.adapter.ts";

/** Both the standalone binary and the multi-call applet compose the same runtime. */
export async function runDaemonEntry(args: readonly string[]): Promise<void> {
  await daemon(args, {
    programs(root) {
      const { wrap, bind } = programTransport(root);
      return { wrap, prepare: () => prepareRuntime(root, bind) };
    },
  });
}
