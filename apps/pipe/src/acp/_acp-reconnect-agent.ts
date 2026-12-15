import { updateEnvelope } from "./_acp-fake.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The scripted `agy` of the connection-replacement scene (`_acp-reconnect-scene.ts`), as a shell script. It answers
 * each request at once, except that a prompt it is told to leave open (`open-turn`) it answers with a `run_command`
 * call and no end. It dies when told to crash, and says what the scene wrote for it when told to say.
 */

interface ReconnectAgent {
  readonly conversation: string;
  /** The call it leaves a prompt open on, and the command of that call. */
  readonly openCall: string;
  readonly command: string;
  readonly crashMethod: string;
  readonly sayMethod: string;
}

function agentScript(root: string, agent: ReconnectAgent): string {
  const open = JSON.stringify(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: agent.openCall,
      name: "run_command",
      title: agent.command,
      kind: "execute",
      rawInput: wireObject([["CommandLine", agent.command]]),
    }),
  );
  return [
    "#!/bin/sh",
    "while IFS= read -r line; do",
    // A crash: the agent is killed by a signal with its stream open, as when it dies on its own.
    `  case "$line" in *'"${agent.crashMethod}"'*) kill -KILL $$ ;; esac`,
    // What the scene has the agent say on its own: the line the scene wrote, sent as it is.
    `  case "$line" in *'"${agent.sayMethod}"'*) cat '${root}/say'; continue ;; esac`,
    `  printf '%s\\n' "$line" >> '${root}/wire'`,
    `  id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\\([0-9]*\\),.*/\\1/p')`,
    '  [ -n "$id" ] || continue',
    `  if [ -e '${root}/open-turn' ] && printf '%s' "$line" | grep -q '"session/prompt"'; then`,
    `    printf '%s\\n' '${open}'; continue`,
    "  fi",
    `  printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"sessionId":"${agent.conversation}","stopReason":"end_turn"}}\\n' "$id"`,
    "done",
    "",
  ].join("\n");
}

/** Writes the agent where the scene's bridge looks for it, beside the folder its session runs in. */
async function writeAgent(root: string, agent: ReconnectAgent): Promise<void> {
  await Bun.$`mkdir ${root}/project`.quiet();
  await Bun.write(`${root}/agent`, agentScript(root, agent));
  await Bun.$`chmod 700 ${root}/agent`.quiet();
}

export { writeAgent };
