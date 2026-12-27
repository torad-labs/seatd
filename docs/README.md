# Seatd technical reference

Seatd is a three-layer program platform — **Layer 0** process, terminal, stream and sandbox supervision (`seatd-daemon`, `seatd-holder`, `seatd-pipe`, `@seatd/host`, `@seatd/screen-engine`), **Layer 1** domain-agnostic reactive program coordination (`@seatd/program`, `apps/programs`, `@seatd/client`), and **Layer 2** open domain libraries (`@seatd/gym`, `@seatd/signals`, `@seatd/pipe-adapter`, and domain extensions).

For a complete architectural and contributor manual on building multi-stage systems and extending Seatd, start with [**Developing on and extending Seatd**](development.md). For a guided walkthrough, open the [repository wiki](../wiki/Home.md), scan the [glossary](glossary.md), [run Dispatch](../wiki/Dispatch.md), or open the offline [handbook](handbook.html) locally.

## Choose a starting point

| Starting point | Needs | Read next |
| --- | --- | --- |
| Build multi-stage pipelines or extend Layer 0 / Layer 1 / Layer 2 | Seatd workspace or SDK packages | [Developing on and extending Seatd](development.md), [Extending Seatd](../wiki/Extending-Seatd.md), [Architecture](architecture.md) |
| Compile and rehearse a reactive program | Matching CLI, trusted source, optional independent objective | [Language](../wiki/Language.md), [Program SDK](program-sdk.md), [examples](../examples/workflows/portable/README.md) |
| Compose capabilities, confinement and Layer-2 packages | `caps`/`cluster`, `isolate` (`bwrap`/`sandbox-exec`), `@seatd/signals`, `@seatd/gym` | [Gym and evaluation](../wiki/Gym-and-Evaluation.md), [Signals and credit](../wiki/Signals-and-Credit.md), [Portable programs](../wiki/Portability.md), [Security policy](../SECURITY.md) |
| Replay offline | Matching compiled plan and history | [First run](../wiki/First-Run.md), [recovery](../wiki/Operations.md) |
| Serve programs | Daemon, private root, current credentials | [Program runtime](deployment.md#program-runtime), [managed lab](../wiki/Managed-Lab.md) |
| Keep an interactive program running | Daemon and, for restart continuity, independent holder | [Setup](getting-started.md), [terminal controls](../wiki/CLI-Cheat-Sheet.md) |

## Integrate an executable

- [Client entry points](agent-integration.md): CLI JSON, TypeScript client and wire protocol 1.
- [Harness profiles](harness-profiles.md): teach Seatd about a specific terminal without loading runtime code.
- [Pipe Events](pipe-events.md): observe a program without competing for its output.
- [Pipe Stream](pipe-stream.md) and [interaction identity](pipe-interaction-identity.md): correlate stream records, input and replies.
- [Pipe drivers](pipe-drivers.md), [Desktop pipe bridge](desktop-pipe-bridge.md), [action socket](../apps/pipe/src/actions/README.md) and [managed pipes](managed-pipes.md): turn requests into input and report evidence.
- [Pipes and programs](pipes-and-programs.md) is design context. Use the contracts above to determine what's shipped.

## Operate and extend

- [Developing on and extending Seatd](development.md) · [Glossary](glossary.md) · [Architecture](architecture.md) · [Contributing](../CONTRIBUTING.md)
- [CLI reference](cli-reference.md) · [Fleet assignments](cli-reference.md#fleet) · [Fleet reliability measurements](fleet-reliability.md)
- [Program operations](../wiki/Operations.md) · [Troubleshooting](../wiki/Troubleshooting.md) · [Restart and reboot](deployment.md#restart-crash-and-reboot-behavior) · [Security policy](../SECURITY.md)

## Maintain the handbook

Edit the Markdown pages under `wiki/`. Their order and groups come from [the sidebar](../wiki/_Sidebar.md). From the repository root run `sh docs/render-handbook.sh` with pinned Bun to rebuild both the offline handbook and the executable Dispatch example. The HTML outside the chapter markers contains the presentation and interaction code. Commit generated changes alongside the pages. No hosting or separate Wiki synchronization is required.
