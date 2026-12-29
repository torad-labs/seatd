import { ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { PipeAsk, PipeInputs, PipeLineOut } from "./seat-pipe-input.types.ts";

/** A launcher's ask, for a test that reads only the line it is answered with. */
export async function takeLine(
  inputs: Pick<PipeInputs, "takeInput">,
  asked: PipeAsk & { readonly seat: SeatName },
): Promise<Result<PipeLineOut | undefined, string>> {
  const { seat, ...ask } = asked;
  const taken = await inputs.takeInput(seat, ask);
  if (!taken.ok) {
    return taken;
  }
  return ok(taken.value.next);
}
