"""Offline evidence, link and search checks. No model or browser."""
from desktop import here,seat,base,alljs,digest,D,C
from scan import agy,b,gofuncs,fields
from html.parser import HTMLParser
from urllib.parse import unquote
import re,json,subprocess
def load(n):return json.loads((here/(n+'.json')).read_text())
d,a=load('desktop'),load('agy')
for data in d,a:
 for k,v in data.items():
  if not isinstance(v,list):continue
  assert data['counts'][k]==len(v)
  for r in v:assert r['sites'] and r['name'],(k,r)
 assert not re.search(r'/home/|Bearer [\w-]{15,}|[\w.+-]+@[\w.-]+\.[a-z]{2,}|sk-[a-zA-Z0-9_-]{18,}',json.dumps(data))
for f,entry in d['archives'].items():assert digest(base/f)==entry['sha256']
assert a['sha256']==digest(agy)
for f,h in a['seatd_source']['sha256'].items():assert digest(seat.parents[2]/f)==h
out={r['name'] for r in d['controls'] if r['direction']==D}
inc={r['name'] for r in d['controls'] if r['direction']==C}
assert len(out)==112 and len(inc)==15 and 'can_use_tool' in inc-out and 'mcp_message' in inc&out
sizes={};found=set()
for f,k,o,s in alljs():
 sizes[f,k]=len(s)
 found.update(m[1].decode() for m in re.finditer(rb'\.request\(\{subtype:"([\w-]+)"',s))
assert len(found)==78 and found<=out
assert len(sizes)==sum(x['scripts'] for x in d['archives'].values())
sites=[s for v in d.values() if isinstance(v,list) for r in v for s in r['sites'] if isinstance(s,dict)]+[d['sdk']['site']]
for s in sites:assert 0<=s['offset']<sizes[s['archive'],s['member']],s
prior=json.loads(seat.read_text())
names=set(prior['requests']+prior['named_by_variable_requests'])
assert d['previous']['added']==sorted(out-names) and d['previous']['missing']==sorted(names-out)
print('Desktop verified',len(sizes),'scripts,',len(sites),'member locations,',len(found),'direct,',len(out),'outgoing,',len(inc),'inbound')
methods={a:(x,z) for x,a,z,_ in gofuncs()}
refs=[s for v in a.values() if isinstance(v,list) for r in v for s in r['sites']]
for s in refs:
 if m:=re.match(r'AGY · (.+) @ (\d+)–(\d+)$',s):assert methods[int(m[2])]==(m[1],int(m[3])+1),s
 for x in re.findall(r'(?:@ |, )(\d{7,})',s):assert 0<int(x)<len(b)
for r in a['wire_types']:
 j=int(r['sites'][0].split('@ ')[1])
 tags={m[1] for _,_,t,_ in fields(j) if (m:=re.search(r'json:"([^,"]+)',t)) and m[1]!='-'}
 assert tags==set(r['shape']),r['name']
for r in a['acp'][:15]:
 i=int(next(x for x in r['sites'] if 'dispatcher call @' in x).split('@ ')[1])
 assert b[i]==232 and methods[i+5+int.from_bytes(b[i+1:i+5],'little',signed=True)][0] in r['sites'][1]
assert [r['name'] for r in a['hooks']]==['SessionStart','PreToolUse','PostToolUse','PreInvocation','PostInvocation','Stop']
assert [r['name'] for r in a['stream'] if r.get('evidence')=='unsupported']==['control_request','control_response']
print('AGY verified',len(refs),'reference entries,',len(a['wire_types']),'JSON declarations, 15 dispatcher calls,',len(a['seatd_source']['sha256']),'seatd sources')
class Page(HTMLParser):
 def __init__(self):
  super().__init__();self.ids=set();self.links=[];self.count=0
 def handle_starttag(self,name,attrs):
  attrs=dict(attrs)
  if name=='details':self.count+=1
  if 'id' in attrs:
   x=attrs['id'];assert x not in self.ids and not re.search(r'\s',x),x
   self.ids.add(x)
  if 'href' in attrs:self.links.append(attrs['href'])
pages={}
for file in here.glob('*.html'):
 p=Page();pages[file.name]=p;raw=file.read_text();p.feed(raw);p.close()
 if file.stem in ('desktop','agy'):
  assert p.count==sum(len(v) for v in load(file.stem).values() if isinstance(v,list))
  js=raw.split('<script>')[1].split('</script>')[0]
  env="""const qtest={value:''}, dsTest=[{textContent:'test AGY event'},{textContent:'other'}], btn={},location={hash:''};
 const document={querySelector:()=>qtest,querySelectorAll:x=>x==='details'?dsTest:[],getElementById:x=>x?(btn[x]??={}):null};"""
  test="""qtest.value='agy  EVENT';qtest.oninput();btn.expand.onclick();if(!dsTest[0].open||!dsTest[1].hidden)throw Error('filter');btn.collapse.onclick();if(dsTest[0].open)throw Error('collapse');"""
  subprocess.run(['bun','-'],input=env+js+test,text=True,check=True)
for name,p in pages.items():
 for link in p.links:
  f,_,frag=link.partition('#');f=f or name
  assert (here/f).is_file() and (not frag or unquote(frag) in pages[f].ids),(name,link)
print('Verified',len(pages),'HTML pages,',sum(len(p.links) for p in pages.values()),'local links, search and expand/collapse')
from collections import Counter
import trace
trace.check()
p,o=load('process-map'),load('operations')
assert p['steering']==o['steering'] and len(p['steering'])==13
for r in p['steering']:
 for site in r['sites']:
  if 'asar / ' in site:
   archive,path=site.split(' / ');member,offset=path.rsplit(' @ ',1)
   assert 0<=int(offset)<sizes[archive,member]
  elif site.startswith('AGY @ '):assert 0<int(site.split('@ ')[1])<len(b)
assert len(p['areas'])==8 and sum(len(g['topics']) for g in p['areas'])==23
for f,h in p['seatd_files'].items():assert digest(seat.parents[2]/f)==h,f
for x in p['direct_calls']:assert trace.call(x['offset'])==x['callee']
assert p['agy_sha256']==a['sha256']==o['sources']['agy']
assert p['desktop_archives']==d['archives']==o['sources']['desktop']
for file in ['operations','process-map']:
 for ext in ['html','json']:
  txt=(here/(file+'.'+ext)).read_text()
  assert not re.search(r'acp|/home/|Bearer [\w-]{15,}|[\w.+-]+@[\w.-]+\.[a-z]{2,}|sk-[a-zA-Z0-9_-]{18,}',txt,re.I),file
def key(r):return (r['group'],r['direction'],r['name'])
def ref(r):
 f,frag=r['href'].split('#',1);assert frag in pages[f].ids,r['href']
source_d={(g,r.get('direction',''),r['name']) for g,v in d.items() if isinstance(v,list) for r in v}
source_a=set()
for g in ['stream','hooks','commands','flags','wire_types','hook_types','transport','management','print_commands','interactive']:
 for r in a[g]:
  if g=='wire_types' and not r['name'].split('.')[0] in {'steps','printmode'}:continue
  if r['name'] in {'acp','ACP stdio'}:continue
  way='launch' if g=='transport' and r['name']=='resume and discovery' else r.get('direction','')
  source_a.add((g,way,r['name']))
ids=set()
for which,src,other in [('desktop',source_d,source_a),('native',source_a,source_d)]:
 rows=o[which+'_rows'];keys=[key(r['source']) for r in rows]
 assert len(rows)==len(src)==len(set(keys)),which
 assert set(keys)==src,(set(keys)-src,src-set(keys))
 assert Counter(r['source']['group'] for r in rows)==o['counts'][which]
 for r in rows:
  assert r['id'] not in ids and r['id'] in pages['operations.html'].ids
  ids.add(r['id']);ref(r['source'])
  assert r['action'] and r['confirmation'] and r['classification'] and r['source']['sites']
  assert r['projection']['mechanism']
  for x in r['projection']['references']:
   assert tuple(x['key']) in other,x
   ref(x)
  if which=='desktop':assert r['operation']['type']==r['intent']
assert len(ids)==o['counts']['total']==734
assert len({r['intent'] for r in o['desktop_rows']})==len(o['desktop_rows'])
assert {r['direction'] for r in d['frames'] if r['name']=='user'}=={D,C}
assert {'send_now','quick_reply'}<=set(next(r['fields'] for r in d['frames'] if r['name']=='user' and r['direction']==D))
assert 'before_message_uuid' in next(r['fields'] for r in d['controls'] if r['name']=='update_queued_message')
print('Map verified 8 areas, 23 grouped operations, 13 steering stages,',len(p['seatd_files']),'local source files')
print('Exact source set equality',len(source_d),'Desktop,',len(source_a),'native, 0 missing, 0 extra, 0 duplicate IDs')
raw=(here/'operations.html').read_text()
js=raw.split('<script>')[1].split('</script>')[0]
records=[]
for m in re.finditer(r'<details id="([^"]+)" data-origin="([^"]+)" data-group="([^"]+)" data-status="([^"]+)" data-direction="([^"]*)" data-area="([^"]+)">(.+?)</details>',raw,re.S):
 i,side,g,status,direction,area,content=m.groups()
 records.append(dict(id=i,tagName='DETAILS',dataset=dict(origin=side,group=g,status=status,direction=direction,area=area),textContent=re.sub('<[^>]+>',' ',content)))
assert len(records)==len(ids)
setup="""const records=RECORDS, location={hash:''}, controls={},document={querySelectorAll:()=>records,getElementById:key=>controls[key]??={value:''}};
for(const row of records){row.scrollIntoView=()=>row.seen=true;controls[row.id]=row}""".replace('RECORDS',json.dumps(records))
test="""function check(n){if(records.filter(r=>!r.hidden).length!==n)throw Error('result count '+n)}
check(734);$('origin').value='desktop';$('group').value='controls';$('group').onchange();check(127);
$('direction').value='CLI → Desktop';$('direction').onchange();check(15);
$('query').value='MCP_MESSAGE   server_name';$('query').oninput();check(1);
$('open').onclick();if(!records.find(r=>!r.hidden).open)throw Error('expand');
$('close').onclick();if(records.some(r=>r.open))throw Error('collapse');
$('reset').onclick();check(734);$('origin').value='agy';$('group').value='hooks';searchRows();check(6);
location.hash='#desktop/controls/out/update_queued_message';followRow();const r=$(location.hash.slice(1));if(!r.open||!r.seen||r.hidden)throw Error('link');"""
subprocess.run(['bun','-'],input=setup+js+test,text=True,check=True)
print('Operation filters verified against all rendered rows, including direction, multiword search, reset, expand and deep links')
