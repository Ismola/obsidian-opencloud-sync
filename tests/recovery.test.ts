import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../src/engine';
import { MemoryDav, MemoryVault, settings, decode, encode } from './helpers';
import { DavClient } from '../src/dav';
import type { State, Transport } from '../src/types';

const relative=(url:string,remote:MemoryDav)=>decodeURIComponent(new URL(url).pathname.slice(new URL(remote.root).pathname.length));
const ok=async(engine:SyncEngine)=>{await engine.sync();assert.equal(engine.progress.phase,'idle',engine.progress.error);};

test('a lost acknowledgement after an accepted update recovers without a false conflict',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();let drop=false;
  const transport:Transport=async request=>{
    const response=await remote.transport(request);
    if(drop&&request.method==='PUT'&&relative(request.url,remote)==='note.md'){drop=false;throw new Error('Connection lost after commit');}
    return response;
  };
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async()=>{});
  remote.set('note.md','before');await ok(engine);local.set('note.md','offline edit');engine.mark('note.md');drop=true;
  await engine.sync();assert.equal(engine.progress.phase,'error');assert.equal(decode(remote.files.get('note.md')!),'offline edit');
  await ok(engine);assert.deepEqual(engine.state.conflicts,{});assert.equal(local.text('note.md'),'offline edit');
  assert.equal(engine.fileStatus((await local.stat('note.md'))!),'synced');
});

test('identical concurrent changes converge without creating conflict copies',async()=>{
  const remote=new MemoryDav();remote.set('note.txt','initial');
  const locals=[new MemoryVault(),new MemoryVault()];
  const clients=locals.map(local=>new SyncEngine(settings(),'fake',local,remote.transport,undefined,async()=>{}));
  await Promise.all(clients.map(ok));
  for(let i=0;i<2;i++){locals[i]!.set('note.txt','same edit');clients[i]!.mark('note.txt');}
  await clients[0]!.sync();await clients[1]!.sync();await Promise.all(clients.map(ok));
  for(let i=0;i<2;i++){assert.deepEqual(clients[i]!.state.conflicts,{});assert.equal(locals[i]!.list().length,1);assert.equal(locals[i]!.text('note.txt'),'same edit');}
});

test('missing upload validators cannot bind another client version to the uploaded content',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();local.set('note.md','mine');let raced=false;
  const transport:Transport=async request=>{
    const response=await remote.transport(request);
    if(!raced&&request.method==='MOVE'&&relative(request.headers.Destination!,remote)==='note.md'){
      raced=true;response.headers={};remote.set('note.md','other client edit');
    }
    return response;
  };
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async()=>{});
  await engine.sync();await ok(engine);
  assert.equal(local.text('note.md'),'mine');
  const conflict=engine.state.conflicts['note.md'];assert.ok(conflict);assert.equal(local.text(conflict.copyPath),'other client edit');
});

test('a stale write keeps unaffected directory caches instead of restarting discovery',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();let race=false;
  for(let i=0;i<80;i++)remote.set(`folder-${i}/note.md`,'initial');
  const transport:Transport=async request=>{
    if(race&&request.method==='PUT'&&relative(request.url,remote)==='folder-0/note.md'){race=false;remote.set('folder-0/note.md','other edit');}
    return remote.transport(request);
  };
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async()=>{});await ok(engine);
  local.set('folder-0/note.md','mine');engine.mark('folder-0/note.md');race=true;await engine.sync();
  assert.equal(engine.progress.phase,'idle');assert.ok(engine.state.directories['folder-79']);
  remote.reset();await ok(engine);
  assert.ok(engine.state.conflicts['folder-0/note.md']);
  assert.ok(remote.calls.filter(c=>c.method==='PROPFIND'&&c.depth==='1').length<=2);
});

test('parallel new uploads share folder creation rather than repeating MKCOL',async()=>{
  const remote=new MemoryDav();const client=new DavClient(settings(),'fake',remote.transport);
  await Promise.all(Array.from({length:20},(_,i)=>client.upload(`same/note-${i}.md`,encode('note'))));
  for(const path of ['same','.opencloud-sync','.opencloud-sync/staging'])assert.equal(remote.calls.filter(c=>c.method==='MKCOL'&&c.path===path).length,1,path);
});

test('a new local note recreates a parent removed while this client was offline',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();remote.set('folder/old.md','old');
  const transport:Transport=async request=>{
    if(request.method==='MOVE'){
      const dest=relative(request.headers.Destination!,remote);const parent=dest.includes('/')?dest.slice(0,dest.lastIndexOf('/')):'';
      if(!remote.dirs.has(parent))return {status:409,headers:{},data:new ArrayBuffer(0)};
    }
    return remote.transport(request);
  };
  const config=settings();config.syncDeletions=true;
  const engine=new SyncEngine(config,'fake',local,transport,undefined,async()=>{});await ok(engine);
  remote.remove('folder/old.md');remote.dirs.delete('folder');remote.tags.delete('folder');remote.touch('');
  local.set('folder/new.md','offline new note');engine.mark('folder/new.md');await ok(engine);
  assert.equal(decode(remote.files.get('folder/new.md')!),'offline new note');
  assert.equal(local.files.has('folder/old.md'),false);
});

test('Pause interrupts Retry-After and a shared cooldown prevents new requests',async()=>{
  let calls=0;
  const client=new DavClient(settings(),'fake',async()=>{calls++;return {status:429,headers:{'retry-after':'30'},data:new ArrayBuffer(0)};});
  const first=client.request('PROPFIND','');
  await new Promise(resolve=>setTimeout(resolve,10));
  const second=client.request('PROPFIND','');
  const settled=Promise.allSettled([first,second]);
  await new Promise(resolve=>setTimeout(resolve,10));
  const duringCooldown=calls;const start=performance.now();client.stop();
  const result=await settled;
  assert.equal(duringCooldown,1);assert.ok(performance.now()-start<100);
  assert.ok(result.every(r=>r.status==='rejected'&&/paused/.test(String(r.reason))));
});

test('a remote-only edit reuses its baseline hash and reads local content only twice',async()=>{
  const local=new MemoryVault();const remote=new MemoryDav();remote.set('note.md','before');
  const engine=new SyncEngine(settings(),'fake',local,remote.transport,undefined,async()=>{});await ok(engine);
  local.reads=0;remote.set('note.md','after');await ok(engine);
  assert.equal(local.text('note.md'),'after');assert.equal(local.reads,2);
});

test('local edit events still force hashing when file timestamps and size are unchanged',async()=>{
  const local=new MemoryVault();const remote=new MemoryDav();remote.set('note.md','first');
  const engine=new SyncEngine(settings(),'fake',local,remote.transport,undefined,async()=>{});await ok(engine);
  local.files.get('note.md')!.data=encode('other');engine.mark('note.md');await ok(engine);
  assert.equal(decode(remote.files.get('note.md')!),'other');
});

test('repeated 412 on one hot file does not block other files and resumes after restart',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();let hot=true;let attempts=0;let saved:State|undefined;
  const transport:Transport=async request=>{
    if(hot&&request.method==='GET'&&relative(request.url,remote)==='hot.md'){
      attempts++;return {status:412,headers:{},data:new ArrayBuffer(0)};
    }
    return remote.transport(request);
  };
  remote.set('hot.md','hot note');for(let i=0;i<100;i++)remote.set(`other-${i}.txt`,'unrelated');
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async state=>{saved=structuredClone(state);});
  await engine.sync();assert.equal(engine.progress.phase,'retrying');assert.equal(attempts,3);
  assert.equal(local.files.size,100);assert.deepEqual(saved?.pendingPaths,['hot.md']);
  assert.ok(saved?.directories['']);assert.equal(engine.progress.error,'');
  hot=false;
  const restarted=new SyncEngine(settings(),'fake',local,transport,saved,async()=>{});await ok(restarted);
  assert.equal(local.text('hot.md'),'hot note');assert.equal(local.files.size,101);assert.equal(restarted.pending,0);
});

test('the persistent queue preserves same-timestamp edits across an offline restart',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();let online=true;let saved:State|undefined;
  const transport:Transport=request=>online?remote.transport(request):Promise.reject(new Error('Offline'));
  remote.set('note.md','first');
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async state=>{saved=structuredClone(state);});await ok(engine);
  local.files.get('note.md')!.data=encode('other');engine.mark('note.md');online=false;await engine.sync();
  assert.equal(engine.progress.phase,'error');assert.deepEqual(saved?.pendingPaths,['note.md']);
  online=true;const restarted=new SyncEngine(settings(),'fake',local,transport,saved,async()=>{});await ok(restarted);
  assert.equal(decode(remote.files.get('note.md')!),'other');
});

test('refreshing a hot conflict retains its previous copy when 412 retries are deferred',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();local.set('note.md','local');remote.set('note.md','remote');let hot=false;
  const transport:Transport=request=>hot&&request.method==='GET'?Promise.resolve({status:412,headers:{},data:new ArrayBuffer(0)}):remote.transport(request);
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async()=>{});await ok(engine);
  const previous=engine.state.conflicts['note.md']!;hot=true;await engine.refreshConflict('note.md');
  assert.equal(engine.state.conflicts['note.md']?.copyPath,previous.copyPath);assert.equal(local.text(previous.copyPath),'remote');
});

test('missing upload validators never cause a verification download of an upload-only image',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();local.set('image.png','local image',true);
  const transport:Transport=async request=>{
    const response=await remote.transport(request);if(request.method==='MOVE'||request.method==='PUT')response.headers={};return response;
  };
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async()=>{});await engine.sync();
  assert.equal(engine.progress.phase,'error');assert.match(engine.progress.error,/Verification downloads are disabled/);
  assert.equal(remote.calls.some(c=>c.method==='GET'&&c.path==='image.png'),false);
});

test('offline checkpoints can persist only queued paths without copying the large cache',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();let fullWrites=0;let queued:string[]=[];
  remote.set('note.md','note');
  const engine:SyncEngine=new SyncEngine(settings(),'fake',local,remote.transport,undefined,async()=>{fullWrites++;},()=>{},()=>{},async(target,paths)=>{assert.equal(target,engine.state.target);queued=paths;});
  await ok(engine);const before=fullWrites;remote.reset();local.reads=0;
  local.set('note.md','offline edit');engine.mark('note.md');await engine.checkpoint();
  assert.deepEqual(queued,['note.md']);assert.equal(fullWrites,before);assert.equal(remote.calls.length,0);assert.equal(local.reads,0);
});

test('Retry-After still protects new requests after the last retry has failed',async()=>{
  let calls=0;const client=new DavClient(settings(),'fake',async()=>{calls++;return {status:429,headers:{'retry-after':calls>=3?'30':'0'},data:new ArrayBuffer(0)};});
  assert.equal((await client.request('PROPFIND','')).status,429);assert.equal(calls,3);
  const next=client.request('PROPFIND','');const settled=Promise.allSettled([next]);
  await new Promise(resolve=>setTimeout(resolve,10));const duringCooldown=calls;client.stop();await settled;
  assert.equal(duringCooldown,3);
});

test('a throttled DELETE is not retried but shares its cooldown with other requests',async()=>{
  let calls=0;const client=new DavClient(settings(),'fake',async()=>{calls++;return {status:429,headers:{'retry-after':'30'},data:new ArrayBuffer(0)};});
  assert.equal((await client.request('DELETE','note.md')).status,429);assert.equal(calls,1);
  const next=client.request('PROPFIND','');const settled=Promise.allSettled([next]);
  await new Promise(resolve=>setTimeout(resolve,10));const duringCooldown=calls;client.stop();await settled;assert.equal(duringCooldown,1);
});
