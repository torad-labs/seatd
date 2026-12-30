"""Static supplement to the pinned Desktop and AGY catalogs. No subprocess or application access."""
import json
from viewer import here,render,e
from inspect_sources import members,base
from pathlib import Path
import os,hashlib
DESKTOP='8ea4efa264c15b0ef35dcc16a95bc3f77c5f29e5a2a4d0cb7e174967baa4b63a'
AGY='effda63696d55f797d5035dcbb36337b02d74ac627c1d01ea2919feef2007056'
HOST='index.chunk-cd9rah4i.js'
SDK='index.chunk-ojsprf27.js'
CONFIG='managedConfigSchemas.js'
def item(name,description,refs,direction,condition=''):
 return dict(name=name,direction=direction,description=description,condition=condition,sites=refs)
def app(member,*offsets):
 return ['app.asar / .vite/build/'+member+' @ '+str(i) for i in offsets]
def desktop():
 return [
 item('workspace.toolSearchEnabled','Desktop first selects unpinned for third-party routes left to the provider. For pinned third-party routes, explicit false disables lookup. Explicit true or an enabled provider default selects host mode only for a gateway honoring host lookup. Otherwise only explicit true selects legacy mode. First-party mode and remaining branches select off. An unset field alone does not identify the emitted mode.',app(CONFIG,460268,481845,482141,482244)+app(HOST,2798845,2798914,2931733,2993881),'Desktop policy → launch','Gateway default depends on gatewayManagedClaudeCode and credential kind. Provider session environment also affects host capability.'),
 item('ENABLE_TOOL_SEARCH','Host mode writes env.ENABLE_TOOL_SEARCH = "force" in managed settings. Legacy writes ENABLE_TOOL_SEARCH = "true" to process environment. Off and unpinned can both omit it. CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS and CLAUDE_CODE_MODEL_CAPABILITIES = "-per_turn_effort" are related effects, insufficient to infer an explicit search request independently. CLAUDE_CODE_UPFRONT_TOOLS for Monitor is a separate built-in choice.',app(HOST,2800282,2800708,2803714,2994338,2994385,3003225)+app('index.chunk-jj8okn82.js',6439,6734),'Desktop → launcher'),
 item('--managed-settings / --settings','Inline JSON may carry an env field. The SDK can move managedSettings and settings to initialize instead. --managed-settings-in-initialize announces the former. Do not forward arbitrary environment, hook settings or credentials into the native tool process.',app(SDK,237215,237511,237590,286953,345655,346519,346658),'Desktop → translator'),
 item('anthropic/alwaysLoad','An SDK tool can opt in via boolean _meta["anthropic/alwaysLoad"]. The server default can set it on each registration. The installed list_sessions declaration alone has a read-only annotation but no alwaysLoad. Tool metadata participates in the registration spread. anthropic/searchHint is a separate hint. The SDK can send a captured first page in sdkMcpServerManifests or answer a live tools/list over mcp_message.',app(SDK,357914,358634,280629,285410,345782)+app('index.chunk-kaih6tec.js',81324,124895),'Desktop MCP → translator')]
def native():
 return [
 item('antigravity/alwaysLoad','ListTools-range1 looks up the 22-byte key in tool metadata, checks the Go boolean and sets McpServerSpec.ToolConfig[name].Eager on true. The eager candidate path reads that same field. This is per tool on a real tools/list result. A successful list does not establish model visibility or execution.', ['AGY @ 153638833 key, 195865239 lookup, 195865256 boolean type check, 195865608 Eager store','AGY @ 304295016 McpServerToolConfig.Eager +12, 309735592 McpServerSpec.ToolConfig +176','AGY @ 196342976 SplitEnabledToolsByEagerLazy, 196400960 isActiveEagerTool, 196401050 field read','AGY @ 165329093 bundled release note'],'MCP → AGY'),
 item('call_mcp_tool','A lazy tool exposes a schema file and is invoked through the native dispatcher. A tool loaded directly can appear as a named call. File creation, selection and planner use are independent observations. An eager tool need not produce a lazy file.',['AGY @ 155648733 native lazy call description, 196440768 ResolveEagerTool'],'AGY discovery'),
 item('tools.<name>.eager','The native MCP configuration schema has a per-tool eager boolean. ToSpec writes the named Eager field. Before AGY starts, seatd supplies tools.<name>.eager = true for upfront tools on a captured first page. Subsequent pages use native list metadata. Direct stdio and HTTP sources retain their own list metadata. No wildcard assumption.',['AGY @ 307862032 mcp.McpServer.Tools, 287594464 tools value, 292852372 eager JSON tag','AGY @ 196212896 mcp.ToSpec, 196214883 writes Eager, 196365312 syncDiscoveredToolConfig'],'AGY server configuration'),
 item('plugin.json / mcp_config.json','AGY discovers MCP definitions in an enabled plugin at startup. A private read-only bundle can make SDK tools available separately from workspace --add-dir registration. Only SDK loopback relays are eligible. AGY prefixes the config key with the plugin name and an underscore. A private ccd plugin preserves names of Desktop ccd_* servers. Other SDK manifests marked for upfront loading use the separate seatd-desktop prefix. Plain servers and live registration additions remain in workspace scope. Initialization listens for each early list and the lazy catalog. Missing evidence leaves a pending server.',['AGY @ 157583586 global and plugin scope, 157744951 customization roots, 157746265 ingestion, 159696820 configuration discovery','AGY @ 252792576 plugins.LoaderMcpSpecs, 252889248 plugins.DiscoverPluginDirs, 252793472 namedMcpSpecs, 252879360 ReadMcpSpecs, 200703424 sanitizeMcpNameComponent'],'AGY process configuration'),
 item('forceAllToolsEager','A server field exists internally. The CLI override reader located here belongs to the ACP entry. No corresponding root option was established in mcp.McpServer. Never send this override to a terminal session.',['AGY @ 153288749, 252601618 entryForceAllToolsEager, 309735592 McpServerSpec, 165162333 ACP release note'],'Separate transport only'),
 item('enableLazyLoad / nonBlockingTurnLoad','These are internal McpToolConfig fields. Their presence does not establish user-selectable CLI --settings values or the actual first-turn timing.',['AGY @ 306422904 cortex_go_proto.McpToolConfig, 163927751 descriptor'],'Internal only')]
LAUNCH='Read ENABLE_TOOL_SEARCH from the process environment and inline --settings or --managed-settings. force and true leave unmarked tools eligible for native discovery. Explicit false requests eager metadata on every served tool. Omission leaves AGY defaults in force. A missing signal cannot establish Desktop off.'
LIST='Project literal boolean anthropic/alwaysLoad to antigravity/alwaysLoad on every served page. Preserve descriptions, schemas, unrelated metadata, nextCursor, call approval and result correlation.'
def operations():
 return {
 'desktop/launch/out/settings':LAUNCH,
 'desktop/launch/out/managed_settings':LAUNCH,
 'desktop/launch/out/managed_settings_in_initialize':'Read managedSettings.env from the matching initialize, without granting permissions.',
 'desktop/launch/out/mcp_config':'A directly registered stdio or HTTP server is listed by AGY itself. Its own antigravity/alwaysLoad is native. No rewrite of raw server traffic or global eager override is implied.',
 'desktop/controls/out/initialize':'Read inline settings and managedSettings. For sdkMcpServerManifests.toolsListResult emit tools.<name>.eager for known upfront entries and use the first-page projection. Startup plugins use a private namespace. Normalize the server address on status and keep original SDK callback names. '+LIST,
 'desktop/controls/out/mcp_set_servers':'When Desktop replaces SDK routes, invalidate bootstrap manifests. New live tools/list replies use the same projection. No inferred refresh on a local write.',
 'desktop/controls/in/mcp_message':'AGY requests tools/list through the SDK bridge. Match the Desktop control response and nested RPC ID, including cursor requests. '+LIST,
 'desktop/controls/out/mcp_message':'A Desktop-initiated request is distinct from the matched control_response carrying an MCP list. Do not translate arbitrary MCP traffic into tool definitions.',
 'desktop/controls/out/mcp_reconnect':'No generic reconnect proof. If the owner lists again, serve the latest scoped response.',
 'desktop/controls/out/mcp_status':'Native catalog observations can confirm lazy schemas. Absence of a file is inconclusive for directly loaded tools.',
 'desktop/controls/out/mcp_call':'Require the actual scoped owner call, approved arguments and matching RPC result. A discovery hint conveys no authorization.',
 'desktop/builtins/local/toolsearch':'Desktop ToolSearch is a built-in name. Native discovery is per tool, via eager schemas or lazy call_mcp_tool, with no injected tool text.',
 'agy/flags/settings':'No evidence that internal enableLazyLoad or nonBlockingTurnLoad are user settings. Use tool metadata on served lists.',
 'agy/commands/mcp':'Native configuration and inspection are separate from AGY consuming a relayed tools/list. '+LIST}
def sources():
 # Static fingerprint and address checks only, to prevent silent version drift.
 binary=Path(os.environ.get('AGY_BIN',Path.home()/'.local/bin/agy'))
 for path,pin in [(base/'app.asar',DESKTOP),(binary,AGY)]:
  with path.open('rb') as src:
   if hashlib.file_digest(src,'sha256').hexdigest()!=pin:raise ValueError('Catalog source changed')
 with binary.open('rb') as f:
  f.seek(153638833)
  if f.read(22)!=b'antigravity/alwaysLoad':raise ValueError('Native metadata key changed')
 for k,_,b in members(base/'app.asar'):
  if k.endswith('/'+HOST):
   if any(not b.startswith(tag,n) for n,tag in [(2798914,b'toolSearchEnabled'),(2800708,b'ENABLE_TOOL_SEARCH'),(2803714,b'ENABLE_TOOL_SEARCH')]):raise ValueError('Desktop launch changed')
def export():
 data={k:json.loads((here/(k+'.json')).read_text()) for k in ['desktop','agy','operations']}
 if data['desktop']['archives']['app.asar']['sha256']!=DESKTOP or data['agy']['sha256']!=AGY:raise ValueError('Different versions')
 d,a,ops=desktop(),native(),operations()
 entries={r['id']:r for k in ('desktop_rows','native_rows') for r in data['operations'][k]}
 for key,value in ops.items():entries[key]['tool_lookup']=value
 extra={'desktop':d,'agy':a,'operations':ops}
 for key,table in data.items():
  table['tool_lookup']=dict(reference='tool-lookup.html',entries=extra[key])
  (here/(key+'.json')).write_text(json.dumps(table,indent=2,ensure_ascii=False)+'\n')
  page=here/(key+'.html')
  text=page.read_text()
  if 'href="tool-lookup.html"' not in text:
   text=text.replace('<aside>','<aside><p><a href="tool-lookup.html">Tool lookup · Desktop launch policy and AGY metadata</a></p>',1)
  for row in ops if key=='operations' else (['--settings','--managed-settings','ToolSearch','initialize'] if key=='desktop' else ['--settings','mcp']):
   prefix='<details id="'+row+'"'
   if prefix not in text:continue
   start=text.index('</summary>',text.index(prefix))+len('</summary>')
   if text.startswith('<p data-lookup>',start):text=text[:start]+text[text.index('</p>',start)+4:]
   body=ops[row] if key=='operations' else (LAUNCH+' '+LIST if key=='desktop' else LIST+' Internal enableLazyLoad and nonBlockingTurnLoad remain unverified CLI controls.')
   text=text[:start]+'<p data-lookup><a href="tool-lookup.html">Native discovery</a> '+e(body)+'</p>'+text[start:]
  page.write_text(text)
 doc=dict(desktop_version=data['desktop']['version'],agy_version=data['agy']['version'],desktop_sha256=DESKTOP,agy_sha256=AGY,**extra)
 (here/'tool-lookup.json').write_text(json.dumps(doc,indent=2,ensure_ascii=False)+'\n')
 mapping=[item(k,v,['operations.json / '+k],entries[k]['source']['direction']) for k,v in ops.items()]
 links=' '.join('<a href="operations.html#'+k+'">'+e(k.split('/')[-1])+'</a>' for k in ops)
 render('tool-lookup','Native tool discovery','<aside><p>Desktop 20.3155.2 and AGY 1.6.5 · Static contract. Actual settings and first-turn calls require separate evidence. No privileges follow from loading a tool.</p><p>'+links+'</p></aside>','Desktop policy → scoped tool metadata → native loading',[('Desktop launch and manifests',d),('AGY client and configuration',a),('Operation variants',mapping)])
if __name__=='__main__':
 sources()
 export()
