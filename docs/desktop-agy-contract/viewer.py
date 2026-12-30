from pathlib import Path
import html,json
here=Path(__file__).resolve().parent
e=html.escape
style='''*{box-sizing:border-box}body{max-width:74rem;margin:auto;padding:3vw 4vw 6rem;font:16px/1.54 system-ui;background:#faf9f5;color:#182f36}h1{line-height:1.15;font-size:clamp(2rem,4vw,3rem);margin:.55em 0}a,summary{color:#00675c}a{margin-right:1em;text-underline-offset:3px}summary{cursor:pointer;display:flex;align-items:baseline;gap:.6rem;flex-wrap:wrap;padding:.7rem 0}summary:before{content:'+'}details[open]>summary:before{content:'−'}details{border-bottom:1px solid #c7d0ce;scroll-margin-top:9rem}details[open]{background:#fff;padding:0 1em 1em}p{max-width:85ch}code,pre,small{overflow-wrap:anywhere}code{font-size:.93em}pre{white-space:pre-wrap;font-size:.86em;background:#f1f3ee;padding:1em}small{color:#53676a}summary small{margin-left:auto}input,button{font:inherit;padding:.5em;border:1px solid #93aaa5;border-radius:.3rem;background:white}button{cursor:pointer}input{flex:1;min-width:10em}nav{display:flex;gap:.5em;align-items:center;position:sticky;z-index:2;top:0;background:#faf9f5;padding:.8em 0;flex-wrap:wrap}section{scroll-margin-top:8rem}h2{margin:1.8em 0 .35em}summary code{font-weight:bold}header{border-bottom:1px solid #c7d0ce;padding-bottom:.7em}aside{margin:1.2em 0;padding:1px 1.2rem;border-left:4px solid #c58030;background:#f6f0df}a:hover,summary:hover{text-decoration:underline}address{font-style:normal;font-size:.86em;color:#4a6360}article{padding-top:.5em}ul{padding-left:1.3rem}li{margin-bottom:.35em}'''
def head(title):
 return f'''<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{e(title)}</title><style>{style}</style><body><header><a href="index.html">Protocol atlas</a> <a href="process-map.html">Process map</a> <a href="operations.html">Operations</a> <a href="desktop.html">Claude Desktop</a> <a href="agy.html">Antigravity CLI</a></header><main><h1>{e(title)}</h1>'''
def render(file,title,intro,counts,sections):
 out=[head(title),'<small>LOCAL EVIDENCE &nbsp; / &nbsp; <a href="'+file+'.json">Machine-readable JSON</a></small>',intro,'<p>'+e(counts)+'</p>','<article>']
 for i,(label,rows) in enumerate(sections):
  out.append(f'<a href="#s{i}">{e(label)} ({len(rows)})</a> ')
 out.append('''</article><nav><input id="q" type="search" placeholder="Search names, fields, conditions or evidence" aria-label="Search"><small id="t"></small><button id="expand">Expand</button><button id="collapse">Collapse</button></nav>''')
 ids=set()
 for i,(label,rows) in enumerate(sections):
  out.append(f'<section id="s{i}"><h2>{e(label)}</h2>')
  for row in rows:
   name=row['name'];id='-'.join(row.get('id',name).split())
   if id in ids:id='s'+str(i)+'-'+id
   assert id not in ids;ids.add(id)
   out.append(f'<details id="{e(id)}"><summary><code>{e(name)}</code><small>{e(row.get("direction",""))} &nbsp; {e(row.get("evidence",""))}</small></summary>')
   for key in ['condition','description','reply','notes','seatd']:
    if row.get(key):out.append('<p>'+('<strong>Reply </strong>' if key=='reply' else '<strong>seatd </strong>' if key=='seatd' else '')+e(row[key])+'</p>')
   if 'takes_value' in row:out.append('<small>'+('Takes a value' if row['takes_value'] else 'Switch')+'</small>')
   if row.get('fields') or row.get('open_fields'):
    out.append('<pre>'+e(' · '.join(row.get('fields',[])))+(' + open fields' if row.get('open_fields') else '')+'</pre>')
   for key in ['shape','request','response','values','example']:
    if row.get(key):out.append('<small>'+key.upper()+'</small><pre>'+e(json.dumps(row[key],indent=2,ensure_ascii=False))+'</pre>')
   for site in row.get('sites',[]):
    if isinstance(site,dict):
     suffix=(' · '+', '.join(site['keys'])) if site.get('keys') else ''
     if site.get('spread'):suffix+=' · open spread'
     site=f'{site["kind"]} · {site["archive"]} / {site["member"]} @ {site["offset"]}'+suffix
    out.append('<address>'+e(site)+'</address>')
   out.append(f'<a href="#{e(id)}">Permalink</a></details>')
  out.append('</section>')
 out.append('''</main><script>
const q=document.querySelector('#q'), ds=[...document.querySelectorAll('details')], groups=[...document.querySelectorAll('section')];
function filter(){let words=q.value.toLowerCase().trim().split(/\\s+/);for(const d of ds)d.hidden=!words.every(w=>d.textContent.toLowerCase().includes(w));for(const g of groups)g.hidden=!g.querySelector('details:not([hidden])');document.querySelector('#t').textContent=ds.filter(d=>!d.hidden).length+' / '+ds.length}
q.oninput=filter;for(const id of ['expand','collapse'])document.getElementById(id).onclick=()=>ds.filter(d=>!d.hidden).forEach(d=>d.open=id==='expand');
function focusHash(){let d=document.getElementById(decodeURIComponent(location.hash.slice(1)));if(d){q.value='';filter();if(d.tagName==='DETAILS')d.open=true;d.scrollIntoView()}}
onhashchange=focusHash;filter();focusHash();</script></body></html>''')
 (here/(file+'.html')).write_text('\n'.join(line.rstrip() for line in out))
