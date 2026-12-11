/** Three real engines over loopback WebDAV + SSE, with independently offline clients. */
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import { SyncEngine } from '../src/engine';
import { SyncTriggerManager } from '../src/sync/triggers';
import { SseListener } from '../src/sync/sse';
import { RemoteEventFilter } from '../src/sync/events';
import { DEFAULT_DETECTION } from '../src/sync/config';
import { reserved } from '../src/rules';
import type { State } from '../src/types';
import { SseFixture } from './sse-fixture';
import { NetworkFixture,link } from './network-fixture';
import { IndexedMemoryVault } from './indexed-dav';
import { vaultPaths } from './vault-fixture';
import { settings } from '../tests/helpers';
import { FakeClock } from '../tests/sync-fixture';
const count=Number(process.env.HYBRID_NOTES??50000),output=process.env.HYBRID_REPORT??'artifacts/stress-hybrid.json';
assert.ok(count>=200&&count<=100000);assert.match(output,/^artifacts\/[a-z0-9.-]+\.json$/);
const lab=new NetworkFixture(),peer=new SseFixture(),paths=vaultPaths(count),remote=lab.remote;
for(const [i,path]of paths.entries())remote.set(path,'# Event-driven note '+i+'\n');
const config=settings();config.syncDeletions=true;config.remoteDetection={...DEFAULT_DETECTION,minPollSeconds:1,maxPollSeconds:4,reconciliationSeconds:30};
const emit=(type:string,path:string)=>peer.send(type,{spaceid:config.spaceId,itemid:remote.ids.get(path),parentitemid:remote.ids.get(path.includes('/')?path.slice(0,path.lastIndexOf('/')):''),etag:remote.tags.get(path),initiatorid:'same-user'});
const raw=remote.transport;
remote.transport=async request=>{
  const result=await raw(request);
  if(result.status>=200&&result.status<300&&['PUT','MKCOL','MOVE','DELETE'].includes(request.method)){
    const url=request.method==='MOVE'?request.headers.Destination!:request.url;
    const path=decodeURIComponent(new URL(url).pathname.slice(new URL(remote.root).pathname.length));
    emit(request.method==='MKCOL'?'folder-created':request.method==='DELETE'?'item-trashed':request.method==='MOVE'?'item-moved':'postprocessing-finished',path);
  }
  return result;
};
await lab.start();await peer.start();
const profiles=[link('fast',0),link('slow',1,0),link('offline-client',2)];for(const profile of profiles)profile.prime=false;
const clients=profiles.map(profile=>({profile,local:new IndexedMemoryVault(),saved:undefined as State|undefined,persists:0,cycles:0,engine:null! as SyncEngine,manager:null! as SyncTriggerManager}));
function setup(c:typeof clients[number]){
  c.engine=new SyncEngine(config,'fake',c.local,lab.add(c.profile),c.saved,async state=>{c.saved=structuredClone(state);c.persists++;});
  const filter=new RemoteEventFilter(config.spaceId,c.engine.state,path=>c.engine.rules.mode(path)==='ignore',()=>c.engine.pending>0);
  c.manager=new SyncTriggerManager({settings:config.remoteDetection,pollSeconds:2,debounceMs:200,online:c.profile.online,
    execute:async()=>{await c.engine.flush();c.cycles++;const etag=c.engine.state.directories['']?.etag;await c.engine.sync();filter.refresh();return {success:c.engine.progress.phase==='idle'||(c.engine.progress.phase==='retrying'&&!c.engine.progress.failed),complete:c.engine.progress.scanComplete,changed:etag!==c.engine.state.directories['']?.etag,retry:c.engine.pending>0||c.engine.progress.phase==='retrying'};},
    localWhileBusy:()=>{void c.engine.sync();}
  });
  const listener=new SseListener(peer.url,peer.authorization,fetch,event=>c.manager.event(event.event,filter.accept(event)),state=>c.manager.connection(state));c.manager.attach(listener);c.manager.start();
}
for(const c of clients)setup(c);
let stage='cold-import';const started=Date.now(),rounds:Record<string,unknown>[]=[];let peak=0;
const beat=setInterval(()=>{peak=Math.max(peak,process.memoryUsage().rss);console.log(JSON.stringify({stage,seconds:Math.round((Date.now()-started)/1000),clients:clients.map(c=>({phase:c.engine.progress.phase,files:c.local.files.size,connection:c.manager.state.sse,pending:c.engine.pending}))}));},15000);beat.unref();
async function until(condition:()=>boolean,ms=30000){const start=Date.now();while(!condition()){if(Date.now()-start>ms)assert.fail(stage+' '+JSON.stringify(clients.map(c=>({progress:c.engine.progress,pending:c.engine.pendingDetails,detection:c.manager.state}))));await delay(10);}}
async function stable(name:string,active=clients){stage=name;const start=Date.now();await until(()=>active.every(c=>!c.manager.running&&!c.engine.running&&!c.engine.pending&&!c.manager.pendingTriggers.length&&c.engine.progress.phase==='idle'),180000);rounds.push({name,elapsedMs:Date.now()-start});}
async function verify(active=clients){for(const c of active){for(const [path,bytes]of remote.files)if(!reserved(path)&&/\.(md|txt|canvas|base)$/i.test(path))assert.deepEqual(c.local.files.get(path)?.data,bytes,path);for(const path of c.local.files.keys())if(!reserved(path))assert.ok(remote.files.has(path),'Orphan local file: '+path);assert.deepEqual(c.engine.state.conflicts,{});}}
try{
  await until(()=>clients.every(c=>c.manager.state.sse==='CONNECTED'));await stable('cold-import');await verify();
  const before=profiles.map(p=>p.calls);
  for(let i=0;i<1000;i++)peer.send('file-touched',{spaceid:'storage$foreign',itemid:'foreign',etag:'"foreign"'});
  const ignoredForeign=clients.map(c=>c.manager.state.ignoredEvents);
  peer.raw(': keepalive\r\n\r\n');await delay(500);assert.deepEqual(profiles.map((p,i)=>p.calls-before[i]!),[0,0,0]);for(const [i,c]of clients.entries())ignoredForeign[i]=c.manager.state.ignoredEvents;
  for(let i=0;i<Math.min(400,paths.length);i++){remote.set(paths[i]!,'# Edited through SSE '+i+'\n');emit('file-touched',paths[i]!);emit('file-touched',paths[i]!);}
  await until(()=>clients.every(c=>c.local.files.get(paths[Math.min(399,paths.length-1)]!)?.data&&new TextDecoder().decode(c.local.files.get(paths[Math.min(399,paths.length-1)]!)!.data)==='# Edited through SSE '+Math.min(399,paths.length-1)+'\n'));await stable('mass-remote-edits');await verify();
  const offline=clients[2]!,from=paths.find(path=>path.includes('/'))!.split('/')[0]!,offlinePath=paths.find(path=>path.startsWith(from+'/'))!;
  offline.manager.setOnline(false);offline.profile.online=false;offline.local.set(offlinePath,'Offline edit follows resource identity\n');offline.engine.mark(offlinePath);await offline.engine.checkpoint();offline.manager.stop();offline.engine.stop();await offline.engine.flush();setup(offline);
  const heldPath=paths.find(path=>!path.startsWith(from+'/'))!;lab.hangClient=0;lab.hangPath=heldPath;remote.set(heldPath,'Held update\n');emit('file-touched',heldPath);await until(()=>lab.heldCount>0);
  remote.set('Late/after-snapshot.md','Event received while download is active\n');emit('postprocessing-finished','Late/after-snapshot.md');
  remote.moveFolder(from,'Moved root');emit('item-moved','Moved root');
  const toDelete=paths.filter(path=>!path.startsWith(from+'/')).slice(5,15);for(const path of toDelete){remote.remove(path);emit('item-trashed',path);}
  lab.release();await until(()=>clients.slice(0,2).every(c=>c.local.files.has('Late/after-snapshot.md')));await stable('held-download-with-create-move-delete',clients.slice(0,2));await verify(clients.slice(0,2));
  offline.profile.online=true;offline.manager.setOnline(true);await stable('offline-client-reconnect');
  const moved='Moved root'+offlinePath.slice(from.length);await until(()=>new TextDecoder().decode(remote.files.get(moved)??new Uint8Array())==='Offline edit follows resource identity\n');await until(()=>clients.every(c=>c.local.files.get(moved)?.data&&new TextDecoder().decode(c.local.files.get(moved)!.data)==='Offline edit follows resource identity\n'));await stable('peers-receive-offline-edit');await verify();
  const writer=clients[0]!;writer.local.set('Local/new.md','Local event upload\n');writer.engine.mark('Local/new.md');writer.manager.notify('LOCAL_CHANGE');await until(()=>clients.every(c=>c.local.files.has('Local/new.md')));await stable('local-write-with-self-event-echo');await verify();
  peer.status=503;peer.disconnect();await until(()=>clients.every(c=>c.manager.state.sse!=='CONNECTED'));
  remote.set('Missing/without-event.md','Fallback discovers a missed event\n');await until(()=>clients.every(c=>c.local.files.has('Missing/without-event.md')),10000);peer.status=200;
  await until(()=>clients.every(c=>c.manager.state.sse==='CONNECTED'),15000);await stable('automatic-sse-recovery');await verify();
  const beforeReconciliation=clients.map(c=>c.manager.state.lastReconciliationAt);remote.set('Missing/connected-no-event.md','Periodic reconciliation catches silent event loss\n');
  await until(()=>clients.every(c=>c.local.files.has('Missing/connected-no-event.md')),35000);await stable('periodic-reconciliation-without-delivery');await verify();assert.ok(clients.every((c,i)=>c.manager.state.lastReconciliationAt>beforeReconciliation[i]!));
  await Promise.all(clients.map(c=>c.manager.request('RECONCILIATION')));await stable('prepare-idle-check');
  const idleStart=profiles.map(p=>p.calls);await delay(3000);assert.deepEqual(profiles.map((p,i)=>p.calls-idleStart[i]!),[0,0,0]);
  const warm=[];for(const c of clients){await c.manager.request('MANUAL');const before=c.profile.calls,persists=c.persists;c.local.reads=0;await c.manager.request('MANUAL');const result={requests:c.profile.calls-before,localReads:c.local.reads,persists:c.persists-persists};assert.deepEqual(result,{requests:1,localReads:0,persists:0});warm.push(result);}
  // Run a full virtual quiet day through the actual coordinator, not arithmetic.
  const idleCounts:Record<string,number>={};for(const mode of ['polling','hybrid'] as const){const clock=new FakeClock();let checks=0;const manager=new SyncTriggerManager({settings:{...DEFAULT_DETECTION,mode,pollingStrategy:'fixed'},clock,pollSeconds:2,debounceMs:600,execute:async()=>{checks++;return {success:true,changed:false,retry:false};}});manager.start();if(mode==='hybrid')manager.connection({status:'CONNECTED',reason:'',reconnects:0,nextAttemptAt:0});await clock.advance(0);const initial=checks;for(let h=0;h<24;h++)await clock.advance(3600000);idleCounts[mode]=checks-initial;manager.stop();assert.equal(clock.timers.size,0);}
  assert.deepEqual(idleCounts,{polling:43200,hybrid:288});
  const report={date:new Date().toISOString(),platform:'Node 24; real loopback WebDAV + SSE, three independent engines; no phone hardware',notes:count,clients:3,elapsedMs:Date.now()-started,peakRssMiB:Math.round(Math.max(peak,process.memoryUsage().rss)/1024**2),rounds,streamOpens:peer.opens,eventFrames:peer.frames,foreignEventsIgnored:ignoredForeign,sseReconnects:clients.map(c=>c.manager.state.reconnections),warm,idleThreeSecondsRequests:[0,0,0],virtualDayChecksExcludingStartup:idleCounts,passed:true};await mkdir('artifacts',{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}finally{clearInterval(beat);lab.release();for(const c of clients){c.manager.stop();c.engine.stop();}await Promise.all(clients.map(c=>c.engine.flush()));await peer.close();await lab.close();}
