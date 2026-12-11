import test from 'node:test';
import assert from 'node:assert/strict';
import { DavClient, DavError } from '../src/dav';
import { SyncStoppedError } from '../src/util';
import { SyncEngine } from '../src/engine';
import type { State, Transport } from '../src/types';
import { MemoryDav, MemoryVault, settings } from './helpers';

test('an initial root import behind a compressing proxy finishes with strong origin validators',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault(),config=settings();config.remotePath='/';
  remote.root='https://test.example.com/remote.php/dav/spaces/storage%24space/';
  for(let i=0;i<96;i++)remote.set(`Área ${i%8}/Proyecto ${i%12}/Notas/nota ${i}.${i%2?'md':'txt'}`,'# Synthetic note\n'+'Unicode áéíóú. '.repeat(200));
  remote.set('Imágenes/unrelated.png','remote image');
  let gets=0;const transport:Transport=async request=>{
    const response=await remote.transport(request);
    if(request.method==='GET'&&response.status===200){
      gets++;
      // Cloudflare's documented compression behavior: a transformed GET has
      // W/"tag" while the PROPFIND body still contains the strong origin tag.
      if(request.headers['Accept-Encoding']!=='identity')response.headers.etag='W/'+response.headers.etag;
    }
    return response;
  };
  let saved:State|undefined;
  const engine=new SyncEngine(config,'fake',local,transport,undefined,async state=>{saved=structuredClone(state);});
  await engine.sync();
  assert.equal(engine.progress.phase,'idle',engine.progress.error);assert.equal(engine.pending,0);assert.equal(gets,96);
  for(const [path,bytes]of remote.files)if(/\.(md|txt)$/.test(path))assert.deepEqual(await local.read(path),bytes);
  assert.equal(local.files.has('Imágenes/unrelated.png'),false);assert.deepEqual(engine.state.conflicts,{});
  remote.reset();local.reads=0;
  const restarted=new SyncEngine(config,'fake',local,transport,saved,async()=>{});await restarted.sync();
  assert.equal(restarted.progress.phase,'idle');assert.equal(remote.calls.length,2); // ensureRoot + warm root stat
  assert.equal(local.reads,0);
});

test('conditional downloads request untransformed fresh bytes without extra metadata calls',async()=>{
  const remote=new MemoryDav();remote.set('note.md','expected');
  const client=new DavClient(settings(),'fake',async request=>{
    assert.equal(request.headers['Accept-Encoding'],'identity');
    assert.match(request.headers['Cache-Control']??'',/no-cache/);assert.match(request.headers['Cache-Control']??'',/no-transform/);
    assert.equal(request.headers['If-Match'],remote.tags.get('note.md'));
    return remote.transport(request);
  });
  assert.equal(new TextDecoder().decode(await client.download('note.md',remote.tags.get('note.md')!)),'expected');
  assert.equal(remote.calls.length,1);
});

for(const variant of ['weak','missing','different'] as const)test(`an unexpected ${variant} download validator cannot overwrite a local note`,async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();remote.set('note.md','original');let corrupt=false;
  const engine=new SyncEngine(settings(),'fake',local,async request=>{
    const response=await remote.transport(request);
    if(corrupt&&request.method==='GET'&&response.status===200){
      if(variant==='weak')response.headers.etag='W/'+response.headers.etag;
      else if(variant==='missing')delete response.headers.etag;
      else response.headers.etag='"different-version"';
    }
    return response;
  },undefined,async()=>{});
  await engine.sync();assert.equal(engine.progress.phase,'idle');
  const baseline=structuredClone(engine.state.baselines['note.md']);
  remote.set('note.md','remote update');corrupt=true;await engine.sync();
  assert.equal(local.text('note.md'),'original');assert.deepEqual(engine.state.baselines['note.md'],baseline);
  assert.equal(engine.pending,1);assert.doesNotMatch(engine.progress.error,/returned HTTP 412/);
  assert.match(engine.progress.error,/ETag|version/i);
  corrupt=false;await engine.sync();assert.equal(engine.progress.phase,'idle');assert.equal(local.text('note.md'),'remote update');
});

test('a real stale If-Match still fails instead of accepting newer unreviewed bytes',async()=>{
  const remote=new MemoryDav();remote.set('note.md','old');const old=remote.tags.get('note.md')!;remote.set('note.md','new');
  const client=new DavClient(settings(),'fake',remote.transport);
  await assert.rejects(client.download('note.md',old),error=>error instanceof DavError&&error.status===412&&/returned HTTP 412/.test(error.message));
});

test('a server ignoring GET If-Match cannot pass a newer version as the requested one',async()=>{
  const remote=new MemoryDav();remote.set('note.md','old');const old=remote.tags.get('note.md')!;remote.set('note.md','new');
  const client=new DavClient(settings(),'fake',request=>{
    const headers={...request.headers};delete headers['If-Match'];return remote.transport({...request,headers});
  });
  await assert.rejects(client.download('note.md',old),error=>error instanceof DavError&&error.status===412&&!/returned HTTP 412/.test(error.message));
});

test('a real edit between listing and first download converges without hiding the 412 protection',async()=>{
  const remote=new MemoryDav(),local=new MemoryVault();remote.set('note.md','old');let edited=false,preconditions=0;
  const engine=new SyncEngine(settings(),'fake',local,async request=>{
    if(!edited&&request.method==='GET'){edited=true;remote.set('note.md','concurrent edit');}
    const response=await remote.transport(request);if(request.method==='GET'&&response.status===412)preconditions++;return response;
  },undefined,async()=>{});
  await engine.sync();assert.equal(engine.progress.phase,'idle',engine.progress.error);
  assert.equal(preconditions,1);assert.equal(local.text('note.md'),'concurrent edit');assert.deepEqual(engine.state.conflicts,{});
});

test('known large transfers get bounded size-aware timeouts while note-sized requests stay at 30 seconds',async()=>{
  const remote=new MemoryDav();remote.set('large.pdf','payload');const native=globalThis.setTimeout;const deadlines:number[]=[];
  globalThis.setTimeout=((callback:Parameters<typeof native>[0],ms?:number,...args:unknown[])=>{if(ms&&ms>=30000)deadlines.push(ms);return native(callback,ms&&ms>=30000?ms/1000:ms,...args);}) as typeof native;
  try {
    const client=new DavClient(settings(),'fake',async request=>{await new Promise(resolve=>native(resolve,45));return remote.transport(request);});
    await client.download('large.pdf',remote.tags.get('large.pdf')!,0,10*1024**2);
    assert.equal(deadlines[0],170000);
    await assert.rejects(client.download('large.pdf',remote.tags.get('large.pdf')!),error=>error instanceof DavError&&/30 seconds/.test(error.message));
    const fast=new DavClient(settings(),'fake',remote.transport);await fast.request('PUT','huge.pdf',{},new ArrayBuffer(40*1024**2));assert.equal(deadlines[deadlines.length-1],300000);
  }finally{globalThis.setTimeout=native;}
});

test('Pause cancels a size-aware long download immediately instead of waiting for its deadline',async()=>{
  let began!:()=>void;const started=new Promise<void>(resolve=>{began=resolve;});
  const client=new DavClient(settings(),'fake',()=>{began();return new Promise(()=>{});});
  const request=client.download('large.pdf','"version"',0,10*1024**2);await started;const at=performance.now();client.stop();
  await assert.rejects(request,SyncStoppedError);assert.ok(performance.now()-at<500);
});
