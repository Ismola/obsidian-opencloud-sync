import { DEFAULTS } from './types';
import type { Rule,Settings } from './types';
import { detectionSettings } from './sync/config';
const legacy:Rule[]=[
  {name:'Notes',kind:'extensions',pattern:'md,txt',mode:'both'},
  {name:'Embedded images',kind:'extensions',pattern:'png,jpg,jpeg,gif,webp,avif,svg,bmp,heic,heif',mode:'upload',embeddedOnly:true}
];
const previous:Rule[]=[
  {name:'Obsidian files',kind:'extensions',pattern:'md,txt,canvas,base',mode:'both'},
  {name:'Referenced attachments',kind:'extensions',pattern:'png,jpg,jpeg,gif,webp,avif,svg,bmp,heic,heif,pdf,flac,m4a,mp3,ogg,wav,webm,3gp,mkv,mov,mp4,ogv',mode:'both',referencedOnly:true,maxDownloadMB:10}
];
export function upgradedRules(rules:Rule[]):Rule[] {
  const policy=(rule:Rule)=>JSON.stringify({kind:rule.kind,pattern:rule.pattern.toLowerCase().split(/[\s,;]+/).filter(Boolean).sort(),mode:rule.mode,embeddedOnly:!!rule.embeddedOnly,referencedOnly:!!rule.referencedOnly,maxDownloadMB:rule.maxDownloadMB??0});
  if([legacy,previous].some(defaults=>rules.length===defaults.length&&rules.every((rule,i)=>policy(rule)===policy(defaults[i]!))))return structuredClone(DEFAULTS.rules);
  const next=structuredClone(rules);
  const extensions=new Set(next.filter(rule=>rule.kind==='extensions').flatMap(rule=>rule.pattern.toLowerCase().split(/[\s,;]+/).map(s=>s.replace(/^\./,''))));
  if(next.length<64&&(!extensions.has('canvas')||!extensions.has('base')))next.push({name:'Core Obsidian files',kind:'extensions',pattern:'canvas,base',mode:'both'});
  return next;
}
export function upgradedSettings(saved:Partial<Settings>|null):Settings {
  return {...structuredClone(DEFAULTS),...saved,rules:upgradedRules(saved?.rules??DEFAULTS.rules),remoteDetection:detectionSettings(saved?.remoteDetection,!!saved,saved?.pollSeconds??DEFAULTS.pollSeconds)};
}
export function targetRules(rules:Rule[]):Omit<Rule,'maxDownloadMB'>[]{return rules.map(({maxDownloadMB:_limit,...rule})=>rule);}
export function sameRemoteTarget(oldTarget:string,newTarget:string):boolean {
  try {const old=JSON.parse(oldTarget) as unknown[],next=JSON.parse(newTarget) as unknown[];return Array.isArray(old)&&Array.isArray(next)&&old.length===5&&next.length===5&&JSON.stringify(old.slice(0,4))===JSON.stringify(next.slice(0,4));}catch{return false;}
}
