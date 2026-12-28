# Splice's Desktop harness map, version 1

`desktop-harnesses.v1.json` is the file Splice writes at `<splice state>/desktop-harnesses.json`, byte for byte as
Splice writes it, for one install. Splice keeps the same bytes at
`app/src/test/resources/contracts/desktop-harnesses.v1.json` and checks them against its writer; this copy is that
file (SHA-256 `276c80737a7b8e475f9e2ada0d46eae04747771e2e1e172935a6649ba6fb6e2d`, taken on December 28, 2026). seatd reads it as the source of
a Claude Desktop pipe seat's model switches (`docs/harness-profiles.md`, "Pipe integrations"). It is the fixture
seatd and Splice share for that file: a change to what Splice writes
changes these bytes, and seatd's tests read them as they are.

## How the bytes were made

Splice's compiled `DesktopHarnesses.save` wrote them. An earlier copy here was worked out by hand from Splice's
source on November 24, 2026, and went stale without a failing test: it still said `agy` was started through
`splice desktop acp` after Claude Desktop's Code sessions had moved to seatd's own `agy` adapter. Take new bytes
from Splice's contract file, never by hand. What the file holds:

- The whole body is `DesktopHarnesses.document(states)`: `version`, `default_harness`, `harnesses`, `families`,
  `switches`, in that order (`app/src/main/kotlin/splice/app/desktop/harness/DesktopHarnesses.kt`).
- The text is `DesktopHarnessFile.render`: kotlinx.serialization's `Json { prettyPrint = true }`, which indents by four
  spaces and writes `"key": value`, then one `\n` (`DesktopHarnessFile.kt`).
- `harnesses` is every `DesktopHarness` in its declared order, each `id`, `name`, `description` as the enum spells them
  (`DesktopHarness.kt`).
- `families` is every `HarnessFamily` in its declared order, resolved for an install whose splice.toml sets no
  `[daemon] antigravity` and whose person chose Codex CLI for GPT models in the console: `openai` on `codex`, enabled,
  `set_by` `console`; `antigravity` on `antigravity`, enabled, `set_by` `default`.
- `switches` is `DesktopHarnesses.switches` for a splice.toml with two providers, in this order: `codex` (ChatGPT
  OAuth, so `ProviderFamilyRule` gives family `openai`, which the `openai` family claims) and `xai` (family `xai`, which
  no family claims). Each provider gives its canonical prefix `claude-<key>--` and `ClientModelNames.prefixOf` of it:
  `claude-codex--` and `claude-oai--` (Codex's name read as `oai`), and `claude-xai--` once (the two are the same, and
  `distinctBy(prefix)` keeps one). Last is Antigravity's own `claude-antigravity--`, its family's choice.
