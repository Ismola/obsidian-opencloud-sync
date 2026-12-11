import type { State } from '../types';
import type { SseMessage } from './sse';

const content=new Set(['postprocessing-finished','file-touched','item-metadata-changed']);
const irrelevant=new Set(['item-favorite-added','item-favorite-removed','link-created','link-updated','link-removed','backchannel-logout']);
export type EventDecision='reconcile'|'ignore'|'duplicate'|'invalid';
interface FileHint {spaceid?:string;itemid?:string;parentitemid?:string;etag?:string;initiatorid?:string}
/** Only proven irrelevance is filtered. Unknown scope always checks root ETags. */
export class RemoteEventFilter {
  private paths=new Map<string,string>();private rootEtag:string|undefined;private indexed=false;
  private recent=new Map<string,number>();
  constructor(private spaceId:string,private state:State,private ignoredPath:(path:string)=>boolean,private pending:()=>boolean,private now:()=>number=()=>Date.now()){}
  refresh():void {
    const etag=this.state.directories['']?.etag;
    if(this.indexed&&etag===this.rootEtag)return;
    this.indexed=true;this.rootEtag=etag;this.paths.clear();
    for(const cache of Object.values(this.state.directories))for(const entry of cache.children)if(entry.id)this.paths.set(entry.id,entry.path);
    for(const [path,entry]of Object.entries(this.state.baselines))if(entry.id&&!this.paths.has(entry.id))this.paths.set(entry.id,path);
  }
  accept(message:SseMessage):EventDecision {
    if(message.data.length>65536||!message.data||!/^[-a-zA-Z0-9_]{1,64}$/.test(message.event))return 'invalid';
    let hint:FileHint;
    try{const value:unknown=JSON.parse(message.data);if(!value||typeof value!=='object'||Array.isArray(value))return 'invalid';hint=value as FileHint;}catch{return 'invalid';}
    for(const key of ['spaceid','itemid','parentitemid','etag','initiatorid'] as const)if(hint[key]!==undefined&&(typeof hint[key]!=='string'||hint[key]!.length>4096||/[\x00-\x1f\x7f]/.test(hint[key]!)))return 'invalid';
    // File events use storage$space; some space events carry only the opaque ID.
    const opaque=(id:string)=>id.slice(id.indexOf('$')+1);
    // A move names its destination space and omits the old parent. Even an
    // apparently foreign move may have removed a resource from our vault.
    if(hint.spaceid&&hint.spaceid!==this.spaceId&&opaque(hint.spaceid)!==opaque(this.spaceId)&&message.event!=='item-moved')return 'ignore';
    if(irrelevant.has(message.event))return 'ignore';
    if(['file-locked','file-unlocked'].includes(message.event)&&!this.pending())return 'ignore';
    const path=hint.itemid?this.paths.get(hint.itemid):undefined;
    // Moves/renames/trash can change membership without changing the file ETag.
    const parent=path?.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
    const sameParent=!!hint.parentitemid&&this.paths.get(hint.parentitemid)===parent;
    if(content.has(message.event)&&path!==undefined&&sameParent){
      if(this.ignoredPath(path))return 'ignore';
      const base=this.state.baselines[path];
      if(hint.etag&&base&&base.id===hint.itemid&&base.etag===hint.etag)return 'duplicate';
    }
    if(content.has(message.event)&&hint.itemid&&hint.etag){
      // OpenCloud disables replay and often sends an empty id. Never dedup by
      // SSE id alone, nor dedup moves with absent/unchanged ETags.
      const key=JSON.stringify([message.event,hint.spaceid,hint.itemid,hint.parentitemid,hint.etag]);const now=this.now();
      if(now-(this.recent.get(key)??-Infinity)<2000)return 'duplicate';
      this.recent.delete(key);this.recent.set(key,now);if(this.recent.size>512)this.recent.delete(this.recent.keys().next().value!);
    }
    return 'reconcile';
  }
}
