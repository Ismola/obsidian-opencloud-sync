import type { FileReference } from './types';
import { safePath } from './rules';

function pathParts(path:string,base:string[]):string|undefined {
  const parts=base.slice();for(const part of path.split('/')){
    if(!part||part==='.')continue;if(part==='..'){if(!parts.length)return;parts.pop();}else parts.push(part);
  }
  const result=parts.join('/');try{return safePath(result);}catch{return;}
}
export function referencePath(link:string):string|undefined {
  let value=link.split('#')[0]!.split('|')[0]!.trim();
  if(!value||value.startsWith('//')||/^[a-z][a-z0-9+.-]*:/i.test(value)||/[\\\x00-\x1f\x7f]/.test(value))return;
  try{value=decodeURIComponent(value);}catch{/* A literal percent sign is a valid vault filename. */}
  if(value.startsWith('//')||/[\\\x00-\x1f\x7f]/.test(value)||/^[a-z][a-z0-9+.-]*:/i.test(value))return;
  return value;
}

export function canvasLinks(text:string):string[] {
  const document=JSON.parse(text) as {nodes?:unknown};if(!Array.isArray(document.nodes))return [];
  const links=new Set<string>();
  const fileLink=(path:string)=>{
    if(!path||path.startsWith('//')||/^[a-z][a-z0-9+.-]*:/i.test(path)||/[\\\x00-\x1f\x7f]/.test(path))return;
    const rooted=path.startsWith('/')||path.startsWith('./')||path.startsWith('../')?path:'/'+path;
    // Canvas file fields contain literal vault paths, not Markdown URLs.
    links.add(rooted.split('/').map(encodeURIComponent).join('/'));
  };
  for(const raw of document.nodes){
    if(!raw||typeof raw!=='object')continue;
    const node=raw as {type?:string;file?:unknown;background?:unknown;text?:unknown};
    if(node.type==='file'&&typeof node.file==='string')fileLink(node.file);
    if(node.type==='group'&&typeof node.background==='string')fileLink(node.background);
    if(node.type==='text'&&typeof node.text==='string'){
      // Canvas text cards do not have Markdown metadata-cache entries.
      const content=node.text.replace(/```[^]*?```|~~~[^]*?~~~|`[^`\n]*`/g,'');
      for(const match of content.matchAll(/!?\[\[([^\]\n]+)\]\]|!?\[[^\]\n]*\]\(<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\)/g))links.add(match[1]??match[2]!);
    }
  }
  return [...links];
}
/** Resolve missing attachments against compact names, never by scanning bodies. */
export function referenceTargets(references:readonly FileReference[],paths:Iterable<string>):Set<string> {
  const known=new Set(paths),names=new Map<string,string[]>();
  for(const path of known){const name=path.slice(path.lastIndexOf('/')+1);const matches=names.get(name)??[];matches.push(path);names.set(name,matches);}
  const targets=new Set<string>();
  for(const reference of references){
    if(reference.resolved&&known.has(reference.resolved)){targets.add(reference.resolved);continue;}
    const link=referencePath(reference.link);if(!link)continue;
    const parent=reference.source.split('/').slice(0,-1);
    const relative=pathParts(link,link.startsWith('/')?[]:parent);
    if(relative&&known.has(relative)){targets.add(relative);continue;}
    // Explicit relative links must never fall back to another remote folder.
    if(link.startsWith('/')||link.startsWith('./')||link.startsWith('../'))continue;
    const root=pathParts(link,[]);if(!root)continue;
    if(known.has(root)){targets.add(root);continue;}
    const candidates=(names.get(root.slice(root.lastIndexOf('/')+1))??[]).filter(path=>path===root||path.endsWith('/'+root));
    let best:string|undefined,distance=Infinity,ambiguous=false;
    for(const candidate of candidates){
      const folder=candidate.split('/').slice(0,-1);let common=0;while(common<parent.length&&common<folder.length&&parent[common]===folder[common])common++;
      const score=parent.length+folder.length-2*common;
      if(score<distance){best=candidate;distance=score;ambiguous=false;}else if(score===distance)ambiguous=true;
    }
    if(best&&!ambiguous)targets.add(best);
  }
  return targets;
}
