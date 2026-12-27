import type { DaemonServer, ListenFailure } from "#features/daemon/daemon-server.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { err, type Result } from "#kernel/result.ts";
import type { VerbExtension } from "#server/verb-extension.port.ts";
import { deferStep, synchronousStep } from "./disposal-steps.ts";

export interface ServerPrograms {
  wrap(wire: Bun.SocketHandler<undefined>): Bun.SocketHandler<undefined>;
  prepare(socketPath: string): Promise<Disposable & { start(): Disposable }>;
}

export function programExtensions(
  extensions: readonly VerbExtension[],
  programs: ServerPrograms | undefined,
): readonly VerbExtension[] {
  if (programs === undefined) {
    return extensions;
  }
  return [...extensions, { capabilities: ["program-control-v1"], verbs: new Map() }];
}

/** Prepare once bound, start after recovery and stop synchronously before admission closes. */
export function serverWithPrograms(
  server: DaemonServer,
  programs: ServerPrograms | undefined,
  { extensions, stack }: { extensions: readonly VerbExtension[]; stack: AsyncDisposableStack },
): DaemonServer {
  const runtime = synchronousStep(stack, "the program host");
  let prepared: { start(): Disposable } | undefined;
  deferStep(stack, "the server", async (): Promise<void> => {
    await server.close();
  });
  return {
    ...server,
    async listen(path: AbsolutePath): Promise<Result<void, ListenFailure>> {
      const bound = await server.listen(path);
      if (bound.ok && programs !== undefined) {
        try {
          prepared = runtime.hold(await programs.prepare(path));
        } catch (error) {
          await server.close();
          return err({ reason: String(error) });
        }
      }
      return bound;
    },
    startPrograms(): void {
      if (prepared !== undefined) {
        runtime.hold(prepared.start());
      }
    },
    refuseVerbs(): void {
      runtime.dispose();
      server.refuseVerbs();
    },
    closeAdmission(): void {
      runtime.dispose();
      for (const extension of extensions) {
        extension.shutdown?.();
      }
      server.closeAdmission();
    },
  };
}
