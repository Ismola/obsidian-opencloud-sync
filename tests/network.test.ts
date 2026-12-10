import test from 'node:test';
import assert from 'node:assert/strict';
import { DavClient } from '../src/dav';
import { SyncEngine } from '../src/engine';
import { MemoryDav,MemoryVault,settings,decode } from './helpers';
import type { State,Transport } from '../src/types';
const path=(url:string,remote:MemoryDav)=>decodeURIComponent(new URL(url).pathname.slice(new URL(remote.root).pathname.length));
const ok=async(engine:SyncEngine)=>{await engine.sync();assert.equal(engine.progress.phase,'idle',engine.progress.error);};

test('an interrupted staging upload is cleaned after restart without touching another client staging file',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();local.set('new.md','pending content');let broken=true,once=true,saved:State|undefined;
  const other='.opencloud-sync/staging/'+crypto.randomUUID();remote.set(other,'other client is uploading');
  const transport:Transport=async request=>{
    const target=path(request.url,remote);
    if(broken&&request.method==='PROPFIND'&&target.startsWith('.opencloud-sync/staging/'))throw Error('Offline during cleanup');
    const response=await remote.transport(request);
    if(once&&request.method==='PUT'&&target.startsWith('.opencloud-sync/staging/')){once=false;throw Error('Response lost after PUT committed');}
    return response;
  };
  const make=(state?:State)=>new SyncEngine(settings(),'fake',local,transport,state,async state=>{saved=structuredClone(state);});
  const first=make();await first.sync();assert.equal(first.progress.phase,'retrying');assert.equal(saved?.staging?.length,1);assert.equal(local.text('new.md'),'pending content');
  first.stop();broken=false;const restarted=make(saved);await ok(restarted);assert.equal(decode(remote.files.get('new.md')!),'pending content');assert.equal(restarted.state.staging?.length,0);
  assert.deepEqual([...remote.files.keys()].filter(p=>p.startsWith('.opencloud-sync/staging/')),[other]);
});

test('a lost staging MOVE acknowledgement does not repeat the committed MOVE or retain its temporary file',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();let dropped=false,moves=0;
  const engine=new SyncEngine(settings(),'fake',local,async request=>{
    const response=await remote.transport(request);
    if(request.method==='MOVE'&&path(request.headers.Destination!,remote)==='new.md'){moves++;if(!dropped){dropped=true;throw Error('Connection dropped after MOVE');}}
    return response;
  },undefined,async()=>{});
  local.set('new.md','new content');await engine.sync();assert.equal(engine.progress.phase,'retrying');await ok(engine);
  assert.equal(moves,1);assert.equal(decode(remote.files.get('new.md')!),'new content');assert.equal(engine.client.pendingStages,0);assert.deepEqual(engine.state.conflicts,{});
});

test('staging cleanup ignores invalid paths and retains manual folders',async()=>{
  const remote=new MemoryDav();remote.set('notes/keep.md','manual note');const folder='.opencloud-sync/staging/'+crypto.randomUUID();remote.mkdir(folder);
  const stages=['notes/keep.md',folder];const client=new DavClient(settings(),'fake',remote.transport,()=>{},stages);await client.cleanupStages();
  assert.equal(decode(remote.files.get('notes/keep.md')!),'manual note');assert.ok(remote.dirs.has(folder));assert.equal(remote.calls.some(c=>c.method==='DELETE'),false);assert.equal(stages.length,0);
});

test('NAS-authoritative recovery leaves pending staging cleanup until ordinary synchronization resumes',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();remote.set('note.md','NAS');
  const engine=new SyncEngine(settings(),'fake',local,remote.transport,undefined,async()=>{});await ok(engine);
  const stage='.opencloud-sync/staging/'+crypto.randomUUID();remote.set(stage,'interrupted own upload');engine.state.staging!.push(stage);
  await engine.beginRecovery();remote.reset();await ok(engine);assert.ok(remote.calls.every(c=>['GET','PROPFIND'].includes(c.method)));assert.ok(remote.files.has(stage));
  await ok(engine);assert.equal(remote.files.has(stage),false);assert.equal(engine.client.pendingStages,0);
});

test('a broken GET retains one job while healthy downloads continue and diagnostics omit transport secrets',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();for(let i=0;i<40;i++)remote.set('note-'+i+'.md','body '+i);let broken=true;
  const engine=new SyncEngine(settings(),'fake',local,async request=>{if(broken&&request.method==='GET'&&path(request.url,remote)==='note-0.md')throw Error('private-token at https://private.example.com');return remote.transport(request);},undefined,async()=>{});
  await engine.sync();assert.equal(engine.progress.phase,'retrying');assert.equal(engine.pending,1);assert.equal(local.files.size,39);assert.match(engine.progress.error,/GET \/note-0.md/);assert.doesNotMatch(engine.progress.error,/private|https:|token/);
  broken=false;await ok(engine);assert.equal(local.files.size,40);
});

test('a timed-out GET defers only that note and releases the request slot',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();remote.set('hung.md','hung');remote.set('healthy.md','healthy');let hung=true;
  const engine=new SyncEngine(settings(),'fake',local,request=>request.method==='GET'&&path(request.url,remote)==='hung.md'&&hung?new Promise(()=>{}):remote.transport(request),undefined,async()=>{});
  const native=globalThis.setTimeout;
  globalThis.setTimeout=((callback:Parameters<typeof native>[0],ms?:number,...args:unknown[])=>native(callback,ms===30000?30:ms,...args)) as typeof native;
  try {await engine.sync();}finally{globalThis.setTimeout=native;}
  assert.equal(engine.progress.phase,'retrying');assert.equal(engine.pending,1);assert.equal(local.text('healthy.md'),'healthy');assert.match(engine.progress.error,/30 seconds/);
  hung=false;await ok(engine);assert.equal(local.text('hung.md'),'hung');
});

test('a lost acknowledgement of a conflict deletion converges without repeating DELETE',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();const config=settings();config.syncDeletions=true;remote.set('note.md','original');let drop=false,deletes=0;
  const engine=new SyncEngine(config,'fake',local,async request=>{const response=await remote.transport(request);if(drop&&request.method==='DELETE'&&path(request.url,remote)==='note.md'){drop=false;deletes++;throw Error('DELETE committed before disconnect');}return response;},undefined,async()=>{});
  await ok(engine);local.files.delete('note.md');engine.mark('note.md');remote.set('note.md','NAS edit');await ok(engine);assert.ok(engine.state.conflicts['note.md']);
  drop=true;await assert.rejects(engine.resolve('note.md','local'),/interrupted/);assert.equal(remote.files.has('note.md'),false);
  await engine.refreshConflict('note.md');assert.equal(engine.state.conflicts['note.md'],undefined);assert.equal(deletes,1);assert.equal(local.files.size,0);
});

test('a new remote version after an ambiguously committed conflict deletion is reviewed before another delete',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();const config=settings();config.syncDeletions=true;remote.set('note.md','original');let drop=false;
  const engine=new SyncEngine(config,'fake',local,async request=>{const response=await remote.transport(request);if(drop&&request.method==='DELETE'&&path(request.url,remote)==='note.md'){drop=false;remote.set('note.md','new note from another client');throw Error('DELETE response lost');}return response;},undefined,async()=>{});
  await ok(engine);local.files.delete('note.md');engine.mark('note.md');remote.set('note.md','NAS edit');await ok(engine);
  drop=true;await assert.rejects(engine.resolve('note.md','local'));await assert.rejects(engine.resolve('note.md','local'),/updated/);
  assert.equal(decode(remote.files.get('note.md')!),'new note from another client');assert.equal(local.text(engine.state.conflicts['note.md']!.copyPath),'new note from another client');
});

test('a missing cached conflicted path cannot discard its preserved version without confirmed remote absence',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();remote.set('note.md','original');const config=settings();config.syncDeletions=true;
  const engine=new SyncEngine(config,'fake',local,remote.transport,undefined,async()=>{});await ok(engine);
  local.set('note.md','local edit');engine.mark('note.md');remote.set('note.md','remote edit');await ok(engine);const copy=engine.state.conflicts['note.md']!.copyPath;
  local.files.delete('note.md');engine.tree.files.delete('note.md');engine.mark('note.md');await ok(engine);
  assert.equal(local.text(copy),'remote edit');assert.ok(engine.state.conflicts['note.md']);assert.equal(decode(remote.files.get('note.md')!),'remote edit');
});

test('a failed unchanged temporary-file cleanup does not rewrite the full synchronization cache every poll',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();remote.set('note.md','original');let writes=0,blocked=false;
  const engine=new SyncEngine(settings(),'fake',local,async request=>{if(blocked&&request.method==='PROPFIND'&&path(request.url,remote).startsWith('.opencloud-sync/staging/'))throw Error('Temporary path unavailable');return remote.transport(request);},undefined,async()=>{writes++;});
  await ok(engine);const stage='.opencloud-sync/staging/'+crypto.randomUUID();remote.set(stage,'own interrupted upload');engine.state.staging!.push(stage);blocked=true;
  await ok(engine);writes=0;local.reads=0;await ok(engine);assert.equal(writes,0);assert.equal(local.reads,0);assert.equal(engine.client.pendingStages,1);
});
