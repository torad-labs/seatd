import type { ServerPrograms } from "../apps/feature-daemon/src/composition/server-programs.ts";
import { runDaemonEntry as daemon } from "../apps/feature-daemon/src/daemon-entry.ts";
import { prepareRuntime } from "../apps/workflows/src/composition/program-runtime.ts";
import { programTransport } from "../apps/workflows/src/control/program-mux.adapter.ts";

/** Both the standalone binary and the multi-call applet compose the same runtime. */
export async function runDaemonEntry(args: readonly string[]): Promise<void> {
  // A host draining its legacy workflow service must keep exactly one writer to its store.
  if (args.length === 1 && args[0] === "--external-workflows") {
    await daemon([]);
    return;
  }
  await daemon(args, {
    programs(root: string): ServerPrograms {
      const { wrap, bind } = programTransport(root);
      return {
        wrap,
        prepare: (path: string): ReturnType<typeof prepareRuntime> => prepareRuntime(root, bind, path),
      };
    },
  });
}
