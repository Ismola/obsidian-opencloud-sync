import test from 'node:test';
import assert from 'node:assert/strict';
import { SseListener,SseParser,sseEndpoint } from '../src/sync/sse';
import type { SseMessage,StreamFetch } from '../src/sync/sse';
import { RemoteEventFilter } from '../src/sync/events';
import { emptyState } from '../src/types';
import { basicAuthorization } from '../src/util';
import { FakeClock,flush,gate } from './sync-fixture';

const frame=(event='file-touched',data:object={spaceid:'storage$space',itemid:'item',etag:'"v2"'},id=''):SseMessage=>({event,data:JSON.stringify(data),id});
test('SSE parsing preserves fragmented multiline data, CR/LF, empty IDs and keepalive silence',()=>{
  const messages:SseMessage[]=[],retry:number[]=[];const parser=new SseParser(event=>messages.push(event),ms=>retry.push(ms));
  const body=': keepalive\r\nid: 7\r\nevent: file-touched\r\ndata: {"one":1,\r\ndata: "two":2}\r\n\r\nretry: 5\n\nid:\nevent: item-moved\ndata: {}\n\nid: bad\0id\ndata: \n\n';
  for(const char of body)parser.feed(char);
  assert.deepEqual(messages,[{event:'file-touched',id:'7',data:'{"one":1,\n"two":2}'},{event:'item-moved',id:'',data:'{}'},{event:'message',id:'',data:''}]);assert.deepEqual(retry,[1000]);
  parser.feed('data: unfinished');assert.equal(messages.length,3);
  assert.throws(()=>new SseParser(()=>{}).feed('data: '+'x'.repeat(262145)),/limit/);
});
test('endpoint security and shared Basic encoding reject unsafe server URLs without URL credentials',()=>{
  assert.equal(sseEndpoint('https://example.com/cloud/'),'https://example.com/cloud/ocs/v2.php/apps/notifications/api/v1/notifications/sse');
  for(const url of ['http://example.com','https://user:secret@example.com','https://example.com/?token=x','https://example.com/#token'])assert.throws(()=>sseEndpoint(url));
  assert.equal(basicAuthorization('álice','sëcret'),'Basic '+Buffer.from('álice:sëcret').toString('base64'));
});
test('filter scopes known spaces, keeps unknown events and never filters by the initiating user',()=>{
  const state=emptyState('test'),filter=new RemoteEventFilter('storage$space',state,()=>false,()=>true);filter.refresh();
  for(const event of ['postprocessing-finished','file-touched','folder-created','item-renamed','item-moved','item-trashed','item-restored','file-locked','file-unlocked','item-metadata-changed','space-disabled','space-deleted','new-future-event'])assert.equal(filter.accept(frame(event,{initiatorid:'same-user'})),'reconcile',event);
  assert.equal(filter.accept(frame('file-touched',{spaceid:'storage$other'})),'ignore');
  assert.equal(filter.accept(frame('item-moved',{spaceid:'storage$other'})),'reconcile');
  assert.equal(filter.accept(frame('space-disabled',{spaceid:'space'})),'reconcile');
  assert.equal(filter.accept(frame('item-favorite-added')),'ignore');
  assert.equal(filter.accept({...frame(),data:'not json'}),'invalid');assert.equal(filter.accept(frame('file-touched',{itemid:{unexpected:true}})),'invalid');
});
test('safe dedup uses content identity and ETag, never empty SSE IDs or moved-file validators',()=>{
  const filter=new RemoteEventFilter('storage$space',emptyState('test'),()=>false,()=>false);
  assert.equal(filter.accept(frame()),'reconcile');assert.equal(filter.accept(frame()),'duplicate');
  assert.equal(filter.accept(frame('file-touched',{itemid:'other',etag:'"v2"'})),'reconcile');
  assert.equal(filter.accept(frame('item-renamed')),'reconcile');assert.equal(filter.accept(frame('item-renamed')),'reconcile');
  assert.equal(filter.accept(frame('file-unlocked')),'ignore');
});
test('known self versions and exclusions require proven parent identity; uncertain paths reconcile',()=>{
  const state=emptyState('test');state.directories['']={etag:'"root"',children:[{path:'Notes',directory:true,id:'parent',etag:'"p"',size:0},{path:'Notes/a.md',directory:false,id:'file',etag:'"v1"',size:1}]};
  state.baselines['Notes/a.md']={id:'file',etag:'"v1"',mtime:1,size:1,hash:'hash'};
  const filter=new RemoteEventFilter('storage$space',state,()=>false,()=>false);filter.refresh();
  assert.equal(filter.accept(frame('file-touched',{itemid:'file',parentitemid:'parent',etag:'"v1"'})),'duplicate');
  assert.equal(filter.accept(frame('postprocessing-finished',{itemid:'file',parentitemid:'unknown-new-parent',etag:'"v1"'})),'reconcile');
  assert.equal(filter.accept(frame('item-moved',{itemid:'file',parentitemid:'parent',etag:'"v1"'})),'reconcile');
  const excluded=new RemoteEventFilter('storage$space',state,()=>true,()=>false);excluded.refresh();
  assert.equal(excluded.accept(frame('file-touched',{itemid:'file',parentitemid:'parent'})),'ignore');
  assert.equal(excluded.accept(frame('file-touched',{itemid:'file'})),'reconcile');
});
function hanging(){let stream!:ReadableStreamDefaultController<Uint8Array>;let canceled=0;const body=new ReadableStream<Uint8Array>({start:c=>{stream=c;},cancel:()=>{canceled++;}});return {response:new Response(body,{headers:{'Content-Type':'text/event-stream'}}),get stream(){return stream;},get canceled(){return canceled;}};}
test('listener streams UTF-8 fragments and aborts/cancels its own reader on stop',async()=>{
  const clock=new FakeClock(),live=hanging(),messages:SseMessage[]=[];let signal:AbortSignal|undefined;
  const listener=new SseListener('https://example.com/events','Basic fake',async(_url,init)=>{signal=init.signal??undefined;assert.equal(init.credentials,'omit');assert.equal(init.redirect,'error');return live.response;},event=>messages.push(event),()=>{},true,clock);
  listener.start();await flush();assert.equal(listener.connection.status,'CONNECTED');
  const bytes=new TextEncoder().encode('\uFEFFevent: file-touched\ndata: {"name":"á"}\n\n');for(const byte of bytes)live.stream.enqueue(new Uint8Array([byte]));await flush();await flush();
  // Each read is asynchronous; drain all byte-sized chunks.
  for(let i=0;i<bytes.length;i++)await flush();
  assert.equal(messages[0]?.data,'{"name":"á"}');listener.stop();await flush();assert.ok(signal?.aborted);assert.equal(live.canceled,1);assert.equal(clock.timers.size,0);assert.equal(listener.connection.status,'DISABLED');
});
test('listener bounds reconnects after repeated immediate EOF instead of retrying in a hot loop',async()=>{
  const clock=new FakeClock();let calls=0;const listener=new SseListener('https://example.com/events','Basic fake',async()=>{calls++;return new Response('',{headers:{'Content-Type':'text/event-stream'}});},()=>{},()=>{},true,clock);
  listener.start();await flush();assert.equal(calls,1);await clock.advance(999);assert.equal(calls,1);await clock.advance(1);assert.equal(calls,2);
  await clock.advance(2000);assert.equal(calls,3);await clock.advance(4000);assert.equal(calls,4);listener.stop();assert.equal(clock.timers.size,0);
});
for(const status of [401,403,404,204,405,410,429,500,501])test(`SSE HTTP ${status} is classified without leaking response bodies or URLs`,async()=>{
  const clock=new FakeClock();let calls=0;const listener=new SseListener('https://example.com/events','Basic secret',async()=>{calls++;return new Response(status===204?null:'sensitive upstream body',{status});},()=>{},()=>{},true,clock);
  listener.start();await flush();assert.ok(!listener.connection.reason.includes('sensitive'));assert.ok(!listener.connection.reason.includes('https://'));
  if([401,403].includes(status)){assert.equal(listener.connection.status,'ERROR');await clock.advance(3600000);assert.equal(calls,1);}
  else if([204,404,405,410,501].includes(status)){assert.equal(listener.connection.status,'UNSUPPORTED');await clock.advance(59999);assert.equal(calls,1);}
  else assert.equal(listener.connection.status,'RECONNECTING');listener.stop();assert.equal(clock.timers.size,0);
});
test('no streaming fetch, HTML login pages and disabled reconnect are safe',async()=>{
  const clock=new FakeClock(),listener=new SseListener('https://example.com','Basic fake',undefined,()=>{},()=>{},true,clock);listener.start();assert.equal(listener.connection.status,'UNSUPPORTED');assert.equal(clock.timers.size,0);
  const html=new SseListener('https://example.com','Basic fake',async()=>new Response('<html>login</html>'),()=>{},()=>{},false,clock);html.start();await flush();assert.equal(html.connection.status,'UNSUPPORTED');assert.equal(clock.timers.size,0);
});
test('late fetch resolution after cancellation cannot reconnect or emit an event',async()=>{
  const clock=new FakeClock(),late=gate(),live=hanging();let messages=0;const fetcher:StreamFetch=async()=>{await late.promise;return live.response;};
  const listener=new SseListener('https://example.com','Basic fake',fetcher,()=>{messages++;},()=>{},true,clock);listener.start();listener.stop();late.resolve();await flush();assert.equal(live.canceled,1);assert.equal(messages,0);assert.equal(clock.timers.size,0);
});
test('SSE honors bounded Retry-After and server retry without losing reconnect jitter',async()=>{
  const clock=new FakeClock();let calls=0;const listener=new SseListener('https://example.com','Basic fake',async()=>{calls++;return new Response(null,{status:429,headers:{'Retry-After':'120'}});},()=>{},()=>{},true,clock);
  listener.start();await flush();await clock.advance(119999);assert.equal(calls,1);await clock.advance(1);assert.equal(calls,2);listener.stop();
});

test('header timeout aborts the fetch and stop clears its deadline even if the transport settles late',async()=>{
  const clock=new FakeClock();let aborted=false;
  const listener=new SseListener('https://example.com','Basic fake',(_url,init)=>new Promise((_resolve,reject)=>{init.signal?.addEventListener('abort',()=>{aborted=true;reject(new DOMException('Canceled','AbortError'));});}),()=>{},()=>{},true,clock);
  listener.start();await clock.advance(30000);assert.equal(aborted,true);assert.equal(listener.connection.status,'RECONNECTING');assert.match(listener.connection.reason,/30 seconds/);listener.stop();assert.equal(clock.timers.size,0);
  const late=gate(),live=hanging();const second=new SseListener('https://example.com','Basic fake',async()=>{await late.promise;return live.response;},()=>{},()=>{},true,clock);
  second.start();second.stop();assert.equal(clock.timers.size,0);late.resolve();await flush();assert.equal(live.canceled,1);
});
test('normal retry jitter never exceeds the configured sixty-second cap',async()=>{
  const clock=new FakeClock();clock.random=()=>1;
  const listener=new SseListener('https://example.com','Basic fake',async()=>new Response(null,{status:500}),()=>{},()=>{},true,clock);
  listener.start();await flush();for(let i=0;i<10;i++){const delay=listener.connection.nextAttemptAt-clock.now();assert.ok(delay>=1000&&delay<=60000);await clock.advance(delay);}listener.stop();assert.equal(clock.timers.size,0);
});
