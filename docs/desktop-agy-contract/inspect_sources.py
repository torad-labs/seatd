from pathlib import Path
import json,struct,mmap,hashlib
home=Path.home()
import os
base=Path(os.environ.get('CLAUDE_DESKTOP_RESOURCES','/usr/lib/claude-desktop/resources'))
def mapping(p):
 with open(p,'rb') as f:return mmap.mmap(f.fileno(),0,access=mmap.ACCESS_READ)
def members(p):
 b=mapping(p)
 _,size,_,n=struct.unpack('<4I',b[:16])
 def descend(x,k):
  if 'files' in x:
   for key,y in x['files'].items():yield from descend(y,k+'/'+key)
  elif 'offset' in x:
   pos=8+size+int(x['offset'])
   yield k[1:],pos,b[pos:pos+x['size']]
 yield from descend(json.loads(b[16:16+n]),'')
