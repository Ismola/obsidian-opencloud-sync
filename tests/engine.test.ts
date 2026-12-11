import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine, targetKey } from '../src/engine';
import { DavClient, DavError } from '../src/dav';
import { Rules, safePath, CONFLICT_DIR } from '../src/rules';
import { MemoryDav, MemoryVault, settings, encode } from './helpers';
import type { Settings, State } from '../src/types';
import { emptyState } from '../src/types';

function fixture(saved?:State,config:Settings=settings(),remote=new MemoryDav(),local=new MemoryVault()) {
  const writes:State[]=[];
  const engine=new SyncEngine(config,'fake-password',local,remote.transport,saved,async state=>{writes.push(structuredClone(state));});
  return {engine,remote,local,writes};
}
async function success(engine:SyncEngine):Promise<void>{await engine.sync();assert.notEqual(engine.progress.phase,'error',engine.progress.error);}

test('file status uses cached metadata without reads or requests and notices pending edits',async()=>{
  const {engine,local,remote}=fixture();local.set('note.md','note');
  assert.equal(engine.fileStatus((await local.stat('note.md'))!),'unsynced');
  await success(engine);local.reads=0;remote.reset();
  const note=(await local.stat('note.md'))!;
  for(let i=0;i<1000;i++)assert.equal(engine.fileStatus(note),'synced');
  assert.equal(local.reads,0);assert.equal(remote.calls.length,0);
  local.set('note.md','edited');assert.equal(engine.fileStatus((await local.stat('note.md'))!),'unsynced');
  engine.mark('note.md');await success(engine);assert.equal(engine.fileStatus((await local.stat('note.md'))!),'synced');
  engine.mark('note.md');assert.equal(engine.fileStatus((await local.stat('note.md'))!),'unsynced');
  await success(engine);const cached=engine.tree.files.get('note.md')!;
  engine.tree.record({...cached,etag:'"new-remote-version"'});assert.equal(engine.fileStatus((await local.stat('note.md'))!),'unsynced');
});
test('file status distinguishes conflicts and files excluded by upload and embedding rules',async()=>{
  const {engine,local,remote}=fixture();local.set('note.md','local');remote.set('note.md','remote');
  local.set('unused.png','image');local.set('embedded.png','image',true);local.set('other.pdf','pdf');
  assert.equal(engine.fileStatus((await local.stat('unused.png'))!),'excluded');
  assert.equal(engine.fileStatus((await local.stat('other.pdf'))!),'excluded');
  assert.equal(engine.fileStatus((await local.stat('embedded.png'))!),'unsynced');
  await success(engine);assert.equal(engine.fileStatus((await local.stat('note.md'))!),'conflict');
  assert.equal(engine.fileStatus((await local.stat('embedded.png'))!),'synced');
  await engine.resolve('note.md','remote');assert.equal(engine.fileStatus((await local.stat('note.md'))!),'synced');
});
test('concurrent transfers report status per file and notify only changed paths',async()=>{
  const local=new MemoryVault();const remote=new MemoryDav();const events:string[]=[];
  local.set('a.md','a');local.set('b.md','b');
  const engine=new SyncEngine(settings(),'fake',local,remote.transport,undefined,async()=>{},()=>{},path=>events.push(path));
  const original=engine.client.upload.bind(engine.client);
  const releases=new Map<string,()=>void>();
  engine.client.upload=async(path,...rest)=>{await new Promise<void>(resolve=>releases.set(path,resolve));return original(path,...rest);};
  const syncing=engine.sync();
  for(let i=0;releases.size<2&&i<1000;i++)await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal(releases.size,2);
  assert.equal(engine.fileStatus((await local.stat('a.md'))!),'syncing');assert.equal(engine.fileStatus((await local.stat('b.md'))!),'syncing');
  releases.get('a.md')!();
  for(let i=0;engine.fileStatus((await local.stat('a.md'))!)!=='synced'&&i<100;i++)await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal(engine.fileStatus((await local.stat('a.md'))!),'synced');assert.equal(engine.fileStatus((await local.stat('b.md'))!),'syncing');
  releases.get('b.md')!();await syncing;assert.equal(engine.fileStatus((await local.stat('b.md'))!),'synced');
  assert.ok(events.includes('a.md'));assert.ok(events.includes('b.md'));
  await success(engine); // Refresh the directory ETag changed by these uploads.
  events.length=0;await success(engine);assert.deepEqual(events,[]);
});
test('a failed transfer leaves the file unsynchronized instead of stuck in progress',async()=>{
  const {engine,local}=fixture();local.set('note.txt','note');engine.client.upload=async()=>{throw new Error('Network unavailable');};
  await engine.sync();assert.equal(engine.progress.phase,'error');assert.equal(engine.fileStatus((await local.stat('note.txt'))!),'unsynced');
});

test('default rules sync core files and select referenced attachments without bulk downloads',()=>{
  const rules=new Rules(settings().rules);
  assert.equal(rules.mode('Notes/note.MD'),'both');assert.equal(rules.mode('plain.txt'),'both');
  assert.equal(rules.download('photo.png'),false);assert.equal(rules.upload('photo.png',true),true);assert.equal(rules.upload('photo.png',false),false);
  assert.equal(rules.mode('budget.pdf'),'ignore');assert.equal(rules.mode('.obsidian/config.md'),'ignore');assert.equal(rules.mode(CONFLICT_DIR+'/copy.md'),'ignore');
});
test('regex priority and explicit directory exclusion',()=>{
  const rules=new Rules([{name:'Private',kind:'regex',pattern:'^Private/',mode:'ignore'},...settings().rules]);
  assert.equal(rules.mode('Private/x.md'),'ignore');assert.equal(rules.skipDirectory('Private'),true);assert.equal(rules.mode('Notes/x.txt'),'both');
});
test('invalid and common catastrophic regexes fail before syncing',()=>{
  for(const pattern of ['[','(a+)+$','(a|aa)+$','(?<=a)b','(a)\\1'])assert.throws(()=>new Rules([{name:'bad',kind:'regex',pattern,mode:'both'}]));
});
test('unsafe paths are rejected',()=>{for(const path of ['../x.md','a/../b','/absolute','a\\b','a//b','a\0b'])assert.throws(()=>safePath(path));});
test('new local MD and TXT are uploaded with safe atomic creation',async()=>{
  const {engine,local,remote}=fixture();local.set('hello.md','md');local.set('plain.txt','txt');await success(engine);
  assert.equal(new TextDecoder().decode(remote.files.get('hello.md')),'md');assert.equal(new TextDecoder().decode(remote.files.get('plain.txt')),'txt');
  assert.ok(remote.calls.some(c=>c.method==='MOVE'&&c.path.startsWith('.opencloud-sync/staging/')));
});
test('new remote MD and TXT download; remote image and PDF do not',async()=>{
  const {engine,local,remote}=fixture();remote.set('note.md','md');remote.set('plain.txt','txt');remote.set('photo.png',encode('image'));remote.set('document.pdf','pdf');await success(engine);
  assert.equal(local.text('note.md'),'md');assert.equal(local.text('plain.txt'),'txt');assert.equal(local.files.has('photo.png'),false);assert.equal(local.files.has('document.pdf'),false);
  assert.equal(remote.calls.some(c=>c.method==='GET'&&/\.(png|pdf)$/.test(c.path)),false);
});
test('embedded local images upload, unreferenced images do not',async()=>{
  const {engine,local,remote}=fixture();local.set('embedded.png','image',true);local.set('unreferenced.png','image',false);await success(engine);
  assert.equal(remote.files.has('embedded.png'),true);assert.equal(remote.files.has('unreferenced.png'),false);
});
test('local edits and remote edits propagate independently',async()=>{
  const {engine,local,remote}=fixture();local.set('local.md','a');remote.set('remote.txt','b');await success(engine);
  local.set('local.md','local edit');engine.mark('local.md');remote.set('remote.txt','remote edit');await success(engine);
  assert.equal(local.text('remote.txt'),'remote edit');assert.equal(new TextDecoder().decode(remote.files.get('local.md')),'local edit');
});
test('unchanged tree with ten thousand notes uses one request, no reads and no state write',async()=>{
  const {engine,local,remote,writes}=fixture();
  for(let i=0;i<10000;i++)remote.set(`folder-${i%100}/note-${i}.md`,'content');
  await success(engine);remote.reset();local.reads=0;const before=writes.length;
  await success(engine);assert.equal(remote.calls.length,1);assert.equal(remote.calls[0]?.depth,'0');assert.equal(local.reads,0);assert.equal(writes.length,before);
});
test('editing one branch does not list unchanged siblings',async()=>{
  const {engine,remote}=fixture();for(let i=0;i<50;i++)remote.set(`f-${i}/note.md`,'a');await success(engine);remote.reset();
  remote.set('f-7/note.md','changed');await success(engine);
  const listed=remote.calls.filter(c=>c.method==='PROPFIND'&&c.depth==='1').map(c=>c.path);
  assert.deepEqual(listed,['','f-7']);
});
test('restart reuses the remote tree and detects offline local edits',async()=>{
  const first=fixture();first.local.set('note.txt','initial');await success(first.engine);
  first.local.set('note.txt','offline edit');first.remote.reset();
  const second=fixture(structuredClone(first.engine.state),settings(),first.remote,first.local);await success(second.engine);
  assert.equal(new TextDecoder().decode(first.remote.files.get('note.txt')),'offline edit');
  assert.equal(first.remote.calls.filter(c=>c.method==='PROPFIND'&&c.depth==='1').length,1); // own previous upload changed root
});
test('restart with a fully warm cache performs no local file reads',async()=>{
  const first=fixture();first.remote.set('a.md','a');await success(first.engine);first.remote.reset();first.local.reads=0;
  const second=fixture(structuredClone(first.engine.state),settings(),first.remote,first.local);await success(second.engine);
  assert.equal(first.local.reads,0);assert.equal(first.remote.calls.filter(c=>c.depth==='1').length,0);
});
test('simultaneous edits preserve local and remote versions and block overwrites',async()=>{
  const {engine,local,remote}=fixture();remote.set('note.md','initial');await success(engine);
  local.set('note.md','local edit');engine.mark('note.md');remote.set('note.md','remote edit');await success(engine);
  assert.equal(local.text('note.md'),'local edit');const conflict=engine.state.conflicts['note.md'];assert.ok(conflict);assert.equal(local.text(conflict.copyPath),'remote edit');
  await success(engine);assert.equal(new TextDecoder().decode(remote.files.get('note.md')),'remote edit');
  await engine.resolve('note.md','local');assert.equal(new TextDecoder().decode(remote.files.get('note.md')),'local edit');assert.equal(engine.state.conflicts['note.md'],undefined);
});
test('conflict resolver refuses to overwrite a newer local edit',async()=>{
  const {engine,local,remote}=fixture();local.set('note.md','local');remote.set('note.md','remote');await success(engine);local.set('note.md','newest');
  await assert.rejects(engine.resolve('note.md','remote'),/updated to the latest/);assert.equal(local.text('note.md'),'newest');
});
test('conflict resolver supports keeping the remote version',async()=>{
  const {engine,local,remote}=fixture();local.set('a.txt','local');remote.set('a.txt','remote');await success(engine);await engine.resolve('a.txt','remote');assert.equal(local.text('a.txt'),'remote');
});
test('an edit during conflict resolution retains the conflict and its auxiliary copies',async()=>{
  const {engine,local,remote}=fixture();local.set('a.md','local');remote.set('a.md','remote');await success(engine);
  const previous=engine.state.conflicts['a.md']!;
  remote.afterGet=path=>{if(path==='a.md')local.set(path,'typing during resolution');};
  await assert.rejects(engine.resolve('a.md','remote'),/changed during resolution/);
  assert.equal(local.text('a.md'),'typing during resolution');
  const pending=engine.state.conflicts['a.md']!;assert.ok(pending);
  assert.equal(local.text(previous.copyPath),'remote');assert.equal(local.text(pending.copyPath),'remote');
});
test('upload-only image collision never downloads bytes',async()=>{
  const config=settings();config.rules[1]!.mode='upload';const {engine,local,remote}=fixture(undefined,config);local.set('same.png','local',true);remote.set('same.png','remote');await success(engine);
  assert.ok(engine.state.conflicts['same.png']);assert.equal(remote.calls.some(c=>c.method==='GET'&&c.path==='same.png'),false);assert.equal(local.text('same.png'),'local');
});
test('a local edit during download becomes a conflict instead of being overwritten',async()=>{
  const {engine,local,remote}=fixture();remote.set('a.md','first');await success(engine);remote.set('a.md','remote update');
  remote.afterGet=path=>{if(path==='a.md')local.set(path,'typing while downloading');};
  await success(engine);assert.equal(local.text('a.md'),'typing while downloading');assert.ok(engine.state.conflicts['a.md']);
});
test('remote images are not deleted when absent locally, even with deletions enabled',async()=>{
  const config=settings();config.syncDeletions=true;const {engine,remote}=fixture(undefined,config);remote.set('nas-only.png','image');await success(engine);await success(engine);
  assert.equal(remote.files.has('nas-only.png'),true);assert.equal(remote.calls.some(c=>['GET','DELETE','MOVE'].includes(c.method)&&c.path==='nas-only.png'),false);
});
test('deletions are not propagated by default',async()=>{
  const {engine,local,remote}=fixture();local.set('a.md','a');remote.set('b.md','b');await success(engine);
  local.files.delete('a.md');engine.mark('a.md');remote.remove('b.md');await success(engine);
  assert.equal(remote.files.has('a.md'),true);assert.equal(local.files.has('b.md'),true);
});
test('opt-in local deletion sends normal DELETE, remote deletion uses local trash',async()=>{
  const config=settings();config.syncDeletions=true;const {engine,local,remote}=fixture(undefined,config);remote.set('a.md','a');remote.set('b.txt','b');await success(engine);
  local.files.delete('a.md');engine.mark('a.md');remote.remove('b.txt');await success(engine);
  assert.equal(remote.files.has('a.md'),false);assert.equal(local.files.has('b.txt'),false);
  assert.ok(remote.calls.some(c=>c.method==='DELETE'&&c.path==='a.md'));
  assert.equal(remote.calls.some(c=>c.method==='MOVE'&&c.path==='a.md'),false);
  assert.equal([...remote.files.keys()].some(k=>k.startsWith('.opencloud-sync/trash/')),false);
});
test('bulk remote deletions are unlimited by default, even when all 100 notes disappear',async()=>{
  const config=settings();config.syncDeletions=true;assert.equal(config.remoteDeletionLimit,0);
  const {engine,remote,local}=fixture(undefined,config);
  for(let i=0;i<100;i++)remote.set(`note-${i}.md`,'note');await success(engine);
  for(let i=0;i<100;i++)remote.remove(`note-${i}.md`);
  local.set('new.txt','keep uploading');engine.mark('new.txt');await success(engine);
  assert.equal(local.list().length,1);assert.equal(new TextDecoder().decode(remote.files.get('new.txt')),'keep uploading');
});
test('an optional remote deletion limit preserves notes until raised or disabled',async()=>{
  const config=settings();config.syncDeletions=true;config.remoteDeletionLimit=3;
  const {engine,remote,local}=fixture(undefined,config);
  for(let i=0;i<4;i++)remote.set(`note-${i}.txt`,'note');await success(engine);
  for(let i=0;i<4;i++)remote.remove(`note-${i}.txt`);await engine.sync();
  assert.equal(engine.progress.phase,'error');assert.match(engine.progress.error,/4 remote notes.*limit \(3\).*0 \(unlimited\)/);
  assert.equal(local.list().length,4);
  const saved=structuredClone(engine.state);const next={...config,remoteDeletionLimit:0};
  assert.equal(targetKey(next),targetKey(config));
  const resumed=fixture(saved,next,remote,local);await success(resumed.engine);assert.equal(local.list().length,0);
});
test('the configured remote deletion limit allows exactly the specified count',async()=>{
  const config=settings();config.syncDeletions=true;config.remoteDeletionLimit=3;
  const {engine,remote,local}=fixture(undefined,config);
  for(let i=0;i<3;i++)remote.set(`note-${i}.md`,'note');await success(engine);
  for(let i=0;i<3;i++)remote.remove(`note-${i}.md`);await success(engine);assert.equal(local.list().length,0);
});
test('raising a remote deletion limit retries the retained deletion queue',async()=>{
  const config=settings();config.syncDeletions=true;config.remoteDeletionLimit=1;
  const {engine,remote,local}=fixture(undefined,config);
  remote.set('a.md','a');remote.set('b.md','b');await success(engine);
  remote.remove('a.md');remote.remove('b.md');await engine.sync();assert.equal(engine.progress.phase,'error');
  config.remoteDeletionLimit=2;await success(engine);assert.equal(local.list().length,0);
});
test('remote deletion limits do not block synchronization when deletion propagation is off',async()=>{
  const config=settings();config.remoteDeletionLimit=1;const {engine,remote,local}=fixture(undefined,config);
  for(let i=0;i<12;i++)remote.set(`note-${i}.md`,'note');await success(engine);
  for(let i=0;i<12;i++)remote.remove(`note-${i}.md`);
  local.set('new.txt','upload');engine.mark('new.txt');await success(engine);
  assert.equal(local.list().length,13);assert.ok(remote.files.has('new.txt'));
});
test('settings from an older version without a deletion limit remain unlimited',async()=>{
  const config=settings();config.syncDeletions=true;delete (config as Partial<Settings>).remoteDeletionLimit;
  const {engine,remote,local}=fixture(undefined,config);
  for(let i=0;i<12;i++)remote.set(`note-${i}.md`,'note');await success(engine);
  for(let i=0;i<12;i++)remote.remove(`note-${i}.md`);await success(engine);assert.equal(local.list().length,0);
});
test('permission errors leave local notes and the previous tree intact',async()=>{
  const {engine,local,remote}=fixture();remote.set('a/note.md','a');await success(engine);const cache=JSON.stringify(engine.state.directories);
  remote.set('a/note.md','changed');remote.failPath='a';await engine.sync();assert.equal(engine.progress.phase,'error');assert.equal(local.text('a/note.md'),'a');assert.equal(JSON.stringify(engine.state.directories),cache);
  remote.failPath=null;await success(engine);assert.equal(local.text('a/note.md'),'changed');
});
test('malformed XML never implies remote deletion',async()=>{
  const config=settings();config.syncDeletions=true;const {engine,local,remote}=fixture(undefined,config);remote.set('a.md','a');await success(engine);remote.malformed=true;await engine.sync();
  assert.equal(engine.progress.phase,'error');assert.equal(local.text('a.md'),'a');
});
test('servers without enforced PUT preconditions are refused',async()=>{
  const {engine,remote}=fixture();remote.ignorePutCondition=true;await engine.sync();assert.equal(engine.progress.phase,'error');assert.match(engine.progress.error,/conditional updates/);
});
test('servers without Overwrite:F are refused',async()=>{
  const {engine,remote}=fixture();remote.ignoreMoveCondition=true;await engine.sync();assert.equal(engine.progress.phase,'error');assert.match(engine.progress.error,/safe file creation/);
});
test('atomic create cannot overwrite another device new file',async()=>{
  const remote=new MemoryDav();const client=new DavClient(settings(),'fake',remote.transport);await client.ensureRoot();remote.set('a.md','other device');
  await assert.rejects(client.upload('a.md',encode('my version')),error=>error instanceof DavError&&error.status===412);
  assert.equal(new TextDecoder().decode(remote.files.get('a.md')),'other device');
});
test('conditional update cannot overwrite a newer remote version',async()=>{
  const remote=new MemoryDav();const client=new DavClient(settings(),'fake',remote.transport);remote.set('a.md','initial');const etag=remote.tags.get('a.md')!;remote.set('a.md','remote update');
  await assert.rejects(client.upload('a.md',encode('mine'),etag),error=>error instanceof DavError&&error.status===412);
});
test('explicitly excluded directory is never traversed',async()=>{
  const config=settings();config.rules.unshift({name:'Skip media tree',kind:'regex',pattern:'^Photos/',mode:'ignore'});
  const {engine,remote,local}=fixture(undefined,config);remote.set('Photos/deep/note.md','skip');remote.set('Notes/a.md','read');await success(engine);
  assert.equal(local.files.has('Photos/deep/note.md'),false);assert.equal(remote.calls.some(c=>c.method==='PROPFIND'&&c.path.startsWith('Photos/')),false);
});
test('changing destination never reuses the previous synchronization baseline',()=>{
  const first=fixture();first.engine.state.baselines['a.md']={hash:'fake',etag:'"fake"',mtime:1,size:1};const config=settings();config.remotePath='/Other';
  const second=fixture(first.engine.state,config);assert.deepEqual(second.engine.state.baselines,{});
});
test('a failed remote edit download resumes after a full process restart',async()=>{
  const first=fixture();first.remote.set('a.md','first');await success(first.engine);first.remote.set('a.md','updated');first.remote.failPath='a.md';
  await first.engine.sync();assert.equal(first.engine.progress.phase,'error');assert.equal(first.local.text('a.md'),'first');
  first.remote.failPath=null;
  const second=fixture(structuredClone(first.engine.state),settings(),first.remote,first.local);await success(second.engine);assert.equal(first.local.text('a.md'),'updated');
});
test('a failed local trash operation resumes after restart',async()=>{
  const config=settings();config.syncDeletions=true;const first=fixture(undefined,config);first.remote.set('a.md','first');await success(first.engine);
  const original=first.local.trash.bind(first.local);first.local.trash=async()=>{throw new Error('Trash unavailable');};first.remote.remove('a.md');await first.engine.sync();assert.equal(first.engine.progress.phase,'error');
  first.local.trash=original;const second=fixture(structuredClone(first.engine.state),config,first.remote,first.local);await success(second.engine);assert.equal(first.local.files.has('a.md'),false);
});
test('custom configuration directories are excluded from rules and traversal',()=>{
  const rules=new Rules(settings().rules,['Settings']);assert.equal(rules.mode('Settings/plugin/readme.md'),'ignore');assert.equal(rules.skipDirectory('Settings'),true);assert.equal(rules.mode('notes/Settings.md'),'both');
});
test('an edit emitted before the local write promise resolves stays queued',async()=>{
  const {engine,local,remote}=fixture();remote.set('note.md','first');await success(engine);
  const original=local.write.bind(local);let edit=true;
  local.write=async(path,bytes,expected)=>{await original(path,bytes,expected);if(path==='note.md'&&edit){edit=false;local.set(path,'typed just after download');}};
  remote.set('note.md','remote update');await success(engine);
  assert.equal(local.text('note.md'),'typed just after download');assert.ok(engine.pending>0);
  await success(engine);assert.equal(new TextDecoder().decode(remote.files.get('note.md')),'typed just after download');
});

test('DELETE verifies the current remote ETag before deleting a note',async()=>{
  const remote=new MemoryDav();const client=new DavClient(settings(),'fake',remote.transport);
  remote.set('a.md','previous');const old=remote.tags.get('a.md')!;remote.set('a.md','new remote edit');remote.reset();
  await assert.rejects(client.remove('a.md',old),error=>error instanceof DavError&&error.status===412);
  assert.equal(remote.calls.some(c=>c.method==='DELETE'),false);
  assert.equal(new TextDecoder().decode(remote.files.get('a.md')),'new remote edit');
});
test('DELETE refuses folders and the configured root',async()=>{
  const remote=new MemoryDav();const client=new DavClient(settings(),'fake',remote.transport);remote.mkdir('folder.md');remote.reset();
  await assert.rejects(client.remove('folder.md',remote.tags.get('folder.md')!),/folder/);
  await assert.rejects(client.remove('','"root"'),/Invalid/);
  assert.equal(remote.calls.some(c=>c.method==='DELETE'),false);
});
test('a failed DELETE is not blindly retried against a path another device recreated',async()=>{
  const config=settings();config.syncDeletions=true;const remote=new MemoryDav();const local=new MemoryVault();remote.set('a.md','previous');
  const initial=fixture(undefined,config,remote,local);await success(initial.engine);local.files.delete('a.md');
  let snapshot:State|undefined;let deleted=0;
  const first=new SyncEngine(config,'fake',local,async request=>{
    if(request.method==='DELETE'&&request.url.endsWith('/a.md')) {
      deleted++;await remote.transport(request);remote.set('a.md','new note from another device');
      return {status:500,headers:{},data:new ArrayBuffer(0)};
    }
    return remote.transport(request);
  },structuredClone(initial.engine.state),async state=>{snapshot=structuredClone(state);});
  await first.sync();assert.equal(first.progress.phase,'retrying');assert.equal(first.progress.failed,1);assert.equal(deleted,1);assert.ok(snapshot?.baselines['a.md']);
  const second=fixture(snapshot,config,remote,local);await success(second.engine);
  assert.equal(new TextDecoder().decode(remote.files.get('a.md')),'new note from another device');
  assert.ok(second.engine.state.conflicts['a.md']);
});

test('a note deleted remotely immediately after its first upload is detected',async()=>{
  const config=settings();config.syncDeletions=true;const {engine,remote,local}=fixture(undefined,config);
  local.set('new.md','uploaded');await success(engine);remote.remove('new.md');await success(engine);
  assert.equal(local.files.has('new.md'),false);
});
test('resolving one conflict cleans its copy and retains other unresolved copies',async()=>{
  const {engine,remote,local}=fixture();
  for(const path of ['a.md','b.md']){remote.set(path,'remote');local.set(path,'local');}
  await success(engine);const a=engine.state.conflicts['a.md']!.copyPath;const b=engine.state.conflicts['b.md']!.copyPath;
  await engine.resolve('a.md','local');assert.equal(local.files.has(a),false);assert.equal(local.text(b),'remote');assert.ok(engine.state.conflicts['b.md']);
  await engine.resolve('b.md','remote');assert.equal(local.files.has(b),false);assert.deepEqual(engine.state.conflicts,{});
});
test('a refused resolution retains its auxiliary copy',async()=>{
  const {engine,remote,local}=fixture();remote.set('a.md','remote');local.set('a.md','local');await success(engine);
  const copy=engine.state.conflicts['a.md']!.copyPath;local.set('a.md','new local edit');
  await assert.rejects(engine.resolve('a.md','local'),/updated to the latest/);assert.equal(local.text(copy),'remote');
});
test('startup cleans old resolved copies while preserving manual files and binary backups',async()=>{
  const legacy=emptyState(targetKey(settings()));delete legacy.conflictCleanupVersion;
  const {engine,local}=fixture(legacy);
  const stale=CONFLICT_DIR+'/1796754852220-0123abcd/old.md';local.set(stale,'old resolved copy');
  const manual=CONFLICT_DIR+'/manual.md';local.set(manual,'user file');
  const backup=CONFLICT_DIR+'/binary-backups/backup.bin';local.set(backup,'backup');
  const extra=CONFLICT_DIR+'/1796754852221-0123abcd/';local.set(extra+'copy.md','copy');local.set(extra+'user.md','user file');
  await success(engine);assert.equal(local.files.has(stale),false);assert.equal(local.text(manual),'user file');assert.equal(local.text(backup),'backup');assert.equal(local.text(extra+'copy.md'),'copy');assert.equal(local.text(extra+'user.md'),'user file');
});
test('a failed conflict refresh retains the previous conflict and copy',async()=>{
  const {engine,remote,local}=fixture();remote.set('a.md','remote');local.set('a.md','local');await success(engine);
  const previous=structuredClone(engine.state.conflicts['a.md']!);remote.failPath='a.md';await assert.rejects(engine.refreshConflict('a.md'),/403/);
  assert.equal(engine.progress.phase,'error');assert.deepEqual(engine.state.conflicts['a.md'],previous);assert.equal(local.text(previous.copyPath),'remote');
});

test('a fresh cache preserves old conflict copies whose resolution is unknown',async()=>{
  const {engine,local}=fixture();const copy=CONFLICT_DIR+'/1796754852220-0123abcd/old.md';local.set(copy,'unknown previous conflict');
  await success(engine);assert.equal(local.text(copy),'unknown previous conflict');
});
test('a failed cleanup resumes after restart without reopening a resolved conflict',async()=>{
  const {engine,remote,local}=fixture();remote.set('a.md','remote');local.set('a.md','local');await success(engine);
  const copy=engine.state.conflicts['a.md']!.copyPath;const original=local.cleanupConflicts.bind(local);
  local.cleanupConflicts=async()=>{throw new Error('Copy cleanup unavailable');};
  await assert.rejects(engine.resolve('a.md','local'),/cleanup/);assert.equal(local.text(copy),'remote');assert.equal(engine.state.conflicts['a.md'],undefined);
  local.cleanupConflicts=original;const next=fixture(structuredClone(engine.state),settings(),remote,local);await success(next.engine);
  assert.equal(local.files.has(copy),false);assert.equal(next.engine.state.conflicts['a.md'],undefined);
});
