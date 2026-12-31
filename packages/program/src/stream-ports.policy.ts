import type { CheckObjective, EvidencePort, KeyedScopeSpec, StreamCapability } from "./program-data.types.ts";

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
  let { event } = port;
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

function checkMidRunStream(keyedScopes: readonly KeyedScopeSpec[], stream: StreamCapability): void {
  if (stream.scope !== undefined) {
    const targetScope = keyedScopes.find((candidate) => candidate.id === stream.scope);
    if (targetScope === undefined) {
      throw new Error(`${stream.id}: stream scope ${stream.scope} requires a declared keyed scope`);
    }
    for (const event of stream.events) {
      if (!targetScope.events.includes(event)) {
        throw new Error(`${stream.id}: declare stream event ${event} in keyed scope ${stream.scope}`);
      }
    }
    return;
  }
  for (const event of stream.events) {
    const matching = keyedScopes.filter((candidate) => candidate.events.includes(event));
    if (matching.length > 1) {
      throw new Error(`${stream.id}: ambiguous keyed scope for event ${event}; declare scope on cap.stream`);
    }
  }
  if (
    stream.keyField !== undefined &&
    !stream.events.some((event) => keyedScopes.some((candidate) => candidate.events.includes(event)))
  ) {
    throw new Error(`${stream.id}: keyField requires a matching keyed scope`);
  }
}

function checkStreamPorts(objective: CheckObjective): void {
  const streams = objective.caps?.filter((cap) => cap.kind === "daemon-stream") ?? [];
  for (const port of objective.requires ?? []) {
    checkPort(streams, port);
  }
  const keyedScopes = (objective.scopes ?? []).filter((entry) => entry.kind === "keyed");
  for (const stream of streams) {
    checkMidRunStream(keyedScopes, stream);
  }
}

export { checkStreamPorts };
