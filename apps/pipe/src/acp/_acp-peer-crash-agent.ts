/**
 * A scripted agent: it opens `agy-1`; it takes a `session/resume` only for the id written in `own-session`, which is
 * how `agy` answers for a conversation of its own, and refuses every other. Its first prompt starts a foreground tool
 * and is never answered; it takes a steer; each of the two is written to `given`. Once `resumed` exists every prompt is
 * written to `prompts` and answered.
 */
function agentOf(root: string, session: { readonly agy: string; readonly toolId: string }): string {
  const update = JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: session.agy,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: session.toolId,
        title: "build",
        kind: "execute",
        status: "in_progress",
      },
    },
  });
  return [
    "#!/bin/sh",
    "prompts=0",
    `own=''`,
    `[ -f '${root}/own-session' ] && own=$(cat '${root}/own-session')`,
    `mine="*\\"sessionId\\":\\"$own\\"*"`,
    "while IFS= read -r line; do",
    `  id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\\([0-9]*\\),.*/\\1/p')`,
    '  [ -n "$id" ] || continue',
    '  case "$line" in',
    `    *'"session/new"'*) touch '${root}/newed' ;;`,
    "    *'\"session/resume\"'*)",
    '      case "$line" in',
    "        $mine) ;;",
    `        *) printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32002,"message":"not found"}}\\n' "$id"; continue ;;`,
    "      esac ;;",
    "    *'\"session/prompt\"'*)",
    "      prompts=$((prompts + 1))",
    `      if [ -e '${root}/resumed' ]; then printf '%s\\n' "$line" >> '${root}/prompts';`,
    '      elif [ "$prompts" = 1 ]; then',
    `        printf '%s\\n' "$line" >> '${root}/given'; printf '%s\\n' '${update}'; continue;`,
    `      else printf '%s\\n' "$line" >> '${root}/given'; touch '${root}/steered'; fi ;;`,
    "  esac",
    `  if [ -f '${root}/prompt-reply' ] && printf '%s' "$line" | grep -q '"session/prompt"'; then`,
    `    printf '{"jsonrpc":"2.0","id":%s,%s}\\n' "$id" "$(cat '${root}/prompt-reply')"; continue;`,
    "  fi",
    `  printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"sessionId":"${session.agy}","stopReason":"end_turn"}}\\n' "$id"`,
    "done",
    "",
  ].join("\n");
}

export { agentOf };
