# seatd architecture

seatd keeps a program running independently of the terminal or agent that launched it. A
**seat** is a running program and the identity clients use to inspect or control it.
A terminal seat has a PTY and a modeled screen; a pipe seat is driven over its caller's pipes
and has no screen.

## What runs where

```mermaid
flowchart LR
    CLI["Terminal / CLI"]
    Agent["Agent / API client"]
    Browser["Browser"] <-->|HTTP and WebSocket| Web["seatd-web"]
    CLI <-->|Unix socket: wire protocol 1| Daemon["seatd-daemon"]
    Agent <-->|Unix socket: wire protocol 1| Daemon
    Web <-->|Unix socket: wire protocol 1| Daemon
    Daemon <-->|holder.sock| Holder["seatd-holder"]
    Holder <-->|PTY input and output| TUI["Terminal program"]
    Daemon <-->|C ABI via bun:ffi| Screen["rio-vt screen engine"]
    Daemon --> SQLite[("SQLite")]
    Caller["Pipe caller"] -->|stdin| Pipe["seatd-pipe"]
    Pipe -->|stdin plus seat lines| Child["Pipe program"]
    Child -->|stdout and stderr inherited| Caller
    Pipe <-->|Unix socket: wire protocol 1| Daemon
```

- **`seatd-daemon`** authenticates local clients on `seatd.sock`, dispatches verbs, and owns
  seat metadata, screen state, messaging and subscriptions. Durable state such as declarations
  lives in SQLite. The daemon feeds terminal output to rio-vt to make screen reads, styled
  captures and change notifications available even when nobody is attached. It delegates
  process observations and transcript reads to `--seat-reader` child processes so slow reads
  don't block the daemon.
- **`seatd-holder`** owns the PTYs and terminal children. It forwards bytes and keeps bounded
  replay so a new daemon can take over. It does not emulate a terminal or implement client
  verbs. Restarting the daemon does not end held terminals; restarting the holder does.
  With `SEATD_TERMINAL_HOLDER=off`, the daemon owns the PTYs and restarting it ends those seats.
- **`seatd-web`** is a separate gateway. Browsers connect to it over HTTP and WebSocket; it
  talks to the daemon using the token for the browser session's assigned role, without exposing
  the daemon socket on the network. Local invitation and revoke commands use `web.sock`.
- **`seatd-pipe`** connects to `seatd.sock` as a wire-protocol-1 client. For a registered seat,
  it gets the launch plan with `pipeSpawn`, relays caller input and seatd's `pipeInput` lines
  to the child's stdin pipe, and reports its PID and exit with `pipeReport`. Normally the child
  inherits stdout and stderr directly. When Claude Desktop launched the wrapper
  (`CLAUDE_CODE_HOST_SESSION_ID` set), it relays stdout instead so it can add its own
  stream-JSON events. The wrapper can re-register a live child after daemon restart.
  No holder or screen parser is involved.

[Harness profiles](harness-profiles.md) provide program-specific behavior as data, not code.
See the [CLI reference](cli-reference.md) for the commands that operate on seats.

### Antigravity MCP tool budget

In ACP mode, the loopback bridge declares the Desktop SDK tools selected by its share and
exposes a compact `call_tool` for the rest. To use the same budget for a Desktop external
Streamable HTTP server with static authentication headers, name it in the file passed to
`--acp-mcp-share`:

```json
{ "servers": { "my-http-server": { "bridgeHttp": true, "eager": [] } } }
```

The pipe keeps the server name, exposes only the local bearer to agy, and sends the
configured upstream headers only to that upstream. The tool reference is delivered in
MCP initialization instructions; the dispatcher forwards calls to that same server.
Leave the opt-in off for servers needing interactive OAuth, raw stdio or legacy SSE.
Native agy registrations are left alone and can still take precedence over Desktop servers
of the same name.

An ACP launcher can supply its own server registrations with `--mcp-config /absolute/plan.json`.
The file contains a standard `{"mcpServers": {...}}` map, must be owner-only and cannot be a symbolic
link. The pipe reads it once per launch, preserving the existing inline form; credentials do not
belong on argv. Desktop and native registrations retain precedence. A rotated credential takes
effect on relaunch.

## Workspace layout

| Path | Role |
| --- | --- |
| `apps/cli/` | Builds `seat` (launch), `seatd` (control), `seatd-attach` and `seatd-send`. |
| `apps/pipe/` | Builds `seatd-pipe`: the pipe-seat launcher and its ACP and Codex translators. |
| `apps/feature-daemon/` | Builds `seatd-daemon`: the Unix socket endpoint, verb dispatch, and seat features. |
| `apps/terminal-holder/` | Builds `seatd-holder`: PTY ownership, child lifetimes, and output replay. |
| `apps/web/` | Builds `seatd-web`: browser gateway and static xterm frontend. |
| `packages/client/` | Bun/TypeScript client for wire protocol 1. |
| `packages/holder-protocol/` | Frames and messages for the private daemon-to-holder socket. |
| `packages/host/` | Host contracts and Linux/macOS adapters for host and process facts, containment membership, socket leases, and service readiness and watchdogs; also signal-number tables. |
| `packages/pipe-plan/` | Pure model-switch plan shared by the daemon and `seatd-pipe`. |
| `packages/protocol/` | Client wire framing, verbs, error codes, capabilities and seatd root resolution. |
| `packages/screen-engine/` | TypeScript bindings and the Rust rio-vt library for parsing and rendering terminal screens. |
| `packaging/` | systemd units and launchd plists copied by `bun run build` on the relevant platform. |
| `scripts/` | Build, project checks, the parity runner and the pre-commit hook. |
| `ast-grep/` | Structural lint rules. |
| `fixtures/` | Recorded screens and test data, including frozen tmux parity fixtures. |

## Ports and adapters

The feature daemon is a modular monolith with hexagonal boundaries. Start in
`apps/feature-daemon/src/`:

- `server/` handles framing, connections and dispatch.
- `features/<feature>/` holds domain rules, ports, services and `*.handler.ts` files
  (mostly `*-verbs.handler.ts`). Handlers turn requests into use cases and results into
  replies. Services use ports to access operations such as launching a process or storing
  a seat. Features do not import one another; the composition root connects them.
- `kernel/` holds small shared types and contracts that don't depend on features.
- `adapters/` contains concrete implementations grouped by technology: Unix sockets, terminal
  holder, SQLite, files, clocks, and platform services. Runtime I/O sits at the boundary.
- `composition/` chooses and wires the implementations. Factories receive their dependencies
  as parameters; there is no dependency injection container.

For example, when a spawn arrives, the seat handler calls the seat service. Its lifecycle
machine decides the transition; the service carries out the effects through ports. The
composition root supplies a launcher backed by the holder in production and can supply a
controlled PTY implementation in tests.

| Suffix | Use |
| --- | --- |
| `.types.ts` | Domain values and types. |
| `.policy.ts`, `.machine.ts` | Pure decisions and state transitions, respectively. |
| `.port.ts`, `.repository.ts` | Interfaces for an external operation or stored state. |
| `.service.ts`, `.handler.ts` | Application use cases and delivery entry points. |
| `.adapter.ts`, `.memory.ts`, `.sqlite.ts` | Technology, in-memory and SQLite implementations of ports. |
| `.contract.ts` | Reusable test suite for implementations of a port. |
| `.test.ts`, `.integration.test.ts`, `.e2e.test.ts` | Unit, real adapter and whole-system tests. |

A filename such as `main.ts` needs no role suffix. Leading `_` marks test helpers,
which production code must not import. The names `index`, `utils`, `helpers`, `common`,
`misc` and `shared` are banned.

## State machines

In the daemon, machines take a state and an event and return the next state plus explicit effects. They
do not read the clock, open files or signal processes; services execute effects through
ports and turn their results into events. Transition tables make the ordinary and failure
paths testable without spinning up an operating system service.

| Machine | What it decides |
| --- | --- |
| Seat lifecycle | Goes from `absent` through `spawning` to `live`, or directly to `live` when adopting a held terminal. Handles stops (`killing`) and exits awaiting scope cleanup (`exitedAwaitingScope`). A `settled` or `stuck` seat can become `removed`; `stuck` means scope cleanup failed. |
| Daemon lifecycle | Takes the lease, binds the socket and recovers state before reporting readiness. Handles quiescing, draining, shutdown and crashes. |
| Connection | Handles token authentication, requests, observer streaming, limits and closing the socket. |
| Attach token | Tracks an attach token's validity and one-time redemption for its seat. |
| Closed-loop submit and turn entry | Decide when the terminal is ready to take input and how to observe, submit or refuse a typed turn. |
| Message delivery | Tracks the progress and outcome of a queued message. |

## Wire protocol 1 at a glance

The client socket carries UTF-8 JSON, prefixed with a 4-byte big-endian body length. Frame
bodies are limited to 256 KiB. The first frame presents a token. The daemon's hello reports
protocol version `1`, available capabilities and supported write encodings. Check capabilities
before using optional verbs or options.

A request names a verb and its arguments. Replies arrive in request order; observer events
can appear between them. When the connection's verb queue is full, later requests receive
an ordered refusal and can be retried after outstanding replies; sustained overload is still
bounded. Socket permissions control access to the endpoint, and a minted
attach token is limited to its own seat. The holder has a separate protocol, not a public
client endpoint. See [Wire protocol 1](agent-integration.md#3-wire-protocol-1) for the
handshake, framing, examples and typed client.

## Bun and the native screen engine

The TypeScript runtime is Bun. seatd uses Bun's terminal API for PTYs, `Bun.listen` and
`Bun.connect` for sockets, and `bun:sqlite` for persistence. There is no Node binary or
React runtime. Apps and packages use no external npm dependencies at runtime except in the
browser frontend, which bundles xterm and its fit addon as static assets. Run JavaScript development tools
through `bun --bun x --no-install <tool>` or `bun run <script>`.

`packages/screen-engine/native/` builds a Rust `cdylib` around rio-vt. Bun calls its flat
C ABI through `bun:ffi`: an opaque screen handle, integers and caller-owned byte buffers,
not Rust structs by value or callbacks. The daemon uses it to maintain the screen model;
the CLI's native workspace viewer also uses it to render panes. The holder does not load it.

`bun run build-native` runs a release Cargo build and produces
`packages/screen-engine/native/target/release/libseatd_screen.so` on Linux or
`libseatd_screen.dylib` on macOS. Source runs look there. `bun run build` also builds the
library when needed and stages it next to the compiled executables. Keep the library next
to the installed executable that loads it; for the daemon, `SEATD_SCREEN_ENGINE_LIBRARY`
can explicitly name another path.

## Developing and testing

From the repository root, install the pinned dependencies, build the native library and
run the daemon from source:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build-native
bun apps/feature-daemon/src/main.ts
```

Set `SEATD_ROOT` to a separate absolute directory if you already have a running instance.
An unmanaged source daemon normally starts a detached holder if none answers; that holder
outlives the daemon. See [Getting started](getting-started.md) for platform prerequisites
and the compiled install.

Tests assert observable behavior, not which internal functions were called. `.memory.ts`
files are real implementations of their ports, also usable for non-durable state in
production. Don't mock seatd code: use fakes only at edges such as the PTY, systemd, clock
and socket. Unit tests do not use real I/O; use integration or end-to-end tests for that.
Contract suites exercise the same port against its implementations. The parity corpus runs
frozen terminal cases through the real screen engine.

| Tool | Responsibility |
| --- | --- |
| Biome | Formatting and linting. |
| knip | Unused files, exports and dependencies. |
| dependency-cruiser | Import rules and layer boundaries. |
| ast-grep | Structural rules, including file suffixes and naming conventions. |
| TypeScript | Type checking. |

Install the pre-commit hook with `ln -sf ../../scripts/pre-commit.sh .git/hooks/pre-commit`.
It runs Biome and ast-grep on staged files. Run `bun test <paths>` for the tests relevant
to your change and open a pull request. `bun run check` runs the tools, native build,
test suite and parity corpus. Running the full Linux suite requires a systemd user manager.
