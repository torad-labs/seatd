import type { CheckObjective } from "./program-data.types.ts";

function checkStreamPorts(objective: CheckObjective): void {
  const streams = objective.caps?.filter((cap) => cap.kind === "daemon-stream") ?? [];
  for (const port of objective.requires ?? []) {
    const direct = streams.find((stream) => stream.id === port.producer);
    const sources = streams.filter((stream) => stream.source === port.producer);
    if (!direct && sources.length > 1)
      throw new Error(port.id + ": ambiguous stream producer; name the capability");
    const stream = direct ?? sources[0];
    if (!stream) {
      if (port.event !== undefined) throw new Error(port.id + ": event requires a declared stream");
      continue;
    }
    const event = port.event ?? (stream.events.length === 1 ? stream.events[0] : port.id);
    if (!event || !stream.events.includes(event))
      throw new Error(port.id + ": declare a matching event for stream " + stream.id);
  }
}

export { checkStreamPorts };
