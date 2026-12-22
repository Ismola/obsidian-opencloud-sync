import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine,targetKey } from '../src/engine';
import { DavDownloadLimitError } from '../src/dav';
import { Rules } from '../src/rules';
import { canvasLinks,referenceTargets } from '../src/references';
import { upgradedSettings } from '../src/settings-data';
import type { Settings,State,Transport } from '../src/types';
import { DEFAULTS } from '../src/types';
import { MemoryDav,MemoryVault,settings } from './helpers';
import { IndexedDav } from '../scripts/indexed-dav';
import { ReferenceVault } from '../scripts/reference-fixture';
async function settle(engine:SyncEngine){for(let i=0;i<5;i++){await engine.sync();if(engine.progress.phase==='idle'&&engine.pending===0)return;}assert.fail(engine.progress.error);}
function fixture(config:Settings=settings(),remote=new IndexedDav(),transport?:Transport){
  const local=new ReferenceVault();let saved:State|undefined;
  const make=(state?:State)=>new SyncEngine(config,'fake',local,transport??remote.transport,state,async s=>{saved=structuredClone(s);});
  return {local,remote,engine:make(),make,get saved(){return saved;}};
}

test('all default attachment formats download only when referenced by a synced note',async()=>{
  const f=fixture(),extensions='png,jpg,jpeg,gif,webp,avif,svg,bmp,heic,heif,pdf,flac,m4a,mp3,ogg,wav,webm,3gp,mkv,mov,mp4,ogv,zip,csv,docx,unknown'.split(',');
  f.local.declare('Notes/one.md',[...extensions.map(ext=>'Media/asset.'+ext),'Media/no-extension']);f.remote.set('Notes/one.md','references');
  f.remote.set('Media/no-extension','referenced without extension');f.remote.set('Unrelated/no-extension','never download');
  for(const ext of extensions){f.remote.set('Media/asset.'+ext,new Uint8Array(257).fill(ext.length));f.remote.set('Unrelated/ignored.'+ext,'never download');}
  await settle(f.engine);assert.equal(f.local.files.size,extensions.length+2);assert.equal(f.local.text('Media/no-extension'),'referenced without extension');
  for(const ext of extensions)assert.deepEqual(f.local.files.get('Media/asset.'+ext)?.data,f.remote.files.get('Media/asset.'+ext));
  assert.equal(f.remote.calls.some(call=>call.method==='GET'&&call.path.startsWith('Unrelated/')),false);
  assert.deepEqual(f.engine.state.conflicts,{});
  await settle(f.engine);f.remote.reset();f.local.reads=0;const refReads=f.local.referenceReads;await settle(f.engine);
  assert.equal(f.remote.calls.length,1);assert.equal(f.local.reads,0);assert.equal(f.local.referenceReads,refReads);
});

test('size boundaries are checked from metadata before GET, including zero-sized files',async()=>{
  const config=settings();config.rules[1]!.maxDownloadMB=1/1024;
  const f=fixture(config),sizes=[0,1,1023,1024,1025];f.local.declare('note.md',sizes.map(size=>'Media/'+size+'.pdf'));f.remote.set('note.md','sizes');
  for(const size of sizes)f.remote.set('Media/'+size+'.pdf',new Uint8Array(size));await settle(f.engine);
  for(const size of sizes)assert.equal(f.local.files.has('Media/'+size+'.pdf'),size<=1024);
  assert.equal(f.remote.calls.some(call=>call.method==='GET'&&call.path==='Media/1025.pdf'),false);
  await settle(f.engine);f.remote.reset();await settle(f.engine);assert.equal(f.remote.calls.length,1);
});

test('raising a download limit resumes attachment selection without rereading notes or losing state',async()=>{
  const config=settings();config.rules[1]!.maxDownloadMB=1/1024;const f=fixture(config);
  f.local.declare('note.md',['asset.pdf']);f.remote.set('note.md','note');f.remote.set('asset.pdf',new Uint8Array(2048));await settle(f.engine);
  assert.equal(f.local.files.has('asset.pdf'),false);const baseline=structuredClone(f.engine.state.baselines['note.md']);
  config.rules[1]!.maxDownloadMB=0;f.remote.reset();f.local.reads=0;const next=f.make(f.saved);await settle(next);
  assert.equal(f.local.files.has('asset.pdf'),true);assert.deepEqual(next.state.baselines['note.md'],baseline);
  assert.equal(f.remote.calls.some(c=>c.method==='GET'&&c.path==='note.md'),false);
});

test('extension filters can expand without discarding note baselines or pending conflicts',async()=>{
  const config=settings();config.rules[1]={...config.rules[1]!,kind:'extensions',pattern:'png,pdf'};
  const f=fixture(config);f.local.declare('note.md',['data.csv']);f.remote.set('note.md','note');f.remote.set('data.csv','csv');await settle(f.engine);
  f.local.set('conflict.md','local');f.remote.set('conflict.md','remote');f.engine.mark('conflict.md');await settle(f.engine);const conflict=structuredClone(f.engine.state.conflicts['conflict.md']);
  const baseline=structuredClone(f.engine.state.baselines['note.md']);f.engine.settings.rules[1]!.pattern+=',csv';
  f.remote.reset();const next=f.make(f.saved);await settle(next);assert.equal(f.local.text('data.csv'),'csv');assert.deepEqual(next.state.baselines['note.md'],baseline);
  assert.equal(f.remote.calls.some(c=>c.method==='GET'&&c.path==='note.md'),false);
  assert.deepEqual(next.state.conflicts['conflict.md'],conflict);
});

test('explicit upload-only and exclusion rules win over referenced attachment downloads',async()=>{
  const config=settings();config.rules.unshift({name:'Upload',kind:'extensions',pattern:'png',mode:'upload',embeddedOnly:true},{name:'Private',kind:'regex',pattern:'^Private/',mode:'ignore'});
  const f=fixture(config);f.local.declare('note.md',['image.png','Private/paper.pdf']);f.remote.set('note.md','links');f.remote.set('image.png','image');f.remote.set('Private/paper.pdf','private');await settle(f.engine);
  assert.equal(f.local.files.size,1);assert.equal(f.remote.calls.some(c=>c.method==='GET'&&c.path!=='note.md'),false);
});

test('removing a reference stops transfers and never authorizes deleting either attachment copy',async()=>{
  const f=fixture({...settings(),syncDeletions:true});f.local.declare('note.md',['asset.pdf']);f.remote.set('note.md','reference');f.remote.set('asset.pdf','original');await settle(f.engine);
  f.local.declare('note.md',[]);f.local.set('note.md','no reference');f.engine.mark('note.md');f.remote.set('asset.pdf','NAS changed');f.remote.reset();await settle(f.engine);
  assert.equal(f.local.text('asset.pdf'),'original');assert.equal(new TextDecoder().decode(f.remote.files.get('asset.pdf')!),'NAS changed');
  assert.equal(f.remote.calls.some(c=>c.path==='asset.pdf'&&['GET','DELETE','PUT'].includes(c.method)),false);
});

test('new local referenced audio uploads, and unreferenced local audio remains excluded',async()=>{
  const f=fixture();f.local.declare('note.md',[{link:'recording.webm',resolved:'recording.webm'}]);f.local.set('recording.webm','audio');f.local.set('unused.webm','unused');f.local.set('note.md','![[recording.webm]]');await settle(f.engine);
  assert.ok(f.remote.files.has('recording.webm'));assert.equal(f.remote.files.has('unused.webm'),false);
});

test('a remote attachment growing over the limit is skipped without a false conflict or local deletion',async()=>{
  const config={...settings(),syncDeletions:true};config.rules[1]!.maxDownloadMB=1/1024;const f=fixture(config);
  f.local.declare('note.md',['asset.pdf']);f.remote.set('note.md','reference');f.remote.set('asset.pdf',new Uint8Array(512));await settle(f.engine);
  f.remote.set('asset.pdf',new Uint8Array(2048));f.remote.reset();await settle(f.engine);
  assert.equal(f.local.files.get('asset.pdf')?.data.length,512);assert.deepEqual(f.engine.state.conflicts,{});assert.equal(f.remote.calls.some(c=>c.method==='GET'&&c.path==='asset.pdf'),false);
  config.rules[1]!.maxDownloadMB=0;const restarted=f.make(f.saved);await settle(restarted);assert.equal(f.local.files.get('asset.pdf')?.data.length,2048);
});

test('a failing referenced attachment metadata probe does not prevent healthy note downloads',async()=>{
  const remote=new IndexedDav();let failed=true;const transport:Transport=async request=>failed&&request.method==='PROPFIND'&&request.url.endsWith('/asset.pdf')?{status:500,headers:{},data:new ArrayBuffer(0)}:remote.transport(request);
  const f=fixture(settings(),remote,transport);f.local.declare('note.md',['asset.pdf']);remote.set('note.md','reference');remote.set('asset.pdf','attachment');remote.set('healthy.md','healthy');
  await f.engine.sync();assert.equal(f.local.text('healthy.md'),'healthy');assert.equal(f.engine.pending,1);assert.equal(f.engine.progress.phase,'retrying');
  failed=false;await settle(f.engine);assert.equal(f.local.text('asset.pdf'),'attachment');
});

test('a new local note edit uploads while an attachment GET remains in progress',async()=>{
  const remote=new IndexedDav();let hold=false;let release!:()=>void;let started!:()=>void;let uploaded!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),began=new Promise<void>(resolve=>{started=resolve;}),noteUploaded=new Promise<void>(resolve=>{uploaded=resolve;});
  const transport:Transport=async request=>{
    if(hold&&request.method==='GET'&&request.url.endsWith('/asset.pdf')){started();await gate;}
    const response=await remote.transport(request);if(hold&&request.method==='PUT'&&request.url.endsWith('/note.md'))uploaded();return response;
  };
  const f=fixture(settings(),remote,transport);f.local.declare('note.md',['asset.pdf']);remote.set('note.md','reference');remote.set('asset.pdf','before');await settle(f.engine);
  remote.set('asset.pdf','after');hold=true;const sync=f.engine.sync();
  try {
    await began;f.local.set('note.md','edit during attachment transfer');f.engine.mark('note.md');void f.engine.sync();
    await Promise.race([noteUploaded,new Promise((_,reject)=>setTimeout(()=>reject(Error('Note edit waited for attachment')),500))]);
    assert.equal(f.engine.running,true);assert.equal(new TextDecoder().decode(remote.files.get('note.md')!),'edit during attachment transfer');
  } finally {release();await sync;}
  assert.equal(f.local.text('asset.pdf'),'after');assert.deepEqual(f.engine.state.conflicts,{});
});

test('a newly referenced local recording uploads without waiting for a held NAS attachment',async()=>{
  const remote=new IndexedDav();let hold=false;let release!:()=>void;let started!:()=>void;let uploaded!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),began=new Promise<void>(resolve=>{started=resolve;}),recordingUploaded=new Promise<void>(resolve=>{uploaded=resolve;});
  const transport:Transport=async request=>{if(hold&&request.method==='GET'&&request.url.endsWith('/asset.pdf')){started();await gate;}const response=await remote.transport(request);if(hold&&request.method==='MOVE')uploaded();return response;};
  const f=fixture(settings(),remote,transport);f.local.declare('note.md',['asset.pdf']);remote.set('note.md','reference');remote.set('asset.pdf','before');await settle(f.engine);
  remote.set('asset.pdf','after');hold=true;const sync=f.engine.sync();
  try {
    await began;f.local.set('recording.webm','audio');f.local.declare('note.md',['asset.pdf',{link:'recording.webm',resolved:'recording.webm'}]);f.local.set('note.md','new reference');f.engine.mark('note.md');f.engine.mark('recording.webm');void f.engine.sync();
    await Promise.race([recordingUploaded,new Promise((_,reject)=>setTimeout(()=>reject(Error('Recording waited for attachment')),500))]);assert.ok(remote.files.has('recording.webm'));assert.equal(f.engine.running,true);
  }finally{release();await sync;}
});

for(const operation of ['edit','move','delete'] as const)test(`core metadata observer handles a NAS ${operation} during a held attachment without losing offline edits`,async()=>{
  const remote=new IndexedDav();let hold=false;let release!:()=>void;let started!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),began=new Promise<void>(resolve=>{started=resolve;});
  const transport:Transport=async request=>{if(hold&&request.method==='GET'&&request.url.endsWith('/asset.pdf')){started();await gate;}return remote.transport(request);};
  const config={...settings(),syncDeletions:true,pollSeconds:0.01};const f=fixture(config,remote,transport);
  f.local.declare('Notes/note.md',['asset.pdf']);remote.set('Notes/note.md','reference');remote.set('asset.pdf','before');await settle(f.engine);
  remote.set('asset.pdf','after');hold=true;const sync=f.engine.sync();
  try {
    await began;
    if(operation==='edit')remote.set('Notes/note.md','edited on NAS');
    if(operation==='move'){f.local.set('Notes/note.md','offline edit');f.engine.mark('Notes/note.md');remote.moveFolder('Notes','Moved');void f.engine.sync();}
    if(operation==='delete')remote.remove('Notes/note.md');
    if(operation==='edit'){
      const start=performance.now();while(f.local.text('Notes/note.md')!=='edited on NAS'&&performance.now()-start<1000)await new Promise(resolve=>setTimeout(resolve,5));
      assert.equal(f.local.text('Notes/note.md'),'edited on NAS');assert.equal(f.engine.running,true);
    }else{
      await new Promise(resolve=>setTimeout(resolve,75));assert.equal(f.local.files.has('Notes/note.md'),true);assert.equal(f.local.files.has('Moved/note.md'),false);
    }
  }finally{release();await sync;}
  hold=false;await settle(f.engine);
  if(operation==='move'){assert.equal(f.local.text('Moved/note.md'),'offline edit');assert.equal(new TextDecoder().decode(remote.files.get('Moved/note.md')!),'offline edit');assert.equal(remote.files.has('Notes/note.md'),false);}
  if(operation==='delete')assert.equal(f.local.files.has('Notes/note.md'),false);
  assert.deepEqual(f.engine.state.conflicts,{});
});

test('canvas and base files synchronize both ways by default',async()=>{
  const f=fixture();f.remote.set('Board.canvas','{"nodes":[],"edges":[]}');f.remote.set('Table.base','views: []');await settle(f.engine);
  f.local.set('Board.canvas','{"nodes":[{"id":"one","type":"text","text":"edit"}]}');f.engine.mark('Board.canvas');await settle(f.engine);
  assert.equal(new TextDecoder().decode(f.remote.files.get('Board.canvas')!),f.local.text('Board.canvas'));assert.equal(f.local.text('Table.base'),'views: []');
});

test('legacy default upgrade keeps note baselines and discovers previously excluded core files',async()=>{
  const legacy=settings();legacy.rules=[{name:'Notes',kind:'extensions',pattern:'md,txt',mode:'both'},{name:'Embedded images',kind:'extensions',pattern:'png,jpg,jpeg,gif,webp,avif,svg,bmp,heic,heif',mode:'upload',embeddedOnly:true}];
  const remote=new MemoryDav(),local=new MemoryVault();remote.set('note.md','original');remote.set('board.canvas','{}');let saved:State|undefined;
  const old=new SyncEngine(legacy,'fake',local,remote.transport,undefined,async s=>{saved=structuredClone(s);});await settle(old);const baseline=structuredClone(saved!.baselines['note.md']);
  const config=upgradedSettings(legacy);remote.reset();const next=new SyncEngine(config,'fake',local,remote.transport,saved,async()=>{});await settle(next);
  assert.deepEqual(next.state.baselines['note.md'],baseline);assert.equal(local.text('board.canvas'),'{}');assert.equal(remote.calls.some(c=>c.method==='GET'&&c.path==='note.md'),false);
});

test('upgrading a full set of 64 custom rules does not overflow the supported rule count',()=>{
  const config=settings();config.rules=Array.from({length:64},(_,i)=>({name:'Custom '+i,kind:'extensions',pattern:'ext'+i,mode:'upload'}));
  const next=upgradedSettings(config);assert.equal(next.rules.length,64);assert.deepEqual(next.rules,config.rules);assert.doesNotThrow(()=>new Rules(next.rules));
});

test('the previous default allowlist upgrades to exactly two rules without reimporting notes',async()=>{
  const old=settings();old.rules[1]={...old.rules[1]!,kind:'extensions',pattern:'png,jpg,jpeg,gif,webp,avif,svg,bmp,heic,heif,pdf,flac,m4a,mp3,ogg,wav,webm,3gp,mkv,mov,mp4,ogv'};
  const f=fixture(old);f.local.declare('note.md',['archive.zip']);f.remote.set('note.md','[[archive.zip]]');f.remote.set('archive.zip','archive');
  await settle(f.engine);assert.equal(f.local.files.has('archive.zip'),false);const baseline=structuredClone(f.engine.state.baselines['note.md']);
  const next=upgradedSettings(old);assert.equal(next.rules.length,2);assert.deepEqual(next.rules,DEFAULTS.rules);
  f.remote.reset();const engine=new SyncEngine(next,'fake',f.local,f.remote.transport,f.saved,async()=>{});await settle(engine);
  assert.equal(f.local.text('archive.zip'),'archive');assert.deepEqual(engine.state.baselines['note.md'],baseline);
  assert.equal(f.remote.calls.some(c=>c.method==='GET'&&c.path==='note.md'),false);
  const custom=structuredClone(old);custom.rules[1]!.maxDownloadMB=5;assert.deepEqual(upgradedSettings(custom).rules,custom.rules);
});

test('size limits do not change target identity; a different server still cannot reuse baselines',()=>{
  const a=settings(),b=settings();b.rules[1]!.maxDownloadMB=50;assert.equal(targetKey(a),targetKey(b));b.url='https://other.example.com';assert.notEqual(targetKey(a),targetKey(b));
});

test('unsafe size values are rejected before sync',()=>{for(const size of [-1,NaN,Infinity,1048577]){const config=settings();config.rules[1]!.maxDownloadMB=size;assert.throws(()=>new Rules(config.rules));}});

test('reference resolution supports relative/root/encoded/fragment/alias links and rejects ambiguous or external paths',()=>{
  const paths=['Media/á foto.png','Media/audio.webm','Media/100% ready.pdf','Other/root-only.pdf','Notes/near.pdf','Other/near.pdf','A/duplicate.pdf','B/duplicate.pdf'];
  const refs=[{source:'Notes/note.md',link:'../Media/%C3%A1%20foto.png#section|alias'},{source:'Notes/note.md',link:'/Media/audio.webm'},{source:'Notes/note.md',link:'near.pdf'},{source:'note.md',link:'duplicate.pdf'},{source:'note.md',link:'https://external.example/near.pdf'},{source:'note.md',link:'../../Media/audio.webm'},{source:'note.md',link:'%2f%2fevil.test/near.pdf'},{source:'note.md',link:'missing.pdf'}];
  refs.push({source:'note.md',link:'Media/100% ready.pdf'});
  refs.push({source:'note.md',link:'/root-only.pdf'});
  assert.deepEqual([...referenceTargets(refs,paths)].sort(),['Media/audio.webm','Media/á foto.png','Media/100% ready.pdf','Notes/near.pdf'].sort());
});

test('canvas cards, group backgrounds and Markdown text cards supply attachment references',()=>{
  const links=canvasLinks(JSON.stringify({nodes:[{type:'file',file:'Media/file.pdf'},{type:'group',background:'Media/background.png'},{type:'file',file:'Media/image # 100%.png'},{type:'text',text:'![[photo.png|400]] [audio](audio.webm) ![img](<a%20b.png>) `[[ignore.pdf]]`\n```\n[[ignore2.pdf]]\n```'},{type:'link',url:'https://example.com'}]}));
  assert.deepEqual(links,['/Media/file.pdf','/Media/background.png','/Media/image%20%23%20100%25.png','photo.png|400','audio.webm','a%20b.png']);
  assert.ok(referenceTargets(links.map(link=>({source:'Nested/Board.canvas',link})),['Media/image # 100%.png']).has('Media/image # 100%.png'));
});

test('an oversized body with lying metadata is refused without blocking healthy notes',async()=>{
  const config=settings();config.rules[1]!.maxDownloadMB=1/1024;const remote=new IndexedDav();
  const transport:Transport=async request=>{const response=await remote.transport(request);if(request.method==='PROPFIND')response.data=new TextEncoder().encode(new TextDecoder().decode(response.data).replace(/<d:getcontentlength>2048<\/d:getcontentlength>/g,'<d:getcontentlength>1</d:getcontentlength>')).buffer;return response;};
  const f=fixture(config,remote,transport);f.local.declare('note.md',['asset.pdf']);remote.set('note.md','reference');remote.set('asset.pdf',new Uint8Array(2048));remote.set('healthy.txt','healthy');
  await f.engine.sync();assert.equal(f.local.text('healthy.txt'),'healthy');assert.equal(f.local.files.has('asset.pdf'),false);assert.equal(f.engine.pending,1);assert.match(f.engine.progress.error,/size limit/);
  await assert.rejects(f.engine.client.download('asset.pdf',remote.tags.get('asset.pdf')!,1024),DavDownloadLimitError);
});

test('fresh NAS reset rebuilds references from restored notes and keeps only eligible referenced assets',async()=>{
  const f=fixture();f.local.declare('old-local.md',['Media/old-only.pdf']);f.local.set('old-local.md','discard');
  f.local.declare('Notes/remote.md',['Media/referenced.pdf']);
  f.remote.set('Notes/remote.md','[PDF](../Media/referenced.pdf)');f.remote.set('Media/referenced.pdf','NAS PDF');f.remote.set('Media/old-only.pdf','never select from discarded note');
  await f.engine.beginRecovery(true);await settle(f.engine);
  assert.equal(f.local.files.has('old-local.md'),false);assert.equal(f.local.files.has('Media/old-only.pdf'),false);
  assert.equal(f.local.text('Notes/remote.md'),'[PDF](../Media/referenced.pdf)');assert.equal(f.local.text('Media/referenced.pdf'),'NAS PDF');
  assert.equal(f.engine.state.recovery,undefined);assert.ok(f.remote.calls.every(c=>['GET','PROPFIND'].includes(c.method)));
});
