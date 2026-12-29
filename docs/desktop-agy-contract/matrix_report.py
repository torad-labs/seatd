"""Public evidence uses fixed outcome labels, local catalog keys and counts only."""
import json, html
from collections import Counter
from viewer import here, head
E=html.escape
class Report:
 def __init__(self,src,catalog):
    self.notes=[];self.rows={};self.controls={};self.src=src
    offline={r['id']:r for r in src['rows']}
    for r in catalog['desktop_rows']+catalog['native_rows']:
        k=r['id'];q=r['source'];o=offline.get(k,{})
        scope=q['group']
        if scope in ('controls','frames','system','nested','stream','hooks','routing','capabilities'):
            status='not observed'
            if k.startswith('desktop/controls/in/'):
                status='host only' if o['status']=='host only' else 'no native producer' if o['status']=='no native producer' else 'no callback observed'
        else:status='inventory'
        self.rows[k]=dict(id=k,name=q['name'],direction=q['direction'],group=scope,scope=r['classification'],offline=o.get('status','reference'),status=status,reason=o.get('note') if scope=='controls' else r['action'],checks=[])
    assert len(self.rows)==734
 def add(self,key,status,why,**facts):
    if key not in self.rows:raise ValueError('unindexed evidence')
    x=self.rows[key]
    x['checks'].append(dict(status=status,reason=why,**facts))
    if x['status']!='failed':x['status']=status
 def save(self,stage):
    c=Counter(r['status'] for r in self.rows.values())
    out=dict(stage=stage,mode='real native process · only Desktop is mocked',counts=dict(c),controls=dict(Counter(r['status'] for k,r in self.rows.items() if k.startswith('desktop/controls/out/'))),scenarios=self.notes,rows=list(self.rows.values()))
    (here/'matrix.json').write_text(json.dumps(out,ensure_ascii=False,indent=2)+'\n')
    page=[head('Native matrix'),'<h1>Desktop → seatd → AGY</h1><p><a href="matrix.json">Sanitized evidence</a><a href="offline.html">Independent Desktop comparison</a><a href="live.html">Earlier trials</a></p><aside><b>'+E(stage)+'</b><p>Direct, opt-in native route. Only the Desktop caller is mocked. Native evidence requires a real observation. A local error can prove safe rejection, never AGY execution. Inventory rows describe launch options, schemas, other transports or host features.</p></aside><p>'+E(' · '.join(str(n)+' '+k for k,n in c.items()))+'</p>']
    for note in self.notes:
        page.append('<details open><summary>'+E(note['case'])+' · '+E(note['status'])+'</summary><pre>'+E(json.dumps(note,indent=2,ensure_ascii=False))+'</pre></details>')
    page.append('<nav><input type="search" aria-label="Search" placeholder="Operation, direction or evidence"><select aria-label="Result"><option value="">All outcomes</option>'+''.join('<option>'+E(k)+'</option>' for k in sorted(c))+'</select><b id="count"></b></nav>')
    for k,r in self.rows.items():
        page.append('<details id="'+E(k)+'" data-status="'+E(r['status'])+'"><summary>'+E(k)+' · '+E(r['status'])+'</summary><p><a href="operations.html#'+E(k)+'">Source mapping</a> '+E(r['reason'] or '')+'</p><pre>'+E(json.dumps(r['checks'],indent=2,ensure_ascii=False))+'</pre></details>')
    page.append("""<script>
const q=document.querySelector('input'),s=document.querySelector('select'),rows=[...document.querySelectorAll('[data-status]')];
function filter(){let n=0;for(const r of rows){r.hidden=!!(s.value&&r.dataset.status!==s.value)||!r.textContent.toLowerCase().includes(q.value.toLowerCase());if(!r.hidden)n++}document.getElementById('count').textContent=n+' / '+rows.length}
function jump(){const r=document.getElementById(decodeURIComponent(location.hash.slice(1)));if(r?.tagName==='DETAILS'){s.value=q.value='';filter();r.open=true;r.scrollIntoView()}}
q.oninput=s.onchange=filter;onhashchange=jump;filter();jump()</script></main></body></html>""")
    (here/'matrix.html').write_text(''.join(page))
    print(stage,c,out['controls'],flush=True)
