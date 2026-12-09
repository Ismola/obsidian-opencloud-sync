import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../src/engine';
import { DavError } from '../src/dav';
import { CONFLICT_DIR } from '../src/rules';
import { MemoryDav, MemoryVault, settings, decode } from './helpers';
import type { Settings, State } from '../src/types';

async function fixture(count=3,config:Settings=settings()) {
  const remote=new MemoryDav(),local=new MemoryVault();const writes:State[]=[];
  for(let i=0;i<count;i++){local.set(`folder/note-${i}.md`,`local ${i}`);remote.set(`folder/note-${i}.md`,`remote ${i}`);}
  const engine=new SyncEngine(config,'fake',local,remote.transport,undefined,async s=>{writes.push(structuredClone(s));});
  await engine.sync();assert.equal(engine.progress.phase,'idle',engine.progress.error);writes.length=0;remote.reset();
  return {engine,remote,local,writes};
}

test('use all remote resolves 1000 conflicts with chunked persistence and a single copy cleanup',async()=>{
  const {engine,remote,local,writes}=await fixture(1000);
  let cleanups=0;const cleanup=local.cleanupConflicts.bind(local);
  local.cleanupConflicts=async(...args)=>{cleanups++;assert.equal(Object.keys(writes[writes.length-1]!.conflicts).length,0);await cleanup(...args);};
  const result=await engine.resolveAll('remote');
  assert.deepEqual({...result,errors:[]},{choice:'remote',total:1000,processed:1000,resolved:1000,failed:0,active:false,errors:[]});
  assert.equal(cleanups,1);assert.equal(writes.length,Math.ceil(1000/32)+2);
  for(let i=0;i<1000;i++){assert.equal(local.text(`folder/note-${i}.md`),`remote ${i}`);assert.equal(decode(remote.files.get(`folder/note-${i}.md`)! ),`remote ${i}`);}
  assert.deepEqual(engine.state.conflicts,{});assert.equal([...local.files.keys()].some(path=>path.startsWith(CONFLICT_DIR+'/')),false);
});
test('use all local uploads every chosen note and preserves manual conflict-folder content',async()=>{
  const {engine,remote,local}=await fixture(40);local.set(CONFLICT_DIR+'/manual.md','keep');
  const result=await engine.resolveAll('local');assert.equal(result.resolved,40);assert.equal(result.failed,0);
  for(let i=0;i<40;i++)assert.equal(decode(remote.files.get(`folder/note-${i}.md`)! ),`local ${i}`);
  assert.equal(local.text(CONFLICT_DIR+'/manual.md'),'keep');assert.deepEqual(engine.state.conflicts,{});
});
test('changed local and remote versions stay unresolved without blocking other conflicts',async()=>{
  const {engine,remote,local}=await fixture(8);
  const copies=[engine.state.conflicts['folder/note-0.md']!.copyPath,engine.state.conflicts['folder/note-1.md']!.copyPath];
  local.set('folder/note-0.md','new local edit');remote.set('folder/note-1.md','new remote edit');
  const result=await engine.resolveAll('remote');assert.equal(result.resolved,6);assert.equal(result.failed,2);assert.equal(result.processed,8);
  assert.equal(local.text('folder/note-0.md'),'new local edit');assert.equal(local.text('folder/note-1.md'),'local 1');
  assert.deepEqual(Object.keys(engine.state.conflicts).sort(),['folder/note-0.md','folder/note-1.md']);
  for(const path of copies)assert.equal(local.files.has(path),true);assert.ok(result.errors.every(e=>/changed again/.test(e.message)));
});
test('bulk remote choice respects upload-only image rules and never downloads its bytes',async()=>{
  const {engine,remote,local}=await fixture(2);local.set('photo.png','local image',true);remote.set('photo.png','remote image');engine.mark('photo.png');await engine.sync();remote.reset();
  const result=await engine.resolveAll('remote');assert.equal(result.resolved,2);assert.equal(result.failed,1);assert.ok(engine.state.conflicts['photo.png']);
  assert.equal(local.text('photo.png'),'local image');assert.equal(remote.calls.some(c=>c.method==='GET'&&c.path==='photo.png'),false);
});
test('bulk resolution bounds parallel transfers, locks other resolutions and shares its active promise with polling',async()=>{
  const config=settings();config.concurrency=3;const {engine}=await fixture(10,config);
  let active=0,max=0;let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const download=engine.client.download.bind(engine.client);
  engine.client.download=async(...args)=>{active++;max=Math.max(max,active);await gate;try{return await download(...args);}finally{active--;}};
  const task=engine.resolveAll('remote');await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(engine.running,true);assert.equal(max,3);
  await assert.rejects(engine.resolve('folder/note-9.md','local'),/current sync/);
  await assert.rejects(engine.resolveAll('local'),/current sync/);
  const poll=engine.sync();release();const result=await task;await poll;
  assert.equal(result.resolved,10);assert.equal(engine.running,false);assert.equal(max,3);
});
test('Pause preserves completed choices and remaining conflicts across restart',async()=>{
  const config=settings();config.concurrency=1;const {engine,remote,local,writes}=await fixture(5,config);
  const download=engine.client.download.bind(engine.client);
  engine.client.download=async(path,etag)=>{if(path==='folder/note-1.md')engine.stop();return download(path,etag);};
  const result=await engine.resolveAll('remote');assert.equal(result.resolved,1);assert.equal(result.processed,1);assert.equal(result.failed,0);
  assert.equal(engine.progress.phase,'paused');assert.equal(Object.keys(engine.state.conflicts).length,4);
  const state=writes[writes.length-1]!;assert.equal(state.conflicts['folder/note-0.md'],undefined);assert.equal(local.text('folder/note-0.md'),'remote 0');
  const next=new SyncEngine(config,'fake',local,remote.transport,state,async()=>{});
  const resumed=await next.resolveAll('remote');assert.equal(resumed.resolved,4);assert.deepEqual(next.state.conflicts,{});
});
test('one denied conflict does not block healthy files and retains its auxiliary copy',async()=>{
  const {engine,remote,local}=await fixture(8);const copy=engine.state.conflicts['folder/note-0.md']!.copyPath;
  remote.failPath='folder/note-0.md';const result=await engine.resolveAll('local');
  assert.equal(result.failed,1);assert.equal(result.resolved,7);assert.equal(local.files.has(copy),true);
  assert.ok(engine.state.conflicts['folder/note-0.md']);assert.match(result.errors[0]!.message,/HTTP 403/);
});
test('a widespread outage bounds attempted files and keeps unprocessed conflicts available',async()=>{
  const config=settings();config.concurrency=2;const {engine}=await fixture(100,config);let calls=0;
  engine.client.stat=async path=>{calls++;throw new DavError(500,'PROPFIND',path);};
  const result=await engine.resolveAll('local');assert.ok(calls>=4&&calls<=5);assert.equal(result.resolved,0);assert.equal(result.failed,calls);
  assert.equal(Object.keys(engine.state.conflicts).length,100);assert.equal(engine.progress.phase,'error');assert.equal(result.active,false);
});
test('an empty batch is a no-op and a stopped engine cannot start a resolution',async()=>{
  const {engine,remote}=await fixture(0);remote.reset();assert.equal((await engine.resolveAll('remote')).total,0);assert.equal(remote.calls.length,0);
  engine.stop();await assert.rejects(engine.resolveAll('local'),/paused/);
});
test('a failed persistence never deletes conflict backups and unlocks the dashboard',async()=>{
  const {engine:initial,remote,local}=await fixture(4);const saved=structuredClone(initial.state);
  const copies=Object.values(saved.conflicts).map(c=>c.copyPath);
  const engine=new SyncEngine(settings(),'fake',local,remote.transport,saved,async()=>{throw new Error('Disk unavailable');});
  await assert.rejects(engine.resolveAll('remote'),/Disk unavailable/);
  assert.equal(engine.running,false);assert.equal(engine.bulkResolution?.active,false);
  for(const copy of copies)assert.equal(local.files.has(copy),true);
  assert.equal(engine.state.resolvedCopies?.length,4);
});
test('sync and single resolution notify the dashboard again after releasing their busy gate',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();let busy:boolean[]=[];let engine!:SyncEngine;
  engine=new SyncEngine(settings(),'fake',local,remote.transport,undefined,async()=>{},()=>{busy.push(engine.running);});
  local.set('a.md','local');remote.set('a.md','remote');await engine.sync();assert.equal(busy[busy.length-1],false);
  busy=[];await engine.resolve('a.md','remote');assert.equal(busy[busy.length-1],false);
});
