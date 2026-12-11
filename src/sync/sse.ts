import { systemClock } from './config';
import type { Clock } from './config';

export const SSE_PATH='/ocs/v2.php/apps/notifications/api/v1/notifications/sse';
export interface SseMessage {event:string;data:string;id:string}
export type SseStatus='DISABLED'|'CONNECTING'|'CONNECTED'|'RECONNECTING'|'UNSUPPORTED'|'OFFLINE'|'ERROR';
export interface SseConnection {status:SseStatus;reason:string;reconnects:number;nextAttemptAt:number}
export type StreamFetch=(url:string,init:RequestInit)=>Promise<Response>;
const MAX_FRAME=262144;

/** WHATWG SSE framing. IDs are parsed, never treated as a replay guarantee. */
export class SseParser {
  private line='';private data:string[]=[];private size=0;private event='';private id='';private skipLf=false;
  constructor(private message:(event:SseMessage)=>void,private retry:(ms:number)=>void=()=>{}){}
  feed(text:string):void {
    for(const char of text){
      if(this.skipLf){this.skipLf=false;if(char==='\n')continue;}
      if(char==='\r'||char==='\n'){this.process(this.line);this.line='';this.skipLf=char==='\r';}
      else {this.line+=char;if(this.line.length+this.size>MAX_FRAME)throw new Error('SSE frame exceeds the size limit.');}
    }
  }
  private process(line:string):void {
    if(!line){if(this.data.length)this.message({event:this.event||'message',data:this.data.join('\n'),id:this.id});this.data=[];this.event='';this.size=0;return;}
    if(line.startsWith(':'))return;
    const split=line.indexOf(':'),field=split<0?line:line.slice(0,split);let value=split<0?'':line.slice(split+1);if(value.startsWith(' '))value=value.slice(1);
    if(field==='data'){this.data.push(value);this.size+=value.length+1;if(this.size>MAX_FRAME)throw new Error('SSE frame exceeds the size limit.');}
    else if(field==='event')this.event=value;
    else if(field==='id'&&!value.includes('\0'))this.id=value;
    else if(field==='retry'&&/^\d+$/.test(value))this.retry(Math.max(1000,Math.min(60000,Number(value))));
  }
}
export function sseEndpoint(server:string):string {
  const url=new URL(server);
  if(url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))throw new Error('SSE requires HTTPS.');
  if(url.username||url.password||url.search||url.hash)throw new Error('Use a server URL without embedded credentials or query parameters.');
  return url.toString().replace(/\/+$/,'')+SSE_PATH;
}
class StreamFailure extends Error {constructor(readonly reason:string,readonly permanent=false,readonly unsupported=false,readonly retryAfter=0){super(reason);}}

/** One authenticated streaming fetch at a time. All failures are sanitized. */
export class SseListener {
  connection:SseConnection={status:'DISABLED',reason:'',reconnects:0,nextAttemptAt:0};
  private running=false;private controller:AbortController|undefined;private retryTimer:ReturnType<typeof setTimeout>|undefined;
  private generation=0;private failures=0;private serverRetry=1000;private opened=false;
  constructor(private url:string,private authorization:string,private fetcher:StreamFetch|undefined,
    private message:(event:SseMessage)=>void,private changed:(state:SseConnection)=>void,
    private autoReconnect=true,private clock:Clock=systemClock){}
  start():void {if(this.running)return;this.running=true;this.failures=0;void this.connect(++this.generation);}
  stop(status:SseStatus='DISABLED'):void {
    this.running=false;this.generation++;this.controller?.abort();this.controller=undefined;
    if(this.retryTimer!==undefined)this.clock.clearTimeout(this.retryTimer);this.retryTimer=undefined;
    this.set(status,'',0);
  }
  restart():void {this.stop();this.start();}
  private set(status:SseStatus,reason='',nextAttemptAt=0):void {this.connection={...this.connection,status,reason,nextAttemptAt};this.changed({...this.connection});}
  private async connect(generation:number):Promise<void> {
    if(!this.running||generation!==this.generation)return;
    if(!this.fetcher||typeof AbortController==='undefined'||typeof TextDecoder==='undefined'){this.running=false;this.set('UNSUPPORTED','This WebView does not support authenticated streaming fetch.');return;}
    const current=()=>this.running&&generation===this.generation;
    const controller=this.controller=new AbortController();let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
    let deadline:ReturnType<typeof setTimeout>|undefined;
    const clearDeadline=()=>{if(deadline!==undefined)this.clock.clearTimeout(deadline);deadline=undefined;};
    const cancelReader=()=>{clearDeadline();if(reader)void reader.cancel().catch(()=>{});};
    controller.signal.addEventListener('abort',cancelReader,{once:true});
    let timedOut=false;const started=this.clock.now();let failure=new StreamFailure('The SSE connection was interrupted.');
    this.set(this.opened?'RECONNECTING':'CONNECTING',this.connection.reason);
    // Some proxies buffer headers. Hybrid polling stays active until we receive them.
    deadline=this.clock.setTimeout(()=>{timedOut=true;controller.abort();},30000);
    try {
      const response=await this.fetcher(this.url,{method:'GET',headers:{Authorization:this.authorization,Accept:'text/event-stream'},
        signal:controller.signal,credentials:'omit',redirect:'error',cache:'no-store',mode:'cors'});
      clearDeadline();
      if(!current()){void response.body?.cancel().catch(()=>{});return;}
      if(response.status!==200){
        void response.body?.cancel().catch(()=>{});
        const auth=[401,403].includes(response.status),unsupported=[204,404,405,410,501].includes(response.status);
        const after=response.headers.get('retry-after');let retryAfter=0;
        if(after){const n=Number(after);retryAfter=Number.isFinite(n)?n*1000:Date.parse(after)-this.clock.now();retryAfter=Math.max(0,Math.min(3600000,retryAfter||0));}
        throw new StreamFailure(auth?'SSE authentication was rejected. Check the app token.':unsupported?'This server does not provide a compatible SSE endpoint.':`SSE returned HTTP ${response.status}.`,auth,unsupported,retryAfter);
      }
      if(!/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type')??'')||!response.body?.getReader){void response.body?.cancel().catch(()=>{});throw new StreamFailure('The response is not a readable SSE stream.',false,true);}
      reader=response.body.getReader();this.opened=true;this.set('CONNECTED');
      const parser=new SseParser(message=>{if(current())this.message(message);},ms=>{this.serverRetry=ms;});
      const decoder=new TextDecoder();
      for(;;){const chunk=await reader.read();if(!current())return;if(chunk.done)break;parser.feed(decoder.decode(chunk.value,{stream:true}));}
      // An incomplete last frame is intentionally discarded, like EventSource.
    } catch(error) {if(error instanceof StreamFailure)failure=error;else if(timedOut)failure=new StreamFailure('SSE did not respond within 30 seconds.');}
    finally {
      clearDeadline();controller.abort();
      controller.signal.removeEventListener('abort',cancelReader);
      if(reader){void reader.cancel().catch(()=>{});try{reader.releaseLock();}catch{/* A canceled read can still be settling. */}}
      if(this.controller===controller)this.controller=undefined;
    }
    if(!current())return;
    if(this.clock.now()-started>=60000)this.failures=0;
    if(failure.permanent||!this.autoReconnect){this.running=false;this.set(failure.unsupported?'UNSUPPORTED':'ERROR',failure.reason);return;}
    const base=Math.max(this.serverRetry,Math.min(60000,1000*2**Math.min(this.failures++,6)));
    const delay=Math.max(failure.unsupported?60000:1000,failure.retryAfter,Math.min(60000,Math.round(base*(.8+this.clock.random()*.4))));
    const at=this.clock.now()+delay;this.connection.reconnects++;
    this.set(failure.unsupported?'UNSUPPORTED':'RECONNECTING',failure.reason,at);
    this.retryTimer=this.clock.setTimeout(()=>{this.retryTimer=undefined;void this.connect(generation);},delay);
  }
}
