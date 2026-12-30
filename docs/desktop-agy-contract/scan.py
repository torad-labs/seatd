from inspect_sources import *
import re
agy=Path(os.environ.get('AGY_BIN',home/'.local/bin/agy'))
b=mapping(agy)
assert hashlib.sha256(b).hexdigest()=='effda63696d55f797d5035dcbb36337b02d74ac627c1d01ea2919feef2007056', 'Unrecognized AGY binary'
def matches(p,a=286000000,z=305000000):
 return re.compile(p).finditer(b,a,z)
def types(pattern):
 return [(m.start(),m[0].decode()) for m in matches(rb'\*'+pattern+rb'[A-Za-z0-9_]+\b')]
start=0x109c6810
reloc={a-0x200000:v-0x200000 for a,r,v in struct.iter_unpack('<QQq',memoryview(b)[0xa380:0xa380+0x1ffc650]) if 0x10bc6810<=a<0x12a76620}
def u32(i):return struct.unpack_from('<I',b,i)[0]
def vu(i):
 n=0;h=0
 while True:
  j=b[i];i+=1;n+=(j&127)<<h;h+=7
  if j<128:return i,n
def name(i):
 p,n=vu(i+1);return b[p:p+n].decode(errors='ignore')
def gotype(i):return name(start+u32(i+40)).removeprefix('*') if b[i+20]&2 else name(start+u32(i+40))
def structs():
 for j in range(start,0x12876620,8):
  if b[j+23]&31==25 and b[j+21] in (1,2,4,8) and b[j+22]==b[j+21] and u32(j+64)==u32(j+72) and u32(j+64)<1024 and j+56 in reloc and u32(j+40)<0x1e04f88:
   yield gotype(j),j
def fields(j):
 for i in range(reloc[j+56],reloc[j+56]+24*u32(j+64),24):
  v=reloc[i];p,n=vu(v+1);tag=''
  if b[v]&2:
   k,t=vu(p+n);tag=b[k:k+t].decode(errors='ignore')
  yield name(v),gotype(reloc[i+8]),tag,v
def gofuncs():
 base=0x58e14f0; text=0xa121080
 for i in range(0x42719):
  j,x,k=struct.unpack_from('<III',b,base+8*i)
  v=0x20082a8+u32(base+x+4)
  if b[v:v+31].startswith(b'google3/third_party/jetski/cli/'):
   yield b[v+31:b.find(b'\0',v)].decode(errors='ignore'),j+text,k+text,v
def literals(a,z):
 for m in matches(rb'(?:\x48|\x4c)\x8d[\x05\x0d\x15\x1d\x25\x2d\x35\x3d]([\s\S]{4})',a,z):
  j=m.end()+struct.unpack_from('<i',b,m.start()+3)[0]
  if 151000000<=j<166000000:
   n=re.search(rb'[\xb8-\xbf](.\x00\x00\x00)',b[m.end():m.end()+12],re.S)
   yield m.start(),j,b[j:j+(n[1][0] if n else 26)].decode(errors='ignore')
def words(a,z):
 return [(m.start(),m[0].decode()) for m in matches(rb'[a-zA-Z_/$]{4,}',a,z)]
