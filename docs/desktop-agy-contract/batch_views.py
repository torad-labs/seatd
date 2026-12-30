"""Rebuild the two views from saved stages. No owner launch or credential access."""
from collections import Counter
import argparse,json,os,re
from functools import lru_cache
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
from batch_report import render
from build import index
from viewer import here

class Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids=set()
        self.links=[]
        self.cases=0
    def handle_starttag(self,tag,pairs):
        attrs=dict(pairs)
        if 'href' in attrs:self.links.append(attrs['href'])
        if 'id' in attrs:
            assert attrs['id'] not in self.ids,attrs['id']
            self.ids.add(attrs['id'])
        if tag=='details' and 'data-phase' in attrs:self.cases+=1

@lru_cache(None)
def parse(path):
    links=Links()
    links.feed(path.read_text())
    return links

def inspect(page):
    links=parse(page)
    for raw in links.links:
        link=urlsplit(raw)
        assert link.scheme in ('','file')
        target=page.parent/unquote(link.path or page.name)
        assert target.exists(),raw
        if link.fragment:assert unquote(link.fragment) in parse(target).ids,raw
    return len(links.links)

def read(path):return json.loads(path.read_text())

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('batch',type=Path)
    src=parser.parse_args().batch.absolute()
    assert src.resolve()==src and src.stat().st_uid==os.getuid() and not src.stat().st_mode&0o077
    assert src.name.startswith('batch-') and (src/'end.json').is_file() and src.parent!=here
    archives={p:read(here/(p+'.json')) for p in ('operations','desktop','agy')}
    lookup=read(here/'tool-lookup.json')
    for name,archive in archives.items():
        assert archive['tool_lookup']['entries']==lookup[name]
    ops=archives['operations']
    entries={r['id']:r for r in ops['desktop_rows']+ops['native_rows']}
    assert len(entries)==len(ops['desktop_rows'])+len(ops['native_rows'])==734
    for ident,value in lookup['operations'].items():assert entries[ident]['tool_lookup']==value
    assert len(lookup['operations'])==14
    render(src)
    render(src,portable=True)
    index()
    public=read(here/'behavior.json')
    private=read(src/'behavior.json')
    for key in ('totals','history_count','helium','fresh','reused','by_mode','controls','inventory','drift'):
        assert public[key]==private[key]
        print(key,public[key])
    assert not private['drift']
    for phase,counts in public['totals'].items():
        assert Counter(counts)==Counter(public['fresh'][phase])+Counter(public['reused'][phase])
    for page in (here/'behavior.html',src/'behavior.html'):
        pane=parse(page)
        dataset=read(page.with_suffix('.json'))
        cases=dataset['cases']
        assert len(cases)==len({row['case_id'] for row in cases})
        assert all(row.get('source_digest') for row in cases)
        assert set(entries)=={row['id'] for row in dataset['catalog']} and set(entries)<=pane.ids
        assert pane.cases==len(entries)+len(cases)
        print('Behavior links',inspect(page),'unique cases',len(cases),'catalog',len(entries))
    print('Lookup links',inspect(here/'tool-lookup.html'),'index',inspect(here/'index.html'))
    for page in ('index.html','tool-lookup.html','tool-lookup.json','behavior.json','behavior.html'):
        text=(here/page).read_text()
        assert not re.search(r'/home/|/var/tmp/|file://|/tmp/|Bearer |(?<![a-z])[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}|[\w.-]+@[\w.-]+\.[a-z]{2,}',text),page

if __name__=='__main__':main()
