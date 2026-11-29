# Codex CLI 0.169.0 screen corpus

These are byte-preserved captures from a fresh synthetic Codex session built
for this corpus; capture-metadata.json records their provenance, geometry and
observed states.

The captures were made from that synthetic session, with an isolated
HOME/CODEX_HOME/workspace and a loopback-only Responses fixture server. No
existing conversation, credential or config was recorded. The approval was
captured without answering it; its synthetic command was not approved. The
question was cancelled, not answered.

| Frame | Expected verdict |
| --- | --- |
| initial.ansi | prompt |
| initial.txt | unknown (styling lost) |
| completed.ansi | prompt, after a completed synthetic model turn |
| completed.txt | unknown (styling lost) |
| working | working |
| question | question |
| approval | approval |
| menu | menu |
| typed | unknown |
| typed-placeholder | unknown |

The additional completed-turn capture was made with the same isolation and
Codex version; `completed.provenance.json` records it.
Its loopback model emitted one complete synthetic assistant reply, with no tool call
or approval. The rendered `Worked for` line provides observed post-turn rest context.

Each capture has both ANSI and plain forms. The literal typed placeholder and
the empty composer's placeholder have identical plain words: only the dim SGR
evidence establishes emptiness. Never infer permission from plain placeholder
words. Unsubmitted whitespace is also not evidence of an empty composer.

The public-command e2e suite generates labelled synthetic derivatives for
truncation, malformed escapes, hidden controls, conflicting dialogs and quoted
history. These derivatives are not alleged actual CLI captures.
