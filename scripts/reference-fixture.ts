/** Models Obsidian's cached metadata; syntax parsing is checked in native Obsidian. */
import type { FileReference } from '../src/types';
import { IndexedMemoryVault } from './indexed-dav';
export class ReferenceVault extends IndexedMemoryVault {
  referenceVersion=0;referenceReads=0;
  private declarations=new Map<string,(string|{link:string;resolved?:string})[]>();
  private records=new Map<string,FileReference[]>();private flat:FileReference[]|undefined;
  private resolved=new Map<string,number>();
  declare(source:string,links:(string|{link:string;resolved?:string})[]):void {this.declarations.set(source,links);if(this.files.has(source))this.refresh(source);}
  private refresh(source:string):void {
    const next=(this.declarations.get(source)??[]).map(link=>typeof link==='string'?{source,link}:{source,...link});
    const previous=this.records.get(source)??[];if(JSON.stringify(previous)===JSON.stringify(next))return;
    for(const p of new Set(previous.map(r=>r.resolved).filter((p):p is string=>!!p))){const n=(this.resolved.get(p)??1)-1;if(n)this.resolved.set(p,n);else this.resolved.delete(p);}
    for(const p of new Set(next.map(r=>r.resolved).filter((p):p is string=>!!p)))this.resolved.set(p,(this.resolved.get(p)??0)+1);
    this.records.set(source,next);this.flat=undefined;this.referenceVersion++;
  }
  override set(path:string,body:string|Uint8Array,embedded=false):void {super.set(path,body,embedded);if(this.declarations.has(path))this.refresh(path);}
  override async resetContent(stopped:()=>boolean,progress:(path:string)=>void,keep?:ReadonlySet<string>):Promise<void>{
    await super.resetContent(stopped,progress,keep);
    if(!keep){this.records.clear();this.resolved.clear();this.flat=undefined;this.referenceVersion++;}
  }
  referenceLinks():readonly FileReference[]{this.referenceReads++;return this.flat??=[...this.records.values()].flat();}
  referenced(path:string):boolean{return (this.resolved.get(path)??0)>0||this.embedded(path);}
  override async trash(path:string):Promise<void>{await super.trash(path);this.declare(path,[]);this.refresh(path);}
  override async remove(path:string,expected:Uint8Array):Promise<void>{await super.remove(path,expected);this.declare(path,[]);this.refresh(path);}
  override async move(from:string,to:string,expected:Uint8Array):Promise<void>{
    await super.move(from,to,expected);const declaration=this.declarations.get(from);if(declaration){this.declare(from,[]);this.refresh(from);this.declare(to,declaration);}
  }
}
