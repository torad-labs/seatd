import type { RichWorld } from "./_rich-cli.ts";

const POLL_MS = 20;

/** Waits until the seat's screen shows `text`: a spawn answers before its program has printed anything. */
export async function untilScreenShows(
  world: RichWorld,
  shown: { readonly seat: string; readonly text: string },
): Promise<void> {
  while (!String((await world.json(["readScreen", shown.seat])).frame).includes(shown.text)) {
    await Bun.sleep(POLL_MS);
  }
}
