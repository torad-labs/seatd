import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { digest } from "./_curriculum-evidence.ts";
import type { Frame } from "./_curriculum-world.ts";

const DISCONNECTED = /disconnect|ECONNRESET|connection reset|closed|ended|workflow request aborted/iu;
const RECOVERY_MS = 120_000;

class Interruption {
  private readonly applied = Promise.withResolvers<Frame>();
  private readonly release = Promise.withResolvers<void>();
  private readonly operations: string[] = [];
  private readonly round: number;
  private count = 0;

  constructor(round: number) {
    this.round = round;
  }

  async intercept(request: Request, fetch: (request: Request) => Promise<Response>): Promise<Response> {
    if (new URL(request.url).pathname !== "/bench") {
      return fetch(request);
    }
    const frame: Frame = await request.clone().json();
    const response = await fetch(request);
    if (frame.name === "apply") {
      this.operations.push(frame.id);
      this.count += 1;
      if (this.count === this.round) {
        this.applied.resolve(frame);
        await this.release.promise;
      }
    }
    return response;
  }

  async interrupt(
    store: WorkflowStore,
    id: string,
    pending: Promise<unknown>,
    restart: () => Promise<PlainDaemon>,
  ): Promise<void> {
    try {
      const applied = await Promise.race([
        this.applied.promise,
        pending.then((): never => {
          throw new Error("Parent closed before child application");
        }),
      ]);
      const journal = reactions(store);
      const parent = journal.read(id).cut;
      const original = new Links(store).list(id).find((attachment) => attachment.state === "running");
      if (!original || parent.phase !== "sent" || parent.request?.operation !== original.trigger) {
        throw new Error("No outstanding parent attachment");
      }
      const { child } = original;
      const { cut } = journal.read(child);
      const live = new Endpoints(store).read(child)?.live;
      if (
        !live ||
        cut.phase !== "sent" ||
        cut.request?.action !== "apply" ||
        digest([child, cut.request.operation]) !== applied.id
      ) {
        throw new Error("Missing applied child identity");
      }
      const lost = pending.then(
        (): never => {
          throw new Error("Writer accepted a withheld receipt");
        },
        (reason: unknown) => {
          if (!DISCONNECTED.test(String(reason))) {
            throw reason;
          }
        },
      );
      const daemon = await restart();
      await lost;
      this.release.resolve();
      await daemon.host.programs.recover({ id }, { timeoutMs: RECOVERY_MS });
      const after = new Endpoints(store).read(child);
      const link = new Links(store).parent(child);
      const returns = journal
        .history(id)
        .entries.filter(({ input }) => input.kind === "receipt" && input.receipt.application === child);
      if (
        link?.state !== "returned" ||
        original.trigger !== link.trigger ||
        link.digest !== original.digest ||
        !after?.settled ||
        after.live?.source !== live.source ||
        returns.length !== 1 ||
        this.operations.filter((key) => key === applied.id).length !== 1
      ) {
        throw new Error("Interrupted child was replaced, repeated or not returned exactly once");
      }
    } finally {
      this.release.resolve();
    }
  }
}

export { Interruption };
