import { inputOf, type onSession } from "./_pipe-clear-scene.ts";
import { until } from "./_pipe-scene.ts";

type Scene = Parameters<Parameters<typeof onSession>[1]>[0];

function control(id: string, subtype: string, extra: Record<string, string> = {}): string {
  return JSON.stringify({
    type: "control_request",
    ...Object.fromEntries([["request_id", id]]),
    request: { subtype, ...extra },
  });
}

/** The complete protocol prefix preceding the only reset, not a snapshot taken when the process started. */
async function beforeReset(scene: Scene): Promise<readonly string[]> {
  const isReset = (line: string): boolean => line.includes('"type":"conversation_reset"');
  await until(() => scene.seen().some(isReset), "Desktop received the reset");
  const lines = scene.seen();
  return lines.slice(0, lines.findIndex(isReset));
}

async function feedThrough(scene: Scene, translator: { feed(): void }, marker: string): Promise<void> {
  await until(() => inputOf(scene.first).includes(marker), "old program received the input");
  translator.feed();
}

export type { Scene };
export { beforeReset, control, feedThrough };
