"""Exercise production UTF-8 stream framing and isolated capture with a real private anonymous pipe."""
import os, tempfile, json, subprocess, shutil, sys
from matrix import write_frame, repo, encode, fresh, check
from tool_trials import build
from pathlib import Path
from hashlib import sha256

inspect=r'''
import {directLines} from "./apps/pipe/src/stream/direct-lines.service.ts";
import {setup} from "./apps/pipe/src/drivers/agy/_desktop-scenes.adapter.ts";
const scope=setup(Bun.env.HOME+"/run");
const digest=s=>new Bun.CryptoHasher("sha256").update(s).digest("hex");
async function* pieces(){
  const input=await Bun.stdin.bytes();
  // Re-cut the bytes mid-codepoint regardless of the OS's coalescing.
  for(let i=0;i<input.length;i+=4096)yield input.subarray(i,i+4096);
}
try{
  for await(const frame of directLines(pieces(),()=>{throw Error("invalid frame")})){
    const row=scope.client.malformed("framing",frame);
    const effect=scope.effects.at(-2)?.value;
    if(row.disposition!=="isolated" || effect?.channel!=="registration")throw Error("missing isolated effect");
    console.log(JSON.stringify({wire:digest(frame+"\n"),manifest:effect.manifests,received:row.received.tools.manifests}));
  }
}finally{await scope.client.close();}
'''
def trial(length):
    payload=build('Boundary','TRAILING_MARKER',0)
    tool=payload['sdkMcpServerManifests']['Boundary']['toolsListResult']['tools'][-1]
    uid=fresh()
    def raw():
        return (encode('tools',payload=payload,id=uid)+'\n').encode()
    tool['description']='\\line"\n🧪世界\nTRAILING_MARKER'
    stub=raw()
    if length>8192:
        prefix=4095-stub.index('🧪'.encode())
        tool['description']='a'*prefix+tool['description'].replace('世界','世界'+'b'*(length-len(stub)-prefix))
    else:tool['description']='A'*(length-len(stub))+tool['description']
    framed=raw()
    check(len(framed)==length and (length<=8192 or framed[4095:4099]=='🧪'.encode()),'wrong boundary')
    with tempfile.TemporaryDirectory() as home:
        Path(home,'run').mkdir(mode=0o700)
        p=subprocess.Popen([shutil.which('bun'),'-e',inspect],stdin=subprocess.PIPE,stdout=subprocess.PIPE,cwd=repo,env={'HOME':home},bufsize=0)
        try:
            writes=write_frame(p.stdin.fileno(),framed)
            p.stdin.close()
            output=p.stdout.read()
            check(p.wait()==0,'failed to capture')
        finally:
            p.stdout.close()
            if p.poll() is None:p.terminate();p.wait()
    row=json.loads(output)
    check(row['wire']==sha256(framed).hexdigest() and row['manifest']==row['received']==payload['sdkMcpServerManifests'],'changed bytes or metadata')
    return {'bytes_including_lf':length,'writes':writes,'bytes_equal':True,'schema_and_description_equal':True,'split_unicode':length>8192}
def duplex():
    # The child must complete a large write before attempting any read.
    raw=b"".join((json.dumps({"number":i,"nested":["🧪"*95000]},ensure_ascii=False)+"\n").encode() for i in range(3))
    out=bytearray()
    with subprocess.Popen([sys.executable,"-I","-S","-c",'import sys;sys.stdout.buffer.write(b"!"*2097152);sys.stdout.flush();sys.stdout.buffer.write(sys.stdin.buffer.read())'],
                           stdin=subprocess.PIPE,stdout=subprocess.PIPE,bufsize=0) as p:
        writes=write_frame(p.stdin.fileno(),raw,p.stdout.fileno(),out.extend)
        p.stdin.close()
        out.extend(p.stdout.read())
        check(p.wait()==0 and out==b"!"*2097152+raw and writes>1,"duplex mismatch")
    for n in [0,512]:
        with subprocess.Popen([sys.executable,"-I","-S","-c","import os;data=os.read(0,"+str(n)+");os.close(0);os.write(1,data or b'!')"],
                               stdin=subprocess.PIPE,stdout=subprocess.PIPE,bufsize=0) as p:
            if not n:check(p.stdout.read(1)==b'!',"missing close")
            try:write_frame(p.stdin.fileno(),raw)
            except BrokenPipeError:pass
            else:raise AssertionError("broken writer reported success")
            check(p.stdout.read()==raw[:n] and p.wait()==0,"unexpected prefix")
    return {"duplex_bytes":len(raw),"writes":writes,"frames":3,"broken_at":[0,512],"exact":True}

if __name__=='__main__':
    results=[trial(n) for n in (4095,4096,4097,16384,262144,1048577)]
    check(results[-1]['writes']>1,'no backpressure exercised')
    print(json.dumps(results+[duplex()]))
