# Pipe adapter contracts

These are the Step 7a components of [pipes and workflows](./pipes-and-workflows.md).
The current launcher, Desktop translators and daemon profiles have not switched to this path.

Open one adapter for one pipe source. Initialize its driver with the committed positive generation.
Serialize actions and output in source order. Give the driver only authenticated, authorized actions.
The ledger owns admission, durability, capability checks and retries. The adapter checks the live
generation, declared payload and native target. For Claude, pass the controlling principal at open.

Send each ordered string in a driver result's `input` to the indicated generation, with its newline.
Dispatch means handoff to this writer. It does not establish a successful write or entry. On failure
retain the uncertainty and retire the generation. A successful interrupt response still needs evidence
of a stopped turn. Send decoded program text chunks to `driver.receive` for a driving connection or to
`observer.observe` for read-only collection. They share a parser, so give a chunk to only one of them.
Mark a last unterminated line with `isFinal`. Keep the retirement facts returned by `replace` before
recording facts from the new generation. Close the driver on every exit, including errors.
If a line handler throws, the driver closes permanently. Discard the failed batch and open a new
adapter before processing more input.

Each fact has an id unique within the source, causal parent fact ids, generation, catalog revision,
name, evidence and object payload. Journal ordering and source identity belong to the enclosing stream.
Check the catalog using `isAdapterCatalog`, check individual facts using `isCatalogFact`, then run
`verifyInterfaceConformance(facts, catalog.interfaces)` on the complete ordered recording. Include a
case for each claimed core interface. Core names and payloads are in
[CorePayloads](../packages/protocol/src/pipe-interfaces.types.ts).
A failure identifies the first bad index (length at EOF), reason and offending prefix. Domain names
such as `torad/experiment@1` appear in `unchecked` for their publisher's own behavioral verifier.

## Selecting a profile

`watchAdapterProfile` takes a synchronous reader of one resolved JSON profile and a rejection callback.
It reads at subscription and again on SIGHUP. Close the subscription to remove its listener. A changed
definition needs a new catalog revision. Existing instances keep their parser and revision. A missing or
null `pipeAdapter` opens nothing. Use `"claude-stream"` for native stream JSON with user echoes enabled,
`"acp"` for ACP JSON-RPC agents, or `"codex"` for Codex app-server agents.
An input UUID echo or an identified result binds entry. Without either, a write alone remains unconfirmed.
The adapter retains early reply text until ownership is known. An ambiguous success ends as
`incomplete`. Native prompt IDs must be unique within a generation because cancellation names only the ID.
Use `{"kind":"jsonl","field":"event","catalog":...}` to select a named object by one top-level field.

For a line-oriented test runner, this is a complete profile value.

```json
{
  "pipeAdapter": {
    "kind": "declarative",
    "framing": "line",
    "catalog": {
      "adapter": "tests",
      "revision": "1",
      "interfaces": ["progress@1"],
      "evidenceKinds": ["process"],
      "facts": {"progress": {"type": "object", "required": ["metric", "value"]}},
      "actions": {"run": {"type": "object", "required": ["suite"]}}
    },
    "rules": [
      {"regex": "^(\\d+) pass", "name": "progress", "evidence": "process", "payload": {"metric": "pass", "value": "{number:1}"}},
      {"regex": "^(\\d+) fail", "name": "progress", "evidence": "process", "payload": {"metric": "fail", "value": "{number:1}"}}
    ],
    "templates": {"run": {"suite": "{suite}"}}
  }
}
```

With `"framing":"jsonl"`, replace a regex with a field match such as `"match":{"job.state":"done"}`.
A whole string such as `"{job.step}"` selects a value, preserving its JSON type. Line captures use
numeric keys. A `number:` prefix converts a numeric string. Substitution never evaluates code. Action
templates produce one JSON value per line. Profiles and their regular expressions are operator-controlled.
Descriptors support JSON Schema object type, required names and property types, with optional descriptions.
Unsupported validation keywords are rejected.

## Executable protocol

Use `{"pipeAdapter":{"kind":"executable","argv":["/path/to/adapter","--option"]}}`. The external
process gets PATH and its argument vector. Choose a trusted program. It runs as the caller, with no
sandbox. Pass the launch abort signal to `open` to cancel an outstanding handshake.

The executable writes its catalog first, one UTF-8 JSON object per line. Every following request names
a monotonically increasing `sequence`, a `generation` and one `kind`.

- `initialize` or `replace` selects the generation on acceptance. An accepted `replace` may return facts
  from the retiring generation before any facts from the new one. All other replies use the request generation.
- `action` carries an `action` with id, actor, generation, name and payload.
- `output` carries a string `chunk` and boolean `isFinal`.

Return exactly one object per request with the same `sequence`, a `facts` array, an `input` array of
newline-terminated program lines, and `outcome` of `accepted`, `entered`, `applied`, `uncertain` or
`refused`. Refusal requires a reason and empty input. Read-only observation accepts facts alone.
The host rejects malformed replies and reaps the process. See [the test executable](../apps/pipe/src/adapters-v2/_stdio-peer.adapter.ts).
