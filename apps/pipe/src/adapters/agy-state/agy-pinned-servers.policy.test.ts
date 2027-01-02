import { expect, test } from "bun:test";
import { bytes, field, varint } from "./_agy-pinned-store-scene.ts";
import { unpinnedBridgeServersOf } from "./agy-pinned-servers.policy.ts";

/*
 * A conversation `agy` created while a launcher handed it Desktop's servers over ACP keeps them in its own metadata,
 * each at that launcher's dead loopback bridge and declared to the model up front, where `agy`'s tool budget drops
 * most of their tools. Taking those entries out of the conversation's metadata lets the same conversation resume
 * with the session's MCP folder in their place. This protects which entries go, which stay, and that metadata in any
 * shape the policy does not recognise is refused untouched.
 */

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
/** Each pinned server stands in both of the places `agy` keeps them. */
const PLACES = 2;

function varintField(number: number, value: number): number[] {
  return [...varint(number * TAG_SHIFT), ...varint(value)];
}

/** An `McpServerSpec` as `agy` stores a server handed over ACP: name, URL, bearer header, eager, no SSE. */
function bridgeSpec(name: string, port: number, path = encodeURIComponent(name)): Uint8Array {
  return bytes(
    field(SPEC.name, name),
    field(SPEC.url, `http://127.0.0.1:${port}/mcp/${path}`),
    field(SPEC.headers, bytes(field(HEADER.key, "Authorization"), field(HEADER.value, "Bearer pinned"))),
    varintField(SPEC.forceAllToolsEager, ON),
    varintField(SPEC.noStandaloneSse, ON),
  );
}

function stdioSpec(name: string): Uint8Array {
  return bytes(
    field(SPEC.name, name),
    field(SPEC.command, "bun"),
    field(SPEC.args, "server.ts"),
    varintField(SPEC.forceAllToolsEager, ON),
  );
}

function remoteSpec(name: string, url: string): Uint8Array {
  return bytes(field(SPEC.name, name), field(SPEC.url, url), varintField(SPEC.forceAllToolsEager, ON));
}

/** The servers block (`…1.57`) holding a list (`3`) of specs, beside a sibling field `agy` also keeps there. */
function serversBlock(specs: readonly Uint8Array[]): Uint8Array {
  const list = bytes(...specs.map((spec) => field(LIST_SPEC, spec)));
  return bytes(field(1, "kept"), field(BLOCK_LIST, list));
}

/** The run configuration `agy` keeps servers in: the servers block, with a sibling field beside it. */
function configWith(specs: readonly Uint8Array[]): Uint8Array {
  return bytes(field(1, bytes(field(SERVERS_BLOCK, serversBlock(specs)), varintField(2, ON))));
}

/** A conversation's `trajectory_metadata_blob` with the servers at both places `agy` keeps them (`4.7.11`, `10.11`). */
function trajectoryMetadata(specs: readonly Uint8Array[]): Uint8Array {
  const config = configWith(specs);
  const atCreation = bytes(field(TRAJECTORY.creationRun, bytes(field(TRAJECTORY.config, config))));
  const current = bytes(field(TRAJECTORY.config, config), field(TRAJECTORY.workspace, "file:///workspace"));
  return bytes(
    field(TRAJECTORY.id, "trajectory-id"),
    field(TRAJECTORY.creation, atCreation),
    field(TRAJECTORY.current, current),
  );
}

const PINNED = [
  bridgeSpec("ccd_turn", PORT),
  bridgeSpec("Claude_Browser", PORT, encodeURIComponent("Claude Browser")),
];

test("only a matching bridge is removed; local, remote and stdio servers stay in order", () => {
  const stdio = stdioSpec("campaign");
  const remote = remoteSpec("docs", "https://mcp.example.test/docs");
  const local = remoteSpec("local", `http://127.0.0.1:${PORT}/mcp/other`);
  expect(unpinnedBridgeServersOf(trajectoryMetadata([local]))).toEqual({ kind: "clean" });
  const own = [stdio, local, remote];
  const result = unpinnedBridgeServersOf(trajectoryMetadata([stdio, ...PINNED, local, remote]));
  expect(result).toEqual({
    kind: "unpinned",
    removed: PINNED.length * PLACES,
    metadata: trajectoryMetadata(own),
  });
});

test("a server whose name or URL is written twice is judged by the last, the one agy reads", () => {
  const ownLast = bytes(
    field(SPEC.name, "local"),
    field(SPEC.url, `http://127.0.0.1:${PORT}/mcp/local`),
    field(SPEC.url, "https://mcp.example.test/local"),
  );
  const bridgeLast = bytes(
    field(SPEC.name, "other"),
    field(SPEC.url, `http://127.0.0.1:${PORT}/mcp/ccd_turn`),
    field(SPEC.name, "ccd_turn"),
  );
  expect(unpinnedBridgeServersOf(trajectoryMetadata([ownLast, bridgeLast]))).toEqual({
    kind: "unpinned",
    removed: PLACES,
    metadata: trajectoryMetadata([ownLast]),
  });
});

test("unrecognized metadata and misplaced bridge addresses are refused rather than guessed at", () => {
  expect(unpinnedBridgeServersOf(Uint8Array.from(field(1, "x").slice(0, LENGTH_DELIMITED)))).toMatchObject({
    kind: "refused",
  });
  const stray = bytes(
    field(TRAJECTORY.id, "trajectory-id"),
    field(ELSEWHERE, bytes(field(2, bridgeSpec("ccd_turn", PORT)))),
  );
  expect(unpinnedBridgeServersOf(stray)).toMatchObject({ kind: "refused" });
});
