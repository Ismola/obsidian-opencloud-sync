/** Real Cloudflare path despite split DNS. Mutates only a unique test fixture. */
import assert from 'node:assert/strict';
import https from 'node:https';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { gunzipSync,brotliDecompressSync,inflateSync } from 'node:zlib';
import { mkdir,mkdtemp,writeFile,rm } from 'node:fs/promises';
import { DavClient } from '../src/dav';
import { SyncEngine } from '../src/engine';
import { DEFAULTS } from '../src/types';
import type { Settings,State,TransferResponse,Transport } from '../src/types';
import { MemoryVault } from '../tests/helpers';
import { parallel } from '../src/util';
process.loadEnvFile('.env');
const required=(key:string)=>{const value=process.env[key];assert.ok(value,`Missing ${key}`);return value;};
const prefix=required('OPENCLOUD_TEST_PATH');assert.ok(prefix.startsWith('/OpenCloud-Sync-Development-Test'));
const publicOrigin=new URL(required('OPENCLOUD_TUNNEL_URL'));assert.equal(publicOrigin.protocol,'https:');assert.ok(!publicOrigin.username&&!publicOrigin.password&&!publicOrigin.search&&!publicOrigin.hash);
const dns=await fetch('https://dns.google/resolve?name='+encodeURIComponent(publicOrigin.hostname)+'&type=A',{signal:AbortSignal.timeout(10000)}).then(r=>r.json()) as {Answer?:{type:number;data:string}[]};
const address=dns.Answer?.find(record=>record.type===1)?.data;assert.ok(address,'Public DNS did not return an IPv4 address');
const path=prefix+'/.downloads-'+Date.now(),password=required('OPENCLOUD_PASSWORD');
const config:Settings={...structuredClone(DEFAULTS),enabled:true,url:publicOrigin.toString().replace(/\/+$/,''),spaceId:required('OPENCLOUD_SPACE_ID'),username:required('OPENCLOUD_USERNAME'),remotePath:path};
const setup={...config,url:required('OPENCLOUD_URL')};
const auth='Basic '+Buffer.from(config.username+':'+password).toString('base64');
const space=setup.url.replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(config.spaceId);
const started=performance.now();let cloudflareResponses=0,weakResponses=0,identityGets=0;
const direct:Transport=async request=>{
  const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:'error',signal:AbortSignal.timeout(30000)});
  return {status:response.status,headers:Object.fromEntries(response.headers.entries()),data:await response.arrayBuffer()};
};
const admin=new DavClient(setup,password,direct);
const publicTransport:Transport=async request=>{
  assert.equal(new URL(request.url).origin,publicOrigin.origin);
  return new Promise<TransferResponse>((resolve,reject)=>{
    const req=https.request(request.url,{method:request.method,headers:{'Accept-Encoding':'gzip, deflate, br',...request.headers},
      lookup:(_hostname,options,callback)=>callback(null,options.all?[{address:address!,family:4}]:address!,4)},response=>{
      const chunks:Buffer[]=[];response.on('data',(chunk:Buffer)=>chunks.push(chunk));response.on('error',()=>reject(Error('Public tunnel response interrupted')));
      response.on('end',()=>{try{
        const headers=Object.fromEntries(Object.entries(response.headers).filter((entry):entry is [string,string]=>typeof entry[1]==='string'));
        if(headers['cf-ray'])cloudflareResponses++;if(headers.etag?.startsWith('W/'))weakResponses++;
        if(request.method==='GET'&&request.headers['Accept-Encoding']==='identity')identityGets++;
        let data:Uint8Array=Buffer.concat(chunks);
        if(headers['content-encoding']==='br')data=brotliDecompressSync(data);
        else if(headers['content-encoding']==='gzip')data=gunzipSync(data);
        else if(headers['content-encoding']==='deflate')data=inflateSync(data);
        resolve({status:response.statusCode!,headers,data:data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength) as ArrayBuffer});
      }catch{reject(Error('Public tunnel body decoding failed'));}});
    });
    req.setTimeout(30000,()=>req.destroy());req.on('error',()=>reject(Error('Public tunnel connection failed')));
    req.end(typeof request.body==='string'?request.body:request.body?Buffer.from(request.body):undefined);
  });
};
const cli=async(args:string[])=>{
  const child=spawn('postman',args);let text='';for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{text+=chunk;});
  const code=await new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
  for(const value of [password,auth,config.username,config.spaceId,config.url,setup.url])text=text.split(value).join('[REDACTED]');
  text=text.replace(/[ \t]+$/gm,'');
  return {code,text};
};
const count=96,paths=Array.from({length:count},(_,i)=>i?`Área ${i%4}/Proyecto ${i%8}/2026/Nivel 1/Nota ${i}.${i%2?'md':'txt'}`:'proxy-check.md');
const bodies=paths.map((_,i)=>'# Synthetic proxy fixture '+i+'\n'+'Unicode áéíóú; conditional download. '.repeat(150));
const clients:{local:MemoryVault;engine:SyncEngine;saved?:State}[]=[];
let forward:ReturnType<typeof createServer>|undefined,temp:string|undefined,cleanup=false;
try {
  for(const folder of [prefix,path]){const r=await fetch(space+folder,{method:'MKCOL',headers:{Authorization:auth},redirect:'error',signal:AbortSignal.timeout(30000)});await r.arrayBuffer();assert.ok([201,405].includes(r.status));}
  await parallel(paths,4,async file=>{await admin.ensureDirectory(file.includes('/')?file.slice(0,file.lastIndexOf('/')):'');const r=await admin.request('PUT',file,{'Content-Type':'text/markdown'},bodies[paths.indexOf(file)]!);assert.ok([201,204].includes(r.status));});
  await admin.ensureDirectory('Imágenes');await admin.request('PUT','Imágenes/ignored.png',{},'remote image');
  const directStale=await admin.request('GET','proxy-check.md',{'If-Match':'"opencloud-sync-invalid-etag"','Accept-Encoding':'identity','Cache-Control':'no-cache, no-transform'});
  assert.ok([200,412].includes(directStale.status));
  const probe=new DavClient(config,password,publicTransport);const stat=await probe.stat('proxy-check.md');assert.ok(stat&&!stat.directory);
  const legacy=await probe.request('GET','proxy-check.md',{'If-Match':stat.etag,'Accept-Encoding':'gzip, deflate, br'});
  assert.equal(legacy.status,200);assert.ok(cloudflareResponses>0,'The test did not traverse Cloudflare');assert.equal(new TextDecoder().decode(legacy.data),bodies[0]);
  const oldClientWouldReject=legacy.headers.etag!==stat.etag;
  console.log(JSON.stringify({stage:'real_tunnel_probe',cloudflare:true,status:legacy.status,weakEtag:legacy.headers.etag?.startsWith('W/'),oldClientWouldReject,cache:legacy.headers['cf-cache-status']}));
  // Postman uses a local forwarding endpoint solely to force public DNS. The
  // forwarded response keeps the real upstream ETag and already decoded body.
  forward=createServer((request,response)=>{void(async()=>{
    assert.equal(request.url,'/proxy-check.md');assert.ok(['GET','PROPFIND'].includes(request.method!));
    const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));
    const headers:Record<string,string>={};for(const name of ['If-Match','Accept-Encoding','Cache-Control','Depth','Content-Type']){const value=request.headers[name.toLowerCase()];if(typeof value==='string')headers[name]=value;}
    const r=await probe.request(request.method!,'proxy-check.md',headers,Buffer.concat(chunks).toString()||undefined);
    const clean={...r.headers};delete clean['content-encoding'];delete clean['content-length'];delete clean['transfer-encoding'];
    response.writeHead(r.status,clean);response.end(Buffer.from(r.data));
  })().catch(()=>{response.writeHead(502).end();});});
  await new Promise<void>(resolve=>forward!.listen(0,'127.0.0.1',resolve));const port=forward.address();assert.ok(port&&typeof port!=='string');
  await mkdir('.private',{recursive:true,mode:0o700});temp=await mkdtemp('.private/proxy-check-');
  await writeFile(temp+'/rows.json',JSON.stringify([{test_url:`http://127.0.0.1:${port.port}/proxy-check.md`,auth_user:config.username,auth_password:password,expected_body:bodies[0]}]),{mode:0o600});
  const collection='postman/collections/opencloud-download-validators';const lint=await cli(['collection','lint',collection,'--fail-severity','warning']);assert.equal(lint.code,0,lint.text);
  const saved=await cli(['collection','run',collection,'-d',temp+'/rows.json','--no-report-events']);await mkdir('artifacts',{recursive:true});await writeFile('artifacts/postman-downloads.txt',saved.text);assert.equal(saved.code,0,saved.text);
  const strict=await cli(['collection','run','postman/collections/opencloud-get-preconditions','-d',temp+'/rows.json','--no-report-events']);
  await writeFile('artifacts/postman-get-preconditions.txt',strict.text);
  const make=(c:typeof clients[number])=>new SyncEngine(config,password,c.local,publicTransport,c.saved,async state=>{c.saved=structuredClone(state);});
  for(let i=0;i<3;i++){const c={local:new MemoryVault(),engine:null! as SyncEngine,saved:undefined as State|undefined};clients.push(c);c.engine=make(c);}
  const interrupted=clients[2]!,write=interrupted.local.write.bind(interrupted.local);let pause=true;
  interrupted.local.write=async(...args)=>{await write(...args);if(pause&&interrupted.local.files.size>=24){pause=false;interrupted.engine.stop();}};
  await Promise.all(clients.map(c=>c.engine.sync()));assert.equal(interrupted.engine.progress.phase,'paused');interrupted.engine=make(interrupted);await interrupted.engine.sync();
  for(const c of clients){assert.equal(c.engine.progress.phase,'idle',c.engine.progress.error);assert.equal(c.engine.pending,0);assert.equal(c.local.files.size,count);assert.deepEqual(c.engine.state.conflicts,{});for(let i=0;i<count;i++)assert.equal(c.local.text(paths[i]!),bodies[i]);}
  // A local edit still uses the strong origin validator when updating through
  // Cloudflare, and all other clients observe the new bytes.
  clients[0]!.local.set(paths[1]!,'Local edit through tunnel');clients[0]!.engine.mark(paths[1]!);await clients[0]!.engine.sync();
  await Promise.all(clients.map(c=>c.engine.sync()));for(const c of clients){assert.equal(c.engine.progress.phase,'idle',c.engine.progress.error);assert.equal(c.local.text(paths[1]!),'Local edit through tunnel');}
  for(const c of clients){c.local.reads=0;await c.engine.sync();assert.equal(c.engine.progress.requests,1);assert.equal(c.local.reads,0);}
  const report={date:new Date().toISOString(),platform:'Node 24, real OpenCloud NAS through public Cloudflare IP with TLS hostname validation; three in-memory client vaults',notes:count,clients:3,elapsedMs:Math.round(performance.now()-started),oldClientWouldReject,legacyGetStatus:legacy.status,legacyWeakEtag:legacy.headers.etag?.startsWith('W/'),cacheStatus:legacy.headers['cf-cache-status'],cloudflareResponses,weakResponses,identityGets,postmanExitCode:saved.code,strictGetPreconditionDiagnosticExitCode:strict.code,directStaleGetStatus:directStale.status,interruptedImportResumed:true,conditionalUploadVerified:true,unchangedRequestsPerClient:1,limitations:['iPad/iOS hardware and native mobile requestUrl were not exercised.','Public DNS is resolved explicitly to avoid this workstation split DNS.','The strict GET diagnostic is reported separately; a server ignoring If-Match still requires exact response ETag validation in the client.'],passed:true};
  await mkdir('artifacts',{recursive:true});await writeFile('artifacts/live-downloads-0.1.15.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
} finally {
  for(const c of clients)c.engine.stop();admin.stop();if(forward){forward.closeAllConnections();await new Promise<void>(resolve=>forward!.close(()=>resolve()));}if(temp)await rm(temp,{recursive:true,force:true});
  const r=await fetch(space+path+'/',{method:'DELETE',headers:{Authorization:auth},redirect:'error',signal:AbortSignal.timeout(30000)});await r.arrayBuffer();cleanup=[204,404].includes(r.status);assert.ok(cleanup,'Isolated fixture cleanup failed');console.log(JSON.stringify({isolatedFixtureCleaned:cleanup}));
}
