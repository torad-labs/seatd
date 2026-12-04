import { expect, test } from "bun:test";
import { unpinnedBridgeServersOf } from "./agy-pinned-servers.policy.ts";

/*
 * A conversation `agy` created while a launcher handed it Desktop's servers over ACP keeps them in its own metadata,
 * each at that launcher's dead loopback bridge and declared to the model up front, where `agy`'s tool budget drops
 * most of their tools. Taking those entries out of the conversation's metadata lets the same conversation resume
 * with the session's MCP folder in their place. This protects which entries go, which stay, and that metadata in any
 * shape the policy does not recognise is refused untouched.
 */

const encoder = new TextEncoder();
const SEVEN_BITS = 0x80;
const TAG_SHIFT = 8;
const LENGTH_DELIMITED = 2;
/** `McpServerSpec`'s fields, as agy 1.5.23 declares them. */
const SPEC = {
  name: 1,
  command: 2,
  args: 3,
  url: 6,
  headers: 9,
  forceAllToolsEager: 21,
  noStandaloneSse: 22,
};
const HEADER = { key: 1, value: 2 };
/** A server list keeps its specs in field 2; a servers block keeps the list in field 3, at field 57 of its parent. */
const LIST_SPEC = 2;
const BLOCK_LIST = 3;
const SERVERS_BLOCK = 57;
/** Where `agy` keeps the run configuration: at creation (`4.7.11`) and as it now stands (`10.11`). */
const TRAJECTORY = { id: 1, creation: 4, creationRun: 7, current: 10, config: 11, workspace: 12 };
/** A field no server is kept in. */
const ELSEWHERE = 5;
const ON = 1;
const PORT = 46_861;
const BRIDGE_SERVERS = 3;
/** Each pinned server stands in both of the places `agy` keeps them. */
const PLACES = 2;

function varint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  while (rest >= SEVEN_BITS) {
    out.push((rest % SEVEN_BITS) + SEVEN_BITS);
    rest = Math.floor(rest / SEVEN_BITS);
  }
  out.push(rest);
  return out;
}

function bytesField(field: number, value: Uint8Array | string): number[] {
  let bytes = value;
  if (typeof bytes === "string") {
    bytes = encoder.encode(bytes);
  }
  return [...varint(field * TAG_SHIFT + LENGTH_DELIMITED), ...varint(bytes.length), ...bytes];
}

function varintField(field: number, value: number): number[] {
  return [...varint(field * TAG_SHIFT), ...varint(value)];
}

function message(...fields: number[][]): Uint8Array {
  return Uint8Array.from(fields.flat());
}

/** An `McpServerSpec` as `agy` stores a server handed over ACP: name, URL, bearer header, eager, no SSE. */
function bridgeSpec(name: string, port: number, path = encodeURIComponent(name)): Uint8Array {
  return message(
    bytesField(SPEC.name, name),
    bytesField(SPEC.url, `http://127.0.0.1:${port}/mcp/${path}`),
    bytesField(
      SPEC.headers,
      message(bytesField(HEADER.key, "Authorization"), bytesField(HEADER.value, "Bearer pinned")),
    ),
    varintField(SPEC.forceAllToolsEager, ON),
    varintField(SPEC.noStandaloneSse, ON),
  );
}

function stdioSpec(name: string): Uint8Array {
  return message(
    bytesField(SPEC.name, name),
    bytesField(SPEC.command, "bun"),
    bytesField(SPEC.args, "server.ts"),
    varintField(SPEC.forceAllToolsEager, ON),
  );
}

function remoteSpec(name: string, url: string): Uint8Array {
  return message(
    bytesField(SPEC.name, name),
    bytesField(SPEC.url, url),
    varintField(SPEC.forceAllToolsEager, ON),
  );
}

/** The servers block (`…1.57`) holding a list (`3`) of specs, beside a sibling field `agy` also keeps there. */
function serversBlock(specs: readonly Uint8Array[]): Uint8Array {
  const list = message(...specs.map((spec) => bytesField(LIST_SPEC, spec)));
  return message(bytesField(1, "kept"), bytesField(BLOCK_LIST, list));
}

/** The run configuration `agy` keeps servers in: the servers block, with a sibling field beside it. */
function configWith(specs: readonly Uint8Array[]): Uint8Array {
  return message(bytesField(1, message(bytesField(SERVERS_BLOCK, serversBlock(specs)), varintField(2, ON))));
}

/** A conversation's `trajectory_metadata_blob` with the servers at both places `agy` keeps them (`4.7.11`, `10.11`). */
function trajectoryMetadata(specs: readonly Uint8Array[]): Uint8Array {
  const config = configWith(specs);
  const atCreation = message(
    bytesField(TRAJECTORY.creationRun, message(bytesField(TRAJECTORY.config, config))),
  );
  const current = message(
    bytesField(TRAJECTORY.config, config),
    bytesField(TRAJECTORY.workspace, "file:///workspace"),
  );
  return message(
    bytesField(TRAJECTORY.id, "trajectory-id"),
    bytesField(TRAJECTORY.creation, atCreation),
    bytesField(TRAJECTORY.current, current),
  );
}

const PINNED = [
  bridgeSpec("ccd_turn", PORT),
  bridgeSpec("Claude_Browser", PORT, encodeURIComponent("Claude Browser")),
];

test("a conversation holding a launcher's bridge servers comes back without them, all else as it was", () => {
  const result = unpinnedBridgeServersOf(trajectoryMetadata([...PINNED, bridgeSpec("visual", PORT)]));
  expect(result).toEqual({
    kind: "unpinned",
    removed: BRIDGE_SERVERS * PLACES,
    metadata: trajectoryMetadata([]),
  });
});

test("servers the launcher's bridge did not serve stay pinned, in their order", () => {
  const stdio = stdioSpec("campaign");
  const remote = remoteSpec("docs", "https://mcp.example.test/docs");
  const own = [stdio, remote];
  const result = unpinnedBridgeServersOf(trajectoryMetadata([stdio, ...PINNED, remote]));
  expect(result).toEqual({
    kind: "unpinned",
    removed: PINNED.length * PLACES,
    metadata: trajectoryMetadata(own),
  });
});

test("a loopback server whose path is not its own name is not a bridge's, and stays", () => {
  const local = remoteSpec("local", `http://127.0.0.1:${PORT}/mcp/other`);
  expect(unpinnedBridgeServersOf(trajectoryMetadata([local]))).toEqual({ kind: "clean" });
});

test("a server whose name or URL is written twice is judged by the last, the one agy reads", () => {
  const ownLast = message(
    bytesField(SPEC.name, "local"),
    bytesField(SPEC.url, `http://127.0.0.1:${PORT}/mcp/local`),
    bytesField(SPEC.url, "https://mcp.example.test/local"),
  );
  const bridgeLast = message(
    bytesField(SPEC.name, "other"),
    bytesField(SPEC.url, `http://127.0.0.1:${PORT}/mcp/ccd_turn`),
    bytesField(SPEC.name, "ccd_turn"),
  );
  expect(unpinnedBridgeServersOf(trajectoryMetadata([ownLast, bridgeLast]))).toEqual({
    kind: "unpinned",
    removed: PLACES,
    metadata: trajectoryMetadata([ownLast]),
  });
});

test("a conversation created holding no servers is left as it is", () => {
  expect(unpinnedBridgeServersOf(trajectoryMetadata([]))).toEqual({ kind: "clean" });
});

test("metadata that is not the protobuf agy writes is refused", () => {
  expect(
    unpinnedBridgeServersOf(Uint8Array.from(bytesField(1, "x").slice(0, LENGTH_DELIMITED))),
  ).toMatchObject({ kind: "refused" });
});

test("a bridge address anywhere but the two places agy keeps servers is refused, not guessed at", () => {
  const stray = message(
    bytesField(TRAJECTORY.id, "trajectory-id"),
    bytesField(ELSEWHERE, message(bytesField(2, bridgeSpec("ccd_turn", PORT)))),
  );
  expect(unpinnedBridgeServersOf(stray)).toMatchObject({ kind: "refused" });
});
