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
  await engine.sync();assert.equal(engine.progress.phase,'retrying');assert.equal(decode(remote.files.get('note.md')!),'offline edit');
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

test('an offline upload after a nested NAS folder move invalidates every missing ancestor',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();remote.set('old/deep/nested/old.md','old');
  const transport:Transport=async request=>{
    const path=request.method==='MOVE'?relative(request.headers.Destination!,remote):relative(request.url,remote);
    const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
    if(['MOVE','MKCOL','PUT'].includes(request.method)&&!remote.dirs.has(parent))return {status:409,headers:{},data:new ArrayBuffer(0)};
    return remote.transport(request);
  };
  const config=settings();config.syncDeletions=true;
  const engine=new SyncEngine(config,'fake',local,transport,undefined,async()=>{});await ok(engine);
  remote.set('moved/old.md','old');remote.remove('old/deep/nested/old.md');
  for(const path of ['old/deep/nested','old/deep','old']){remote.dirs.delete(path);remote.tags.delete(path);}remote.touch('');
  local.set('old/deep/nested/new.md','offline new note');engine.mark('old/deep/nested/new.md');
  await ok(engine);assert.equal(decode(remote.files.get('old/deep/nested/new.md')!),'offline new note');
  assert.equal(local.files.has('old/deep/nested/old.md'),false);assert.equal(engine.pending,0);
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
  assert.ok(saved?.directories['']);assert.match(engine.progress.error,/HTTP 412.*GET \/hot.md/);
  assert.deepEqual(engine.pendingDetails,[{path:'hot.md',reason:engine.progress.error,attempts:3}]);
  await engine.sync();assert.equal(engine.pendingDetails[0]?.attempts,6);
  hot=false;
  const restarted=new SyncEngine(settings(),'fake',local,transport,saved,async()=>{});await ok(restarted);
  assert.equal(local.text('hot.md'),'hot note');assert.equal(local.files.size,101);assert.equal(restarted.pending,0);assert.deepEqual(restarted.pendingDetails,[]);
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
  const previous=engine.state.conflicts['note.md']!;hot=true;await assert.rejects(engine.refreshConflict('note.md'),/412/);
  assert.equal(engine.state.conflicts['note.md']?.copyPath,previous.copyPath);assert.equal(local.text(previous.copyPath),'remote');
});

test('missing upload validators never cause a verification download of an upload-only image',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();local.set('image.png','local image',true);
  const transport:Transport=async request=>{
    const response=await remote.transport(request);if(request.method==='MOVE'||request.method==='PUT')response.headers={};return response;
  };
  const config=settings();config.rules[1]!.mode='upload';const engine=new SyncEngine(config,'fake',local,transport,undefined,async()=>{});await engine.sync();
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

test('a persistent HTTP 500 on one file preserves its job while other downloads finish',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();let failing=true;let attempts=0;let saved:State|undefined;
  remote.set('broken.md','pending');for(let i=0;i<100;i++)remote.set(`healthy-${i}.txt`,'healthy');
  const transport:Transport=async request=>{
    if(failing&&request.method==='GET'&&relative(request.url,remote)==='broken.md'){
      attempts++;return {status:500,headers:{'X-Request-ID':'trace-500'},data:new ArrayBuffer(0)};
    }
    return remote.transport(request);
  };
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async state=>{saved=structuredClone(state);});
  await engine.sync();assert.equal(engine.progress.phase,'retrying');assert.equal(engine.progress.failed,1);
  assert.match(engine.progress.error,/HTTP 500\. GET \/broken.md \(request trace-500\)/);
  assert.equal(attempts,3);assert.equal(local.files.size,100);assert.deepEqual(saved?.pendingPaths,['broken.md']);
  assert.equal(engine.state.baselines['broken.md'],undefined);assert.equal(engine.state.lastSuccess,0);
  failing=false;const restarted=new SyncEngine(settings(),'fake',local,transport,saved,async()=>{});await ok(restarted);
  assert.equal(local.text('broken.md'),'pending');assert.equal(restarted.progress.failed,0);assert.equal(restarted.progress.error,'');
});

test('a failed file is attempted once per cycle while discovery scans additional batches',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();let attempts=0;
  remote.set('broken.md','pending');for(let i=0;i<80;i++)remote.set(`folder-${i}/note.txt`,'healthy');
  const transport:Transport=async request=>{
    if(request.method==='GET'&&relative(request.url,remote)==='broken.md'){
      attempts++;return {status:500,headers:{},data:new ArrayBuffer(0)};
    }
    return remote.transport(request);
  };
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async()=>{});await engine.sync();
  assert.equal(engine.progress.phase,'retrying');assert.equal(attempts,3);assert.equal(local.files.size,80);
  assert.equal(engine.progress.failed,1);assert.equal(engine.state.discovery,undefined);
});

test('a committed MOVE followed by HTTP 500 is not blindly repeated and converges next check',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();local.set('new.txt','mine');let injected=false;let moves=0;
  const transport:Transport=async request=>{
    const response=await remote.transport(request);
    if(request.method==='MOVE'&&relative(request.headers.Destination!,remote)==='new.txt'){
      moves++;if(!injected){injected=true;return {status:500,headers:{},data:new ArrayBuffer(0)};}
    }
    return response;
  };
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async()=>{});await engine.sync();
  assert.equal(engine.progress.phase,'retrying');assert.equal(moves,1);assert.equal(engine.state.baselines['new.txt'],undefined);
  assert.equal(decode(remote.files.get('new.txt')!),'mine');await ok(engine);
  assert.equal(moves,1);assert.deepEqual(engine.state.conflicts,{});assert.equal(engine.pending,0);
});

test('a committed PUT followed by HTTP 500 preserves the accepted contents without a conflict',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();remote.set('note.md','before');let injected=false;
  const transport:Transport=async request=>{
    const response=await remote.transport(request);
    if(!injected&&request.method==='PUT'&&relative(request.url,remote)==='note.md'){
      injected=true;return {status:500,headers:{},data:new ArrayBuffer(0)};
    }
    return response;
  };
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async()=>{});await ok(engine);
  local.set('note.md','after');engine.mark('note.md');await ok(engine);
  assert.equal(decode(remote.files.get('note.md')!),'after');assert.deepEqual(engine.state.conflicts,{});
});

test('a DELETE returning HTTP 500 after commit never deletes a recreated remote file',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();remote.set('note.md','before');let deletes=0;
  const transport:Transport=async request=>{
    const response=await remote.transport(request);
    if(request.method==='DELETE'&&relative(request.url,remote)==='note.md'){
      deletes++;remote.set('note.md','recreated by another device');return {status:500,headers:{},data:new ArrayBuffer(0)};
    }
    return response;
  };
  const config=settings();config.syncDeletions=true;
  const engine=new SyncEngine(config,'fake',local,transport,undefined,async()=>{});await ok(engine);
  await local.trash('note.md');engine.mark('note.md');await engine.sync();
  assert.equal(engine.progress.phase,'retrying');assert.equal(deletes,1);assert.ok(engine.state.baselines['note.md']);
  await ok(engine);assert.equal(deletes,1);assert.equal(decode(remote.files.get('note.md')!),'recreated by another device');
  assert.equal(local.text(engine.state.conflicts['note.md']!.copyPath),'recreated by another device');
});

test('a widespread server failure bounds requests and rotates failed jobs behind unattempted work',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();let firstCycle=true;let saved:State|undefined;const failed=new Set<string>();
  for(let i=0;i<100;i++)remote.set(`note-${i}.md`,'note');
  const transport:Transport=async request=>{
    const path=relative(request.url,remote);
    if(request.method==='GET'&&(firstCycle||failed.has(path))){failed.add(path);return {status:503,headers:{},data:new ArrayBuffer(0)};}
    return remote.transport(request);
  };
  const config=settings();config.concurrency=1;
  const engine=new SyncEngine(config,'fake',local,transport,undefined,async state=>{saved=structuredClone(state);});
  await engine.sync();assert.equal(engine.progress.phase,'error');assert.equal(failed.size,4);
  assert.equal(saved?.pendingPaths?.length,100);assert.equal(engine.state.lastSuccess,0);
  assert.ok(!failed.has(saved!.pendingPaths![0]!));
  firstCycle=false;await engine.sync();assert.equal(local.files.size,96);assert.equal(engine.pending,4);
});

test('a failing folder listing cannot authorize remote deletions or discard its cache',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();remote.set('folder/note.md','keep');let failing=false;
  const transport:Transport=request=>failing&&request.method==='PROPFIND'&&request.headers.Depth==='1'&&relative(request.url,remote)==='folder'
    ?Promise.resolve({status:500,headers:{},data:new ArrayBuffer(0)}):remote.transport(request);
  const config=settings();config.syncDeletions=true;
  const engine=new SyncEngine(config,'fake',local,transport,undefined,async()=>{});await ok(engine);
  const cache=structuredClone(engine.state.directories);remote.remove('folder/note.md');failing=true;await engine.sync();
  assert.equal(engine.progress.phase,'error');assert.match(engine.progress.error,/PROPFIND \/folder/);
  assert.deepEqual(engine.state.directories,cache);assert.equal(local.text('folder/note.md'),'keep');assert.ok(engine.state.baselines['folder/note.md']);
  failing=false;await ok(engine);assert.equal(local.files.has('folder/note.md'),false);
});

test('HTTP diagnostics omit response bodies, server URLs, and malformed request identifiers',async()=>{
  const client=new DavClient(settings(),'fake-secret',async()=>({status:500,headers:{'x-request-id':'unsafe secret\nheader'},data:encode('private server details').buffer as ArrayBuffer}));
  await assert.rejects(client.stat('folder/note.md'),error=>{
    assert.match(String(error),/HTTP 500\. PROPFIND \/folder\/note.md/);
    assert.doesNotMatch(String(error),/secret|https:|private|Authorization/);return true;
  });
});

test('temporary server errors automatically reduce actual HTTP concurrency',async()=>{
  let active=0;let maxAfterError=0;let injected=false;
  const config=settings();config.concurrency=4;
  const client=new DavClient(config,'fake',async()=>{
    active++;
    if(injected)maxAfterError=Math.max(maxAfterError,active);
    await new Promise(resolve=>setTimeout(resolve,5));active--;
    if(!injected){injected=true;return {status:500,headers:{},data:new ArrayBuffer(0)};}
    return {status:200,headers:{},data:new ArrayBuffer(0)};
  });
  await client.request('GET','first.md');assert.equal(client.concurrency,2);
  await Promise.all(Array.from({length:20},(_,i)=>client.request('GET',`note-${i}.md`)));
  assert.equal(maxAfterError,2);assert.equal(client.concurrency,2);
});

test('Pause releases requests waiting for an available HTTP slot',async()=>{
  let started=0;const config=settings();config.concurrency=1;
  const client=new DavClient(config,'fake',()=>{started++;return new Promise(()=>{});});
  const pending=Array.from({length:4},()=>client.request('GET','note.md'));const all=Promise.allSettled(pending);
  await new Promise(resolve=>setTimeout(resolve,10));client.stop();const result=await all;
  assert.equal(started,1);assert.ok(result.every(r=>r.status==='rejected'&&/paused/.test(String(r.reason))));
});

test('a busy server rejecting concurrent downloads converges after automatic throttling',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();let active=0;let rejected=0;
  for(let i=0;i<60;i++)remote.set(`note-${i}.txt`,'note');
  const transport:Transport=async request=>{
    if(request.method!=='GET')return remote.transport(request);
    const busy=++active>2;await new Promise(resolve=>setTimeout(resolve,5));active--;
    if(busy){rejected++;return {status:500,headers:{},data:new ArrayBuffer(0)};}
    return remote.transport(request);
  };
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async()=>{});await ok(engine);
  assert.ok(rejected>0);assert.equal(local.files.size,60);assert.equal(engine.client.concurrency,1);assert.equal(engine.pending,0);
});

const missingParentXml='<?xml version="1.0"?><d:error xmlns:d="DAV" xmlns:s="http://sabredav.org/ns"><s:exception></s:exception><s:message>stat:could not read child node: internal error: Missing parent ID on node</s:message><s:errorcode></s:errorcode></d:error>';
const missingParentResponse=()=>({status:500,headers:{},data:encode(missingParentXml).buffer as ArrayBuffer});

test('missing parent metadata is identified without repeated requests or overload throttling',async()=>{
  let requests=0;const client=new DavClient(settings(),'fake',async()=>{requests++;return missingParentResponse();});
  await assert.rejects(client.stat('broken.md'),error=>{
    assert.ok(error instanceof Error);assert.match(error.message,/Missing parent ID on node/);
    assert.match(error.message,/Server repair is required/);assert.match(error.message,/file remains queued/);
    assert.equal((error as {metadataInvalid?:boolean}).metadataInvalid,true);assert.equal((error as {transient?:boolean}).transient,false);return true;
  });
  assert.equal(requests,1);assert.equal(client.concurrency,4);
});

test('a note omitted from a successful listing but failing its stat must never be treated as deleted',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();remote.set('folder/note.md','preserve me');let broken=false;let saved:State|undefined;
  const transport:Transport=request=>broken&&request.method==='PROPFIND'&&relative(request.url,remote)==='folder/note.md'?Promise.resolve(missingParentResponse()):remote.transport(request);
  const config=settings();config.syncDeletions=true;
  const engine=new SyncEngine(config,'fake',local,transport,undefined,async state=>{saved=structuredClone(state);});await ok(engine);
  const baseline=structuredClone(engine.state.baselines['folder/note.md']);
  remote.remove('folder/note.md');broken=true;await engine.sync();
  assert.equal(engine.progress.phase,'retrying');assert.match(engine.progress.error,/Server repair is required/);
  assert.equal(local.text('folder/note.md'),'preserve me');assert.deepEqual(saved?.baselines['folder/note.md'],baseline);
  assert.deepEqual(saved?.pendingPaths,['folder/note.md']);
  const restart=new SyncEngine(config,'fake',local,transport,saved,async()=>{});await restart.sync();
  assert.equal(local.text('folder/note.md'),'preserve me');assert.equal(restart.pending,1);
  // A genuine repair makes the note visible under its current validator again.
  broken=false;remote.set('folder/note.md','preserve me');await ok(restart);assert.equal(restart.pending,0);
});

test('many metadata-broken paths cannot starve healthy files during discovery',async()=>{
  const remote=new MemoryDav();const local=new MemoryVault();const counts=new Map<string,number>();
  for(let i=0;i<12;i++)local.set(`broken-${i}.md`,'local copy');
  for(let i=0;i<80;i++)remote.set(`folder-${i}/healthy.txt`,'healthy');
  const transport:Transport=request=>{
    const path=relative(request.url,remote);
    if(request.method==='PROPFIND'&&path.startsWith('broken-')){counts.set(path,(counts.get(path)??0)+1);return Promise.resolve(missingParentResponse());}
    return remote.transport(request);
  };
  const engine=new SyncEngine(settings(),'fake',local,transport,undefined,async()=>{});await engine.sync();
  assert.equal(engine.progress.phase,'retrying');assert.equal(engine.progress.failed,12);assert.equal(engine.pending,12);
  assert.equal(local.files.size,92);assert.equal(engine.state.discovery,undefined);assert.equal(counts.size,12);
  assert.ok([...counts.values()].every(n=>n===1));assert.equal(engine.client.concurrency,4);
  assert.equal(remote.calls.some(c=>['PUT','MOVE','DELETE'].includes(c.method)&&c.path.startsWith('broken-')),false);
});

test('only allowlisted valid WebDAV metadata errors receive a storage diagnosis',async()=>{
  const secret='private-response-body';const response=missingParentResponse();response.data=encode(missingParentXml.replace('stat:could not read child node:',secret+':')).buffer as ArrayBuffer;
  const client=new DavClient(settings(),'fake',async()=>response);
  await assert.rejects(client.stat('note.md'),error=>{assert.doesNotMatch(String(error),/private-response-body/);assert.match(String(error),/Missing parent ID/);return true;});
  let calls=0;const malformed=new DavClient(settings(),'fake',async()=>{calls++;return {status:500,headers:{},data:encode('not XML: Missing parent ID on node').buffer as ArrayBuffer};});
  await assert.rejects(malformed.stat('note.md'),error=>{assert.doesNotMatch(String(error),/Server repair/);return true;});assert.equal(calls,3);
});
