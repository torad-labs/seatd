"""Generate local catalogs with pinned source inputs. No session is created."""
import sys,subprocess,json
from viewer import head,here

def index():
 d,a=[json.loads((here/(n+'.json')).read_text()) for n in ('desktop','agy')]
 dc,ac=d['counts'],a['counts']
 out=head('Desktop and AGY')+f'''<small>CODE TAB &nbsp; / &nbsp; LOCAL PROTOCOL REFERENCE</small>
 <p><strong><a href="tool-lookup.html">Desktop launch policy and native tool discovery →</a></strong><a href="tool-lookup.json">Configuration map</a></p>
 <p><strong><a href="behavior.html">Behavior batch →</a></strong><a href="behavior.json">Results JSON</a><a href="batch.py">Run the cases</a></p>
 <p><strong><a href="failures.md">Failure register and rerun evidence →</a></strong></p>
 <p><strong><a href="matrix.html">Native test matrix →</a></strong><a href="matrix.json">Current observations</a></p>
 <p><strong><a href="offline.html">Offline Desktop mock →</a></strong><a href="offline.json">Isolated exchanges JSON</a></p>
 <p><strong><a href="live.html">Live native probe results →</a></strong><a href="live-results.json">Measured JSON</a></p>
 <p><strong><a href="operations.html">Search the complete operation mapping →</a></strong><a href="operations.html#steering">Review steering</a><a href="operations.json">Operation JSON</a></p>
 <aside><p><strong><a href="process-map.html">Review the native AGY process map →</a></strong>Eight areas, including <a href="process-map.html#delivery">Send Now</a><a href="process-map.html#tasks">Subagents and background tasks</a><a href="process-map.json">Map JSON</a></p></aside>
 <p>Two independent inventories. Open an entry to see the fields, conditions and local evidence. Search inside either catalog or use these links to follow one operation.</p>
 <h2><a href="desktop.html">Claude Desktop {d['version']}</a></h2>
 <p>SDK {d['sdk']['version']} · {dc['outgoing']} outgoing control candidates, including {dc['literal_request_names']} literal request names · {dc['handlers']} inbound SDK branches. <a href="desktop.json">Desktop JSON</a></p>
 <p><a href="desktop.html#launch">Launch</a><a href="desktop.html#initialize">Initialize</a><a href="desktop.html#command_lifecycle">Command lifecycle</a><a href="desktop.html#can_use_tool">Tool permission</a><a href="desktop.html#MCP-exchange">MCP</a></p>
 <h2><a href="agy.html">Antigravity CLI {a['version']}</a></h2>
 <p>{ac['flags']} root flags · {ac['commands']} subcommands · {ac['hooks']} native hook pairs · {ac['acp']} ACP methods and notifications. <a href="agy.json">AGY JSON</a></p>
 <p><a href="agy.html#user">Print input</a><a href="agy.html#step_update">Output</a><a href="agy.html#PreToolUse">Hooks</a><a href="agy.html#queue-and-handover">seatd driver</a><a href="agy.html#s0">Correspondence</a></p>
 <aside><p><strong>One click, one eligible batch.</strong> Desktop selects an ordered group, including duplicate texts. AGY’s terminal can send its pending batch mid-turn. The supervised print process runs turns serially. A live hook offers a conditional handoff if Desktop still owns the group.</p></aside>
 <h2>Follow the boundary</h2>
 <ul><li><a href="desktop.html#Send-Now">Desktop Send Now</a><a href="process-map.html#steering">Compare batch paths</a><a href="agy.html#PreInvocation">Hook injection</a></li>
 <li><a href="desktop.html#Stop">Stop</a><a href="operations.html#desktop/controls/out/stop_task">One task</a><a href="agy.html#Stop">Stop callback</a></li>
 <li><a href="desktop.html#request_user_dialog">Dialog</a><a href="operations.html#desktop/controls/in/can_use_tool">Permission</a><a href="process-map.html#asks">Questions</a></li>
 <li><a href="desktop.html#turn-boundary">Turn boundary</a><a href="agy.html#result">Print result</a><a href="process-map.html#replies">Reconnect</a><a href="agy.html#--conversation">Resume</a></li></ul>
 <p>The historical <a href="agy.html#initialize">ACP reference</a> is separate from the native mapping. It contributes no native coverage.</p>
 <p>The source catalogs are independent of the live probe. The live page separates native observations from local responses and gaps. The directory suffix is historical. The installed AGY version is {a['version']}.</p>
 <p><a href="README.md">Methods, checks and limits</a></p></main></body></html>'''
 (here/'index.html').write_text(out)
if __name__=='__main__':
 for file in ('desktop.py','agy.py','process_map.py','operations.py','tool_lookup.py'):subprocess.run([sys.executable,'-B',str(here/file)],check=True)
 index()
