import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SyncEngine } from '../src/engine';
import { SyncTriggerManager } from '../src/sync/triggers';
import { SseListener } from '../src/sync/sse';
import { RemoteEventFilter } from '../src/sync/events';
import { SseFixture } from '../scripts/sse-fixture';
import { IndexedDav,IndexedMemoryVault } from '../scripts/indexed-dav';
import { DEFAULT_DETECTION } from '../src/sync/config';
import { settings } from './helpers';
import { gate } from './sync-fixture';
function text(local:IndexedMemoryVault,path:string){const file=local.files.get(path);return file?new TextDecoder().decode(file.data):undefined;}
async function until(condition:()=>boolean,ms=5000){const start=Date.now();while(!condition()){if(Date.now()-start>ms)assert.fail('Hybrid condition timed out');await delay(5);}}
async function fixture(mode:'hybrid'|'realtime'|'polling'='hybrid'){
  const peer=new SseFixture();await peer.start();const config=settings();config.syncDeletions=true;config.remoteDetection={...DEFAULT_DETECTION,mode,pollingStrategy:'fixed'};
  const remote=new IndexedDav(),local=new IndexedMemoryVault();const engine=new SyncEngine(config,'fake',local,remote.transport,undefined,async()=>{});
  const filter=new RemoteEventFilter(config.spaceId,engine.state,path=>engine.rules.mode(path)==='ignore',()=>engine.pending>0);
  const manager=new SyncTriggerManager({settings:config.remoteDetection,pollSeconds:1,debounceMs:200,execute:async()=>{
    await engine.flush();const etag=engine.state.directories['']?.etag;await engine.sync();filter.refresh();return {success:engine.progress.phase==='idle',changed:etag!==engine.state.directories['']?.etag,retry:engine.pending>0};
  }});
  const listener=new SseListener(peer.url,peer.authorization,fetch,message=>manager.event(message.event,filter.accept(message)),connection=>manager.connection(connection));manager.attach(listener);manager.start();
  await until(()=>engine.progress.lastSuccess>0&&!manager.running&&(mode==='polling'||manager.state.sse==='CONNECTED'));
  const emit=(type:string,path:string)=>peer.send(type,{spaceid:config.spaceId,itemid:remote.ids.get(path),etag:remote.tags.get(path),initiatorid:'same-user'});
  return {config,remote,local,engine,manager,listener,peer,emit,close:async()=>{manager.stop();engine.stop();await engine.flush();await peer.close();}};
}
test('actual SSE HTTP creates, edits, renames, moves and deletes through the guarded engine',async()=>{
  const f=await fixture();try{
    f.remote.set('Notes/one.md','one');f.emit('postprocessing-finished','Notes/one.md');await until(()=>text(f.local,'Notes/one.md')==='one');
    f.remote.set('Notes/one.md','two');f.emit('file-touched','Notes/one.md');await until(()=>text(f.local,'Notes/one.md')==='two');
    f.remote.moveFolder('Notes','Renamed');f.emit('item-renamed','Renamed');await until(()=>text(f.local,'Renamed/one.md')==='two'&&!f.local.files.has('Notes/one.md'));
    f.remote.moveFolder('Renamed','Destination/Projects');f.emit('item-moved','Destination/Projects');await until(()=>text(f.local,'Destination/Projects/one.md')==='two');
    f.remote.remove('Destination/Projects/one.md');f.emit('item-trashed','Destination/Projects/one.md');await until(()=>!f.local.files.has('Destination/Projects/one.md'));
    f.remote.set('outside-then-in.md','imported');f.emit('item-moved','outside-then-in.md');await until(()=>text(f.local,'outside-then-in.md')==='imported');
    assert.deepEqual(f.engine.state.conflicts,{});
  }finally{await f.close();}
});
test('a remote event during a held download is retained until a new authoritative check',async()=>{
  const f=await fixture();const held=gate();let started=false;const original=f.engine.client.request.bind(f.engine.client);
  f.engine.client.request=async(method,path,...rest)=>{if(method==='GET'&&path==='held.md'){started=true;await held.promise;}return original(method,path,...rest);};
  try{
    f.remote.set('held.md','held');f.emit('postprocessing-finished','held.md');await until(()=>started);
    f.remote.set('late.md','arrived after scan');f.emit('postprocessing-finished','late.md');held.resolve();await until(()=>text(f.local,'late.md')==='arrived after scan');
    assert.equal(text(f.local,'held.md'),'held');assert.deepEqual(f.engine.state.conflicts,{});
  }finally{held.resolve();await f.close();}
});
test('stream loss falls back to polling, reconnects, reconciles missing events and releases sockets',async()=>{
  const f=await fixture();try{
    f.peer.status=404;f.peer.disconnect();await until(()=>f.manager.state.sse!=='CONNECTED');f.remote.set('missed.md','no SSE delivery');await until(()=>text(f.local,'missed.md')==='no SSE delivery',4000);
    f.peer.status=200;f.manager.retryConnection();await until(()=>f.manager.state.sse==='CONNECTED');assert.equal(f.manager.state.mechanism,'sse');assert.ok(f.manager.state.lastReconciliationAt);
    f.manager.suspend();await until(()=>f.peer.connections.size===0);f.remote.set('suspended.md','while background');f.manager.resume();await until(()=>text(f.local,'suspended.md')==='while background');
  }finally{await f.close();}assert.equal(f.peer.connections.size,0);
});
test('mass duplicate/self events do not loop, foreign spaces do not check, and conflicts remain explicit',async()=>{
  const f=await fixture();try{
    await f.manager.request('MANUAL');await delay(300);f.remote.reset();
    for(let i=0;i<1000;i++)f.peer.send('file-touched',{spaceid:'storage$unrelated',itemid:'unknown',etag:'"v"'});
    f.peer.raw(': keepalive\n\n');await delay(350);assert.equal(f.remote.calls.length,0);
    f.remote.set('conflict.md','baseline');f.emit('postprocessing-finished','conflict.md');await until(()=>text(f.local,'conflict.md')==='baseline');await until(()=>!f.manager.running);
    f.local.set('conflict.md','offline local change');f.engine.mark('conflict.md');f.remote.set('conflict.md','remote change');for(let i=0;i<500;i++)f.emit('file-touched','conflict.md');
    await until(()=>!!f.engine.state.conflicts['conflict.md']);assert.equal(text(f.local,'conflict.md'),'offline local change');
    await until(()=>!f.manager.running);await delay(350);assert.equal(f.manager.state.acceptedEvents<=3,true);assert.ok(f.manager.state.duplicateEvents>=499);
    await f.engine.resolve('conflict.md','remote');assert.equal(text(f.local,'conflict.md'),'remote change');
    await f.manager.request('MANUAL');f.remote.reset();await delay(500);assert.equal(f.remote.calls.length,0);
  }finally{await f.close();}
});

test('a scoped vault follows moves out of and back into its remote root, including a foreign-space destination hint',async()=>{
  const peer=new SseFixture();await peer.start();const remote=new IndexedDav(),local=new IndexedMemoryVault(),config=settings();config.remotePath='/Test/Scoped';config.syncDeletions=true;
  remote.set('Scoped/Inside/one.md','scope');remote.set('Outside/unrelated.md','never import');
  // This in-memory fixture stores directory keys without trailing slashes.
  const transport:typeof remote.transport=request=>remote.transport({...request,url:request.url.replace(/\/$/,'')});
  const engine=new SyncEngine(config,'fake',local,transport,undefined,async()=>{}),filter=new RemoteEventFilter(config.spaceId,engine.state,path=>engine.rules.mode(path)==='ignore',()=>engine.pending>0);
  const manager=new SyncTriggerManager({settings:{...DEFAULT_DETECTION},pollSeconds:2,debounceMs:200,execute:async()=>{await engine.flush();await engine.sync();filter.refresh();return {success:engine.progress.phase==='idle',changed:true,retry:engine.pending>0};}});
  const listener=new SseListener(peer.url,peer.authorization,fetch,event=>manager.event(event.event,filter.accept(event)),state=>manager.connection(state));manager.attach(listener);manager.start();
  try{
    await until(()=>local.files.has('Inside/one.md')&&manager.state.sse==='CONNECTED'&&!manager.running);assert.equal(local.files.has('Outside/unrelated.md'),false);
    remote.moveFolder('Scoped/Inside','Outside/Moved');peer.send('item-moved',{spaceid:'storage$destination',itemid:remote.ids.get('Outside/Moved')});await until(()=>!local.files.has('Inside/one.md'));
    remote.moveFolder('Outside/Moved','Scoped/Returned');peer.send('item-moved',{spaceid:config.spaceId,itemid:remote.ids.get('Scoped/Returned')});await until(()=>text(local,'Returned/one.md')==='scope');assert.deepEqual(engine.state.conflicts,{});
  }finally{manager.stop();engine.stop();await engine.flush();await peer.close();}
});

test('redirect rejection never sends the Authorization header to the redirect destination',async()=>{
  const {createServer}=await import('node:http');let leaked=false;
  const server=createServer((request,response)=>{if(request.url==='/events')response.writeHead(307,{Location:'/redirect-target'}).end();else{leaked=!!request.headers.authorization;response.end('unexpected');}});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();assert.ok(address&&typeof address!=='string');
  const listener=new SseListener('http://127.0.0.1:'+address.port+'/events','Basic private-test',fetch,()=>{},()=>{},false);
  try{listener.start();await until(()=>listener.connection.status==='ERROR');assert.equal(leaked,false);}finally{listener.stop();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
