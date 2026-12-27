import type { CheckObjective, EvidencePort, StreamCapability } from "./program-data.types.ts";

function checkPort(streams: readonly StreamCapability[], port: EvidencePort): void {
  const direct = streams.find((candidate) => candidate.id === port.producer);
  const sources = streams.filter((candidate) => candidate.source === port.producer);
  if (!direct && sources.length > 1) {
    throw new Error(`${port.id}: ambiguous stream producer; name the capability`);
  }
  const stream = direct ?? sources[0];
  if (!stream) {
    if (port.event !== undefined) {
      throw new Error(`${port.id}: event requires a declared stream`);
    }
    return;
  }
  let event = port.event;
  if (event === undefined) {
    event = port.id;
    if (stream.events.length === 1) {
      [event] = stream.events;
    }
  }
  if (event === undefined || event === "" || !stream.events.includes(event)) {
    throw new Error(`${port.id}: declare a matching event for stream ${stream.id}`);
  }
}

function checkStreamPorts(objective: CheckObjective): void {
  const streams = objective.caps?.filter((cap) => cap.kind === "daemon-stream") ?? [];
  for (const port of objective.requires ?? []) {
    checkPort(streams, port);
  }
}

export { checkStreamPorts };
