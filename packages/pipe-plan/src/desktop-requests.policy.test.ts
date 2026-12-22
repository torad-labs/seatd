import { expect, test } from "bun:test";
import { scanDesktopBundles } from "./desktop-requests.policy.ts";

/*
 * The extractor reads Desktop's request names in every shape Desktop's bundle builds a request body in: its SDK
 * client's `request`, a raw JSON line, a builder returning the body, and the renderer's `controlRequest` and wrappers.
 * A reply's outcome and a row Desktop draws itself are not requests; a body named by a variable is counted for reading
 * by hand; and the renderer reads MCP features from a program's capabilities too.
 */

const MAIN = [
  'async setModel(e){await this.request({subtype:"set_model",model:e})}',
  'let n=JSON.stringify({type:"control_request",request_id:t,request:{subtype:"host_sleep_notice",state:e}})+"\\n"',
  'function k(e){return{subtype:"remote_tools_announce",instance_id:e.device}}',
  'X=(e,t)=>({type:"control_response",response:{subtype:"success",request_id:e,response:t}})',
  'this.emitHostRow(e,{subtype:"informational",level:"notice"})',
  'function D(e,t){return w(e,{type:"control_request",request:{subtype:t}},v)}',
  'function jY(e,t){return Ye.n(t,"update_queued_message_v1")}',
].join(";");

const RENDERER = [
  'let{response:r}=await e.controlRequest(a,t,{subtype:"list_directory",path:n})',
  'function XC(){return An(Pf({subtype:"reload_plugins"}))}',
  'var a="renderer_card_display_v0"',
  'var flags=["mcp_read_resource_v1","mcp_tool_ui_meta_v1"]',
].join(";");

test("reads every request name in each shape, and counts the one named by a variable", () => {
  const scan = scanDesktopBundles(MAIN, [RENDERER]);

  expect(scan.requests).toEqual([
    "host_sleep_notice",
    "list_directory",
    "reload_plugins",
    "remote_tools_announce",
    "set_model",
  ]);
  expect(scan.namedByVariable).toBe(1);
});

test("reads renderer MCP features but not its unrelated UI versions", () => {
  expect(scanDesktopBundles(MAIN, [RENDERER]).features).toEqual([
    "mcp_read_resource_v1",
    "mcp_tool_ui_meta_v1",
    "update_queued_message_v1",
  ]);
});
