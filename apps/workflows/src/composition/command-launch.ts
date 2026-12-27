import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";

/** Wait for durable binding, not for the interactive session to end. */
export async function launchTerminal(
  ctx: {
    rows: Endpoints;
    journal: ReturnType<typeof reactions>;
    openings: Map<string, PromiseWithResolvers<void>>;
  },
  row: Lifetime,
  { resume }: { resume(): Promise<unknown> },
): Promise<unknown> {
  const { run: id } = row;
  if (!(row.live || row.settled)) {
    const opening = ctx.openings.get(id) ?? Promise.withResolvers<void>();
    ctx.openings.set(id, opening);
    const completion = resume();
    try {
      await Promise.race([opening.promise, completion]);
    } finally {
      ctx.openings.delete(id);
    }
  }
  const latest = ctx.rows.read(id);
  if (!latest?.live || latest.fault !== undefined) {
    throw new Error(latest?.fault ?? "The terminal was not admitted");
  }
  return { id, seat: id, kind: "terminal", cut: ctx.journal.read(id).cut };
}
