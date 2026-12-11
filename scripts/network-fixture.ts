/** Real loopback HTTP around the indexed WebDAV fixture, with controlled links. */
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliCompressSync } from 'node:zlib';
import type { Transport, TransferRequest } from '../src/types';
import { IndexedDav } from './indexed-dav';
export interface Link {
  name:string;online:boolean;rttMs:number;bytesPerSecond:number;sequence:number;
  before:number;after:number;overload:number;truncated:number;calls:number;bytes:number;
  faults:Record<string,number>;inFlight:number;maximum:number;prime:boolean;
  transformDownloads?:boolean;
}
export const link=(name:string,rttMs=0,bytesPerSecond=0):Link=>({name,online:true,rttMs,bytesPerSecond,sequence:0,before:0,after:0,overload:0,truncated:0,calls:0,bytes:0,faults:{},inFlight:0,maximum:0,prime:true});
export class NetworkFixture {
  readonly remote=new IndexedDav();readonly links:Link[]=[];
  private held:{response:ServerResponse;finish:()=>void}[]=[];
  hangClient=-1;hangPath='';private endpoint='';
  private server=createServer(async(request,response)=>{
    try {
      const match=/^\/client\/(\d+)\/(.*)$/.exec(request.url??'');if(!match){response.writeHead(501).end();return;}
      const client=Number(match[1]),profile=this.links[client]!;profile.inFlight++;profile.maximum=Math.max(profile.maximum,profile.inFlight);
      try {
        const path=decodeURIComponent(match[2]!);const method=request.method!;
        const fail=(kind:string)=>{profile.faults[kind]=(profile.faults[kind]??0)+1;response.destroy();};
        const sequence=++profile.sequence;const jitter=(sequence*17%11)/10;
        await delay(profile.rttMs*(.35+jitter*.2));
        if(profile.before&&sequence%11===0){profile.before--;fail('disconnect_before_server');return;}
        if(profile.overload&&sequence%13===0){profile.overload--;profile.faults.overload=(profile.faults.overload??0)+1;response.writeHead(sequence%2?503:429,{'Retry-After':'0.01'}).end();return;}
        const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));
        const headers:Record<string,string>={};for(const name of ['Depth','Destination','Overwrite','If-Match','Content-Type','Accept-Encoding','Cache-Control']){const value=request.headers[name.toLowerCase()];if(typeof value==='string')headers[name]=value;}
        const raw:TransferRequest={method,url:this.remote.root+match[2],headers};if(chunks.length){const bytes=Buffer.concat(chunks);raw.body=bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength) as ArrayBuffer;}
        const result=await this.remote.transport(raw);
        if(profile.transformDownloads&&method==='GET'&&result.status===200&&headers['Accept-Encoding']!=='identity'){
          result.headers={...result.headers,etag:'W/'+result.headers.etag,'content-encoding':'br'};
          const compressed=brotliCompressSync(new Uint8Array(result.data));result.data=compressed.buffer.slice(compressed.byteOffset,compressed.byteOffset+compressed.byteLength) as ArrayBuffer;
          profile.faults.transformed_download=(profile.faults.transformed_download??0)+1;
        }
        const committed=result.status>=200&&result.status<300&&['PUT','MOVE','DELETE'].includes(method);
        if(profile.after&&committed&&sequence%3===0){profile.after--;fail('disconnect_after_commit');return;}
        const finish=()=>{response.writeHead(result.status,result.headers);response.end(Buffer.from(result.data));};
        if(this.hangClient===client&&path===this.hangPath){this.held.push({response,finish});return;}
        const transferMs=profile.bytesPerSecond?result.data.byteLength/profile.bytesPerSecond*1000:0;
        await delay(profile.rttMs/2+transferMs);
        profile.bytes+=result.data.byteLength;
        if(profile.truncated&&method==='GET'&&result.status===200&&sequence%7===0){profile.truncated--;profile.faults.truncated_body=(profile.faults.truncated_body??0)+1;response.writeHead(200,{...result.headers,'content-length':String(result.data.byteLength)});response.flushHeaders();response.write(Buffer.from(result.data).subarray(0,Math.max(1,Math.floor(result.data.byteLength/2))));await delay(1);response.destroy();return;}
        finish();
      }finally{profile.inFlight--;}
    }catch{response.destroy();}
  });
  async start():Promise<void>{await new Promise<void>(resolve=>this.server.listen(0,'127.0.0.1',resolve));const address=this.server.address();if(!address||typeof address==='string')throw Error('No loopback port');this.endpoint='http://127.0.0.1:'+address.port;}
  add(profile:Link):Transport {
    const id=this.links.push(profile)-1;
    return async request=>{
      if(!profile.online){profile.faults.offline=(profile.faults.offline??0)+1;throw Error('Controlled offline link');}
      profile.calls++;
      if(profile.prime)return this.remote.transport(request);
      const suffix=new URL(request.url).pathname.slice(new URL(this.remote.root).pathname.length);
      const response=await fetch(this.endpoint+'/client/'+id+'/'+suffix,{method:request.method,headers:request.headers,body:request.body,signal:AbortSignal.timeout(35000)});
      return {status:response.status,headers:Object.fromEntries(response.headers.entries()),data:await response.arrayBuffer()};
    };
  }
  get heldCount():number{return this.held.length;}
  release():void{this.hangClient=-1;for(const held of this.held)if(!held.response.destroyed)held.finish();this.held=[];}
  async close():Promise<void>{this.release();this.server.closeAllConnections();await new Promise<void>(resolve=>this.server.close(()=>resolve()));}
}
