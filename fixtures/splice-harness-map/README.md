# Splice's Desktop harness map, version 1

`desktop-harnesses.v1.json` is the file Splice writes at `<splice state>/desktop-harnesses.json`, byte for byte as
Splice writes it (at commit `ec139c6d1`), for one install. seatd reads it as the source of
a Claude Desktop pipe seat's model switches (`docs/harness-profiles.md`, "Pipe integrations"). It is the fixture
seatd and Splice share for that file: a change to what Splice writes
changes these bytes, and seatd's tests read them as they are.

## How the bytes were derived

No Splice that writes the file was installed on the machine it was made on, so the bytes were worked out by hand from
Splice's source, on November 24, 2026:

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
