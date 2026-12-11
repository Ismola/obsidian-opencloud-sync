/** Loopback protocol peer, modeled from OpenCloud v9.3.0 clientlog and sse. */
import { createServer,type ServerResponse } from 'node:http';
import { SSE_PATH } from '../src/sync/sse';
export class SseFixture {
  readonly connections=new Set<ServerResponse>();opens=0;closed=0;frames=0;status=200;url='';
  readonly authorization='Basic '+Buffer.from('test-user:fake').toString('base64');
  private server=createServer((request,response)=>{
    if(request.url!==SSE_PATH){response.writeHead(501).end();return;}
    this.opens++;
    if(request.headers.authorization!==this.authorization){response.writeHead(401).end();return;}
    if(this.status!==200){response.writeHead(this.status).end();return;}
    response.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Access-Control-Allow-Origin':'*'});response.flushHeaders();this.connections.add(response);
    response.on('close',()=>{this.connections.delete(response);this.closed++;});
  });
  async start():Promise<void>{await new Promise<void>(resolve=>this.server.listen(0,'127.0.0.1',resolve));const address=this.server.address();if(!address||typeof address==='string')throw Error('No loopback port');this.url='http://127.0.0.1:'+address.port+SSE_PATH;}
  send(event:string,data:object,id=''):void {this.raw(`id: ${id}\r\ndata: ${JSON.stringify(data)}\r\nevent: ${event}\r\n\r\n`);}
  raw(frame:string):void {this.frames++;const bytes=Buffer.from(frame);for(const response of this.connections){const split=Math.min(19,bytes.length);response.write(bytes.subarray(0,split));response.write(bytes.subarray(split));}}
  disconnect():void {for(const response of this.connections)response.end();}
  async close():Promise<void>{this.disconnect();this.server.closeAllConnections();await new Promise<void>(resolve=>this.server.close(()=>resolve()));}
}
