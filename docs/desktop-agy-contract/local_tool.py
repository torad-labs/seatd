"""Inert MCP test tool. Serves one generated inventory via local stdio or a private loopback server."""
from pathlib import Path
import sys,json
from http.server import BaseHTTPRequestHandler,HTTPServer
doc=json.loads(Path(sys.argv[1]).read_text())
log=Path(sys.argv[2])
def rpc(m):
    method=m.get('method')
    row=method if method in ('initialize','notifications/initialized','tools/list','tools/call') else 'other'
    if method=='initialize':result=doc['manifest']['initializeResult']
    elif method=='tools/list':result=doc['manifest']['toolsListResult']
    elif method=='tools/call':
        body=m['params']
        ok=body.get('name')=='omega' and body.get('arguments')==doc['answer']
        row='match' if ok else 'wrong'
        result={'content':[{'type':'text','text':doc['result'] if ok else 'Invalid'}],'isError':not ok}
    else:result=None
    with log.open('a') as f:print(row,file=f)
    if 'id' in m:
        body={'result':result} if result is not None else {'error':{'code':-32601,'message':'Unsupported'}}
        return dict(jsonrpc='2.0',id=m['id'],**body)
class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path!='/mcp':self.send_error(404);return
        result=rpc(json.loads(self.rfile.read(int(self.headers.get('Content-Length','0')))))
        body=json.dumps(result).encode() if result else b''
        self.send_response(200 if body else 202);self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
    def log_message(self,*_):pass
if sys.argv[3:]==['--http']:
    with HTTPServer(('127.0.0.1',0),Handler) as server:
        print(server.server_port,flush=True)
        server.serve_forever()
elif not sys.argv[3:]:
    for line in sys.stdin:
        response=rpc(json.loads(line))
        if response:print(json.dumps(response),flush=True)
