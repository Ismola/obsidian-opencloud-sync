import {spawnSync} from 'node:child_process';
import {readFile,mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import assert from 'node:assert/strict';
process.loadEnvFile('.env');const env=process.env;
const fixture=JSON.parse(await readFile('.private/live-stress-fixture.json','utf8'));
assert.ok(fixture.path.startsWith(env.OPENCLOUD_TEST_PATH+'/.stress-'));
const root=env.OPENCLOUD_URL.replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(env.OPENCLOUD_SPACE_ID)+fixture.path;
const collection='postman/collections/opencloud-load';
const lint=spawnSync('postman',['collection','lint',collection,'--fail-severity','warning'],{encoding:'utf8'});process.stdout.write(lint.stdout);assert.equal(lint.status,0);
const temp=await mkdtemp('.private/performance-');
try{
  const rows=temp+'/rows.json';await writeFile(rows,JSON.stringify([{test_url:root,auth_user:env.OPENCLOUD_USERNAME,auth_password:env.OPENCLOUD_PASSWORD}]),{mode:0o600});
  const run=spawnSync('postman',['performance','run',collection,'--runner','local','--load-profile','fixed','--peak-vu','3','--duration','1','--data-file',rows,'--output','ndjson','--pass-if','less_than(p95, 5000)','--pass-if','less_than(error_rate, 1)'],{encoding:'utf8',timeout:100000,maxBuffer:8*1024*1024});
  let output=(run.stdout??'')+(run.stderr??'');
  for(const value of [root,env.OPENCLOUD_URL,env.OPENCLOUD_SPACE_ID,env.OPENCLOUD_PASSWORD])if(value)output=output.replaceAll(value,'[REDACTED]');
  await mkdir('artifacts',{recursive:true});await writeFile('artifacts/postman-performance.ndjson',output);
  console.log(output.slice(-12000));console.log(JSON.stringify({exitCode:run.status,scope:'3 read-only VUs, fixed 1 minute, shared isolated fixture'}));
  process.exitCode=run.status??1;
}finally{await rm(temp,{recursive:true,force:true});}
