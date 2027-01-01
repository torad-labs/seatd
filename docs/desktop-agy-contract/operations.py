"""Join two catalogs by semantic intent. No execution, state machine or queued payloads."""
from bindings import classes,spec,profiles
from viewer import head,e
from desktop import save,here
from trace import enclosing,types
import html,json,re,collections,steering
from contracts import contract,examples
D,A,M=[json.loads((here/(k+'.json')).read_text()) for k in ('desktop','agy','process-map')]
def origins(file,data):
 ids=collections.defaultdict(list)
 for anchor,name in re.findall(r'<details id="(.*?)"><summary><code>(.*?)</code>',(here/(file+'.html')).read_text()):
  ids[html.unescape(name)].append(html.unescape(anchor))
 result={}
 for group,v in data.items():
  if not isinstance(v,list):continue
  for src in v:
   name=src['name'];anchor=ids[name].pop(0)
   # Duplicate labels in the reference pages are resolved by section as well as direction.
   result[group,src.get('direction',''),name]=dict(group=group,direction=src.get('direction',''),name=name,href=file+'.html#'+anchor,sites=src['sites'],**{k:src[k] for k in ('fields','open_fields','condition','reply','shape','request','response','values','evidence','description','notes','takes_value') if k in src})
 assert not any(ids.values())
 return result
def selected(group,name):
 return group in ('stream','hooks','flags','commands','transport','management','print_commands','interactive','hook_types') and name not in ('acp','ACP stdio') or group=='wire_types' and name.startswith(('printmode.','steps.'))
desktop=origins('desktop',D)
all_agy=origins('agy',A)
agy={k:r for k,r in all_agy.items() if selected(k[0],k[2])}
native={x['name']:x for x in agy.values()}
# Keep the historical catalog untouched and scope these projections to the native process.
for name,desc in {
 'control_response':'Unsupported print input. Tool permission decisions go back through the configured hook.',
 'SIGINT · SIGTERM · SIGKILL':'Affect the owned process. The print context listens for SIGINT and SIGTERM. SIGKILL has no cooperative reply.',
 'resume and discovery':'Use --continue for latest or --conversation for a chosen ID. Confirm init identity. A missing or undiscoverable headless session may not reappear in the list.',
 '/rewind · /resume · /tasks':'Interactive navigation, history and task controls are separate from print JSON.',
 '/model · /effort':'Interactive selection differs from one-shot reports. Use supported launch flags when starting a new process.',
 'skills and slash expansion':'Commands and skills can expand conditionally. Inspect init.expanded_commands. A slash prefix is not a new print event.'
 }.items():
 x=native[name];x['description']=desc;x['sites']=[z for z in x['sites'] if 'acp' not in z.lower()]
 if name=='resume and discovery':x['direction']='launch'
def site(offset):
 if offset in types:return types[offset]+' @ '+str(offset)
 if offset==155085547:return 'interactive server diagnostic @ 155085547'
 if offset==158072234:return 'hook descriptor @ 158072234'
 name,_,_=enclosing(offset)
 return name+' @ '+str(offset)
def identity(s):
 return [s['group'],s['direction'],s['name']]
def simple(s):
 return dict(key=identity(s),href=s['href'],site=s['sites'][0])
def namekey(name):
 return re.sub('[^a-z0-9]+','_',name.lower()).strip('_')
def find_binding(g,way,n,r):
 if g=='controls':return spec['out' if way=='Desktop → CLI' else 'in',n]
 if g=='frames' and n=='user' and way=='CLI → Desktop':return spec['frames','echo']
 if g in ('frames','system','nested','launch','hooks'):return spec[g,n.removeprefix('system/')]
 if g=='builtins':
  return spec.get((g,n),('tool.advertisement.'+namekey(n),'U','tool','Check the native tool list and schema for '+n+'. A Desktop built-in name or alias alone cannot establish its presence or permission model.'))
 if g=='tools':
  server=n.split('__')[1]
  return ('host.tool.'+namekey(n),'H' if server.startswith('ccd_') else 'U','host' if server.startswith('ccd_') else 'mcp','The '+server+' namespace must advertise '+n.split('__')[-1]+' with a compatible schema. The source is a '+r['evidence']+'. Never assume registration from a spelling.')
 if g=='capabilities':
  key={'update_queued_message_v1':'batch','msg_lifecycle_v1':'user','start_shell_task_v1':'bg','quick_reply_held_v1':'batch','quick_reply_v1':'batch','wait_for_host_v1':'remote','reload_plugins_refuse_if_busy_v1':'plugin','side_question_hooks_v1':'question','side_chat_v1':'childinput'}.get(n,'mcp' if 'mcp' in n else 'fork' if 'rewind' in n else 'unknown')
  return ('negotiation.'+namekey(n),'U',key,'Do not advertise '+n+' from a related effect. Require every gated behavior and its outcomes. No identical AGY capability bit established.')
 if g=='environment':return ('launch.environment.'+namekey(n),'H','host','Treat '+n+' as launcher policy only. Keep provider-specific environment isolated. No native variable mapping established.')
 if g=='routing':return ('boundary.'+namekey(n),'H' if way=='separate route' or 'reserved' in r['description'] else 'U','remote' if n.startswith('remote_') else 'catalog',r['description'])
 if g=='flow':
  key={'launch':'launch','handshake':'session','correlation':'user','Send Now':'batch','Stop':'stop','turn boundary':'result','permission and dialog delivery':'ask','MCP exchange':'mcp','hook registration':'hooks'}[n]
  return ('lifecycle.'+namekey(n),'C',key,r['description'])
 if g=='changes':return ('inventory.'+namekey(n),'R','catalog',r.get('description','Version comparison. Never derive live support from historical membership.'))
 raise KeyError(g)
extras={'get_hooks_listing':['/hooks'],'get_skills_dialog':['/skills'],'mcp_toggle':['mcp enable','mcp disable'],'mcp_set_servers':['mcp add','mcp remove'],'--json-schema':['--json-schema'],'--input-format':['--input-format'],'--output-format':['--output-format'],'--agent':['--agent'],'--continue':['--continue'],'--resume':['--conversation'],'set_model':['--model'],'--effort':['--effort'],'update_queued_message':['queued input · Up / Esc'],'cancel_async_message':['queued input · Up / Esc'],'set_message_waiting':['HookArgsCommon'],'session_title_changed':['init'],'get_usage':['usage --json'],'get_task_output':['printmode.abandonedTask'],'tool_result':['steps.ToolInfo'],'init':['steps.InitPayload'],'stream_event':['steps.StepUpdatePayload'],'result':['steps.JSONOutput'],'get_binary_version':['--print']}
specific={'side_question':[235489664],'rename_session':[257161280],'system/session_title_changed':[257160928],'update_queued_message':[257335616,263758688,257760224],'user':[257331008,257332288],'set_task_model':[235507680],'send_task_message':[257892928],'--model':[256931584],'set_model':[235411040],'set_max_thinking_tokens':[235412320],'set_permission_mode':[256906720],'set_message_waiting':[264324096]}
def area(k):
 return next((g for g,items in [('session','launch session end version fork'),('delivery','recall batch user'),('tasks','child childinput taskstop bg stop'),('asks','ask question hooks'),('replies','result progress state'),('workspace','workspace file'),('tools','mcp tool plugin'),('settings','mode model config usage error')] if k in items.split()),None)
def project():
 rows=[]
 for (g,way,n),src in desktop.items():
  op,rank,k,semantics=find_binding(g,way,n,src)
  p=profiles[k];section=area(k)
  names=list(dict.fromkeys(p['records']+extras.get(n,[])))
  witness=list(dict.fromkeys(p['offsets']+specific.get(n,[])))
  if n=='get_binary_version':names=[]
  if n in ['update_queued_message','Send Now','set_message_waiting'] or (n=='user' and way=='Desktop → CLI'):
   witness=witness+[257348645,257363074,258148937,257386080]
  if g=='hooks' and n in native:names=list(dict.fromkeys([n]+names))
  if g=='launch' and n in native:names=list(dict.fromkeys([n]+names))
  key='desktop/'+g+'/'+('out' if way=='Desktop → CLI' else 'in' if way=='CLI → Desktop' else 'both' if way=='both' else 'local')+'/'+namekey(n)
  rows.append(dict(id=key,source=src,intent=op,operation=contract(g,way,n,op,rank),classification=classes[rank],scope=section or 'host and inventory',action=semantics,projection=dict(mode=p['mode'],mechanism=p['mechanism'],references=[simple(native[x]) for x in names],evidence=[site(i) for i in witness]+(['isolated agy --version · '+A['version']] if n=='get_binary_version' else [])),confirmation=p['confirmation'],review='process-map.html#'+section if section else None))
 return rows
def reverse(rows):
 result=[]
 kinds={'stream':'print boundary','flags':'launch flags','commands':'subcommands','transport':'mode','management':'management','hooks':'hook','interactive':'terminal','hook_types':'hook declaration','wire_types':'JSON declaration','print_commands':'one-shot print'}
 for (g,way,n),s in agy.items():
  linked=[r for r in rows if any(x['key']==identity(s) for x in r['projection']['references'])]
  # Reverse references include negative comparisons. They are not claims of equivalence.
  kind=kinds[g];cls='reference only' if g in ('hook_types','wire_types','interactive') else 'native'
  if g=='stream' and n in ['control_request','control_response']:cls=classes['X']
  if g=='stream' and n in ['command','unknown / missing event']:cls='unknown'
  if g=='interactive':cls='internal only'
  if g=='print_commands' and n=='/agents':cls='unknown'
  if n=='--server':s['description']+=' The headless guard excludes this route during print. See the interactive-only diagnostic at byte 155085547.'
  if g in ('hook_types','wire_types'):
   action='Use '+n+' as field vocabulary only. A declaration is not a separate command.'
   proof='Check the enclosing event or callback before interpreting these fields.'
  elif g=='hooks':
   action=s['description'];proof='Return the event-specific result to the same process. Verify outcome independently. '+s.get('seatd','')
  elif g=='stream':
   action=s['description'];proof=s.get('reply','Check actual output, error and exit state. Never send this as a synthetic success.')
  elif g=='flags':
   action=s['description'];proof='This option belongs to process launch. Confirm observed configuration or startup errors. Never serialize the flag as a live control.'
  elif g in ('management','commands','print_commands'):
   action=s['description'];proof='A separate invocation has its own output and exit. No change in the running print conversation follows automatically.'
  else:
   action=s['description'];proof='Use only in the indicated mode and verify the actual resulting state.'
  result.append(dict(id='agy/'+g+'/'+namekey(n),source=s,intent=kind+'.'+namekey(n),classification=cls,scope='AGY '+kind,action=action,projection=dict(mode=kind,mechanism='Related Desktop entries include gaps and limits.' if linked else 'No corresponding Desktop obligation identified in this scope.',references=[simple(r['source']) for r in linked],evidence=[]),confirmation=proof,review=None))
 return result
def label(site):
 if isinstance(site,str):return site
 return f"{site['kind']} · {site['archive']} / {site['member']} @ {site['offset']}"
def card(row):
 s=row['source'];p=row['projection'];g=s['group'];side=row['id'].split('/')[0]
 title=s['name']
 parts=[f'''<details id="{e(row['id'])}" data-origin="{side}" data-group="{g}" data-status="{e(row['classification'])}" data-direction="{e(s['direction'])}" data-area="{e(row['scope'])}">
 <summary><code>{e(title)}</code><small>{e(s['direction'] or side)} · {e(g)}</small><b>{e(row['classification'])}</b></summary>
 <p><a href="{e(s['href'])}">Open source entry</a><a href="#{e(row['id'])}">Permalink</a>''']
 if row['review']:parts.append(f'<a href="{e(row["review"])}">Review process</a>')
 parts.append(f'''</p><small>{e(row['intent'])} · {e(p['mode'])}</small>
 <p><strong>Operation</strong> · {e(row['action'])}</p><p><strong>Mechanism</strong> · {e(p['mechanism'])}</p>
 <p><strong>Confirmation</strong> · {e(row['confirmation'])}</p>''')
 if row.get('operation'):
  op=row['operation']
  parts.append('<small>REVIEW TYPE · '+e(op['kind'])+' · '+e(op['target'])+'</small>')
  if op.get('signature'):parts.append('<pre>'+e(json.dumps(op['signature'],indent=2,ensure_ascii=False))+'</pre>')
 for k in ['fields','request','response','shape','values','condition','reply','notes']:
  if not s.get(k):continue
  val=s[k]
  x=' · '.join(val) if k=='fields' else val if isinstance(val,str) else json.dumps(val,ensure_ascii=False,indent=2)
  parts.append('<small>'+k.upper()+'</small><pre>'+e(x)+'</pre>')
 if s.get('open_fields'):parts.append('<p>Open fields or conditional variants.</p>')
 if p['references']:
  parts.append('<div>'+''.join('<a href="'+e(x['href'])+'">'+e(x['key'][2])+'</a> ' for x in p['references'])+'</div>')
 for x in [label(s['sites'][0])]+p['evidence']:parts.append('<address>'+e(x)+'</address>')
 parts.append('</details>')
 return ''.join(parts)
def options(id,title,items):
 return '<select id="'+id+'" aria-label="'+title+'"><option value="">'+title+'</option>'+''.join('<option>'+e(x)+'</option>' for x in sorted(set(items)) if x)+'</select>'
script="""const $=id=>document.getElementById(id), all=[...document.querySelectorAll('#rows details')], text=all.map(d=>d.textContent.toLowerCase()), keys=['origin','group','status','direction','area'];
function searchRows(){let words=$('query').value.toLowerCase().trim().split(/\\s+/),n=0;
all.forEach((d,i)=>{d.hidden=!(keys.every(k=>!$(k).value||d.dataset[k]===$(k).value)&&words.every(w=>text[i].includes(w)));if(!d.hidden)n++});
$('count').textContent=n+' / '+all.length}
function resetRows(){$('query').value='';for(let k of keys)$(k).value='';searchRows()}
$('query').oninput=searchRows;for(let k of keys)$(k).onchange=searchRows;
$('reset').onclick=resetRows;$('open').onclick=()=>all.forEach(d=>{if(!d.hidden)d.open=true});$('close').onclick=()=>all.forEach(d=>d.open=false);
function followRow(){let d=$(decodeURIComponent(location.hash.slice(1)));if(d&&d.tagName==='DETAILS'){resetRows();d.open=true;d.scrollIntoView()}}
onhashchange=followRow;searchRows();followRow();"""
def build():
 rows=project();reverse_rows=reverse(rows)
 both=rows+reverse_rows
 # Carry the closed mapping properties attached to the same source and intent.
 # The build compiler checks the full endpoint schema before emitting TypeScript.
 previous_file=here/'operations.json'
 previous=json.loads(previous_file.read_text()) if previous_file.exists() else dict(desktop_rows=[],native_rows=[])
 fields={'copy','command','states','priorities'}
 mappings={(row['id'],row['intent']):{k:v for k,v in row['projection'].items() if k in fields}
           for row in previous['desktop_rows']+previous['native_rows'] if fields.intersection(row['projection'])}
 for row in both:
  key=(row['id'],row['intent'])
  if key in mappings:row['projection'].update(mappings.pop(key))
 if mappings:raise ValueError('Mappings lost their source '+str(list(mappings)))
 def count(rows):return dict(collections.Counter(r['source']['group'] for r in rows))
 counts=dict(desktop=count(rows),native=count(reverse_rows),desktop_classification=dict(collections.Counter(r['classification'] for r in rows)),total=len(both))
 overview='The operation is the intended effect. Bind the translator once to an adapter that can describe its native projection, available mode, correlation keys and confirmation. Treat a command attempt, its observation and its outcome separately. Keep the UI with Desktop and execution with AGY. No second session or queue is proposed.'
 limits='Coverage measures catalog membership. A native effect in one mode does not imply support for the Desktop protocol or access from a running print process. An internal handler shows product behavior only. Unknown means the inspected evidence did not establish a counterpart. Host-only entries stay outside AGY. Reverse links include comparisons and gaps.'
 doc=dict(version=1,review_contracts=examples,desktop=D['version'],agy=A['version'],sources=dict(desktop=D['archives'],agy=A['sha256'],seatd=M['seatd_revision']),design=overview,limits=limits,counts=counts,steering=M['steering'],desktop_rows=rows,native_rows=reverse_rows)
 save('operations.json',doc)
 parts=[head('Operation mapping'),'''<style>select{font:inherit;max-width:16em;min-width:6em;padding:.36em;border:1px solid #93aaa5;border-radius:.3rem;background:white}nav{font-size:.9rem}details{scroll-margin-top:12rem}summary b{font-size:.83em;color:#785214}summary small{margin-left:auto}address{overflow-wrap:anywhere}summary code{max-width:100%}summary{border-left:3px solid transparent}details[open]>summary{border-color:#00675c;padding-left:.8em}nav input{flex-basis:36%}#count{font-variant-numeric:tabular-nums}#steering{margin-bottom:2em} @media(max-width:750px){nav{position:static}select{max-width:100%;flex:1}summary small{margin-left:0}}</style>''',
 f'''<small>DESKTOP {D["version"]} &nbsp; ⇄ &nbsp; AGY {A["version"]} &nbsp; / &nbsp; STATIC REVIEW &nbsp; · &nbsp; <a href="operations.json">Structured mapping</a></small>
 <aside><p><a href="#steering">Send Now · one click</a><a href="#rows">All operations</a><a href="process-map.html#tasks">Subagents</a><a href="process-map.html#tests">Verification plan</a></p>
 <p>{len(rows)} Desktop inventory entries · 112 outgoing and 15 incoming controls · 21 frames · 61 system subtypes · 19 nested records · {len(reverse_rows)} native entries in reverse.</p></aside>
 <p>{e(overview)}</p><p>{e(limits)}</p>''',steering.show(doc['steering']),
 '<h2 id="rows-heading">Find an operation</h2><p>Search names, fields, behavior and evidence. Combine filters to narrow the result. Open a row for its source and confirmation criteria.</p><nav><input id="query" type="search" aria-label="Search operations" placeholder="Try message_uuid, permission, or task…">',
 options('origin','Both inventories',['desktop','agy']),options('group','All groups',[r['source']['group'] for r in both]),options('status','All dispositions',classes.values()),options('direction','All directions',[r['source']['direction'] for r in both]),options('area','All areas',[r['scope'] for r in both]),
 '<button id="reset">Reset</button><button id="open">Expand</button><button id="close">Collapse</button><b id="count" aria-live="polite"></b></nav><section id="rows">']
 parts.extend(card(x) for x in both)
 parts.append('</section></main><script>'+script+'</script></body></html>')
 (here/'operations.html').write_text('\n'.join(parts))
 print(counts)
if __name__=='__main__':build()
