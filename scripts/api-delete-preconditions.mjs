import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import assert from 'node:assert/strict';
process.loadEnvFile('.env');
const env=process.env;
for(const key of ['OPENCLOUD_URL','OPENCLOUD_SPACE_ID','OPENCLOUD_USERNAME','OPENCLOUD_PASSWORD','OPENCLOUD_TEST_PATH'])assert.ok(env[key],`Missing ${key}`);
assert.ok(env.OPENCLOUD_TEST_PATH.startsWith('/OpenCloud-Sync-Development-Test'));
const space=env.OPENCLOUD_URL.replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(env.OPENCLOUD_SPACE_ID);
const path=env.OPENCLOUD_TEST_PATH+'/.api-'+Date.now();
const auth='Basic '+Buffer.from(env.OPENCLOUD_USERNAME+':'+env.OPENCLOUD_PASSWORD).toString('base64');
const collection='postman/collections/opencloud-delete-preconditions';
await mkdir('.private',{recursive:true,mode:0o700});await chmod('.private',0o700);
const temp=await mkdtemp('.private/postman-');const file=temp+'/rows.json';
try {
for(const folder of [env.OPENCLOUD_TEST_PATH,path,path+'/nested']){
  const r=await fetch(space+folder,{method:'MKCOL',headers:{Authorization:auth},redirect:'error',signal:AbortSignal.timeout(30000)});assert.ok([201,405].includes(r.status));await r.arrayBuffer();
}
for(const [file,body]of [['remote.txt','TXT fixture\n'],['stage.md','Staged fixture\n']]){
  const r=await fetch(space+path+'/'+file,{method:'PUT',headers:{Authorization:auth},body,redirect:'error',signal:AbortSignal.timeout(30000)});assert.ok([201,204].includes(r.status));await r.arrayBuffer();
}
const lint=spawnSync('postman',['collection','lint',collection,'--fail-severity','warning'],{encoding:'utf8'});process.stdout.write(lint.stdout);assert.equal(lint.status,0,'Saved contract lint failed');
  await writeFile(file,JSON.stringify([{test_url:space+path,auth_user:env.OPENCLOUD_USERNAME,auth_password:env.OPENCLOUD_PASSWORD,nonce:crypto.randomUUID()}]),{mode:0o600});
  const result=spawnSync('postman',['collection','run',collection,'-d',file,'--no-report-events'],{encoding:'utf8',timeout:120000});
  let output=(result.stdout??'')+(result.stderr??'');
  for(const [value,replacement]of [[space+path,'https://cloud.example.com/test'],[env.OPENCLOUD_PASSWORD,'[REDACTED]']])output=output.replaceAll(value,replacement);
  output=output.split(/\r?\n/).map(line=>line.trimEnd()).join('\n');
  await mkdir('artifacts',{recursive:true});await writeFile('artifacts/postman-delete-preconditions.txt',output);process.stdout.write(output);
  if(result.status!==0)process.exitCode=result.status??1;
} finally {await rm(temp,{recursive:true,force:true});const cleanup=await fetch(space+path+'/',{method:'DELETE',headers:{Authorization:auth},redirect:'error',signal:AbortSignal.timeout(30000)});assert.ok([204,404].includes(cleanup.status),'Isolated contract fixture cleanup failed');await cleanup.arrayBuffer();}
