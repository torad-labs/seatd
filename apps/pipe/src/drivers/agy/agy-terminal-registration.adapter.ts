import { existsSync, lstatSync, realpathSync, statSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A read-only MCP bundle visible to one owner. Only the SDK loopback relay
 * belongs here. Never open the user's global MCP configuration for writing. */
function mountSdkBundle(source: string, home: string, namespace: string[], name: "ccd" | "seatd-desktop" = "seatd-desktop"): (() => void) | undefined {
  const plugins = join(home, ".gemini/config/plugins");
  const target = join(plugins, name);
  const folder = join(source, ".agents");
  if (!existsSync(plugins) || realpathSync(plugins) !== plugins ||
      statSync(plugins).uid !== process.getuid?.()) return;
  if (namespace.length) {
    try {
      lstatSync(target);
      return; // includes a dangling link
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code!=="ENOENT") return;
    }
    writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name }),
      { mode: 0o600, flag: "wx" });
    if (!namespace.some((option,i)=> option==="--tmp-overlay" && namespace[i+1]===plugins)) {
      namespace.push("--overlay-src",plugins,"--tmp-overlay",plugins);
    }
    namespace.push("--ro-bind",folder,target);
    return () => {}; // mount dies with owner, registration owns its private folder
  }
  // A confined launcher may already supply the namespace. No nested user
  // namespace, writes through the global path, or trust in a path string.
  // Require the identical private slot mounted from the disposable AGY home.
  const privateDir = join(home, ".gemini/antigravity-cli",name);
  if (!existsSync(privateDir) || !existsSync(target) ||
      realpathSync(privateDir)!==privateDir || realpathSync(target)!==target) return;
  const local = lstatSync(privateDir);
  const visible = lstatSync(target);
  if (!local.isDirectory() || local.uid!==process.getuid?.() || (local.mode & 0o077)!==0 ||
      local.dev!==visible.dev || local.ino!==visible.ino) return;
  const marker=join(privateDir,"plugin.json");
  const config=join(privateDir,"mcp_config.json");
  symlinkSync(join(folder,"mcp_config.json"),config);
  try {
    writeFileSync(marker,JSON.stringify({name}),{flag:"wx",mode:0o600});
  } catch(error) {
    rmSync(config,{force:true});
    throw error;
  }
  return () => {rmSync(marker,{force:true});rmSync(config,{force:true});};
}
export { mountSdkBundle };
