import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
if(existsSync('.env'))process.loadEnvFile('.env');
const tracked=execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean);
const privateFiles=tracked.filter(path=>/^\.env($|\.(?!example$))|^\.private\/|^test-vault\/|^test-profile\//.test(path));
assert.equal(privateFiles.length,0,'Private runtime files must not be tracked.');
const leaks=[];
for(const path of [...tracked,'main.js']){
  if(!existsSync(path))continue;
  const data=readFileSync(path);
  for(const key of ['OPENCLOUD_PASSWORD','OPENCLOUD_SPACE_ID','OPENCLOUD_URL','OPENCLOUD_TUNNEL_URL']){
    const value=process.env[key];
    if(value&&[value,encodeURIComponent(value),encodeURI(value)].some(candidate=>data.includes(Buffer.from(candidate))))leaks.push({path,field:key});
  }
  if(process.env.OPENCLOUD_USERNAME&&process.env.OPENCLOUD_PASSWORD){
    const basic=Buffer.from(process.env.OPENCLOUD_USERNAME+':'+process.env.OPENCLOUD_PASSWORD).toString('base64');
    if(data.includes(Buffer.from(basic)))leaks.push({path,field:'Basic authorization'});
  }
}
assert.equal(leaks.length,0,'Local OpenCloud credentials or server identifiers found in public files: '+JSON.stringify(leaks));
console.log('PASS: private files are ignored; tracked files and release bundle contain no local OpenCloud credentials.');
