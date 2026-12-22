import { App, TFile, TFolder, normalizePath } from 'obsidian';
import type { FileReference, LocalEntry, LocalVault } from './types';
import { CONFLICT_DIR, generatedConflictFolder, reserved, safePath } from './rules';
import { arrayBuffer, bytesEqual, SyncStoppedError } from './util';
import { canvasLinks,referencePath } from './references';

export class ObsidianVault implements LocalVault {
  readonly applying=new Set<string>();
  private noteImages=new Map<string,Set<string>>();private references=new Map<string,number>();
  private noteLinks=new Map<string,FileReference[]>();private linkedPaths=new Map<string,number>();
  private flatLinks:FileReference[]|undefined;referenceVersion=0;
  private canvasRevisions=new Map<string,number>();
  constructor(private app:App,private changed:(path:string)=>void) {}
  get excludedPrefixes():string[]{return [this.app.vault.configDir];}
  async initializeEmbeds():Promise<void> {
    for(const file of this.app.vault.getMarkdownFiles())this.refreshEmbeds(file);
    for(const file of this.app.vault.getFiles())if(file.extension==='canvas')await this.refreshCanvas(file);
  }
  referenceLinks():readonly FileReference[]{return this.flatLinks??=[...this.noteLinks.values()].flat();}
  referenced(path:string):boolean{return (this.linkedPaths.get(path)??0)>0;}
  private resolveLink(link:string,source:string):TFile|null {
    const path=referencePath(link);if(!path)return null;
    if(path.startsWith('/')){const file=this.app.vault.getAbstractFileByPath(path.slice(1));return file instanceof TFile?file:null;}
    return this.app.metadataCache.getFirstLinkpathDest(path,source);
  }
  private updateLinks(file:TFile,links:string[]):void {
    const next=links.filter(link=>!!referencePath(link)).map(link=>{const resolved=this.resolveLink(link,file.path)?.path;return {source:file.path,link,...(resolved?{resolved}:{})};});
    const previous=this.noteLinks.get(file.path)??[];if(JSON.stringify(previous)===JSON.stringify(next))return;
    for(const path of new Set(previous.map(ref=>ref.resolved).filter((p):p is string=>!!p))){const n=(this.linkedPaths.get(path)??1)-1;if(n)this.linkedPaths.set(path,n);else this.linkedPaths.delete(path);}
    for(const path of new Set(next.map(ref=>ref.resolved).filter((p):p is string=>!!p))){this.linkedPaths.set(path,(this.linkedPaths.get(path)??0)+1);this.changed(path);}
    this.noteLinks.set(file.path,next);this.flatLinks=undefined;this.referenceVersion++;this.changed(file.path);
  }
  async refreshCanvas(file:TFile):Promise<void> {
    if(!this.allowed(file.path))return;
    const path=file.path,revision=(this.canvasRevisions.get(path)??0)+1;this.canvasRevisions.set(path,revision);
    try {const links=canvasLinks(await this.app.vault.cachedRead(file));if(this.canvasRevisions.get(path)===revision&&this.app.vault.getAbstractFileByPath(path)===file)this.updateLinks(file,links);}catch{/* A partial editor write is retried on its next modify event. */}
  }
  refreshEmbeds(file:TFile):void {
    if(!this.allowed(file.path)||this.app.vault.getAbstractFileByPath(file.path)!==file)return;
    const previous=this.noteImages.get(file.path)??new Set<string>();
    const next=new Set<string>();
    for(const embed of this.app.metadataCache.getFileCache(file)?.embeds??[]) {
      const dest=this.resolveLink(embed.link,file.path);if(dest)next.add(dest.path);
    }
    for(const path of previous)if(!next.has(path)) {const count=(this.references.get(path)??1)-1;if(count)this.references.set(path,count);else this.references.delete(path);}
    for(const path of next)if(!previous.has(path)) {this.references.set(path,(this.references.get(path)??0)+1);this.changed(path);}
    this.noteImages.set(file.path,next);
    const cache=this.app.metadataCache.getFileCache(file);this.updateLinks(file,[...(cache?.embeds??[]),...(cache?.links??[]),...(cache?.frontmatterLinks??[]),...(cache?.referenceLinks??[])].map(link=>link.link));
  }
  forgetNote(path:string):void {
    for(const image of this.noteImages.get(path)??[]) {const count=(this.references.get(image)??1)-1;if(count)this.references.set(image,count);else this.references.delete(image);}
    this.noteImages.delete(path);
    const links=this.noteLinks.get(path);if(links){for(const target of new Set(links.map(ref=>ref.resolved).filter((p):p is string=>!!p))){const n=(this.linkedPaths.get(target)??1)-1;if(n)this.linkedPaths.set(target,n);else this.linkedPaths.delete(target);}this.noteLinks.delete(path);this.flatLinks=undefined;this.referenceVersion++;}
    this.canvasRevisions.set(path,(this.canvasRevisions.get(path)??0)+1);
  }
  embedded(path:string):boolean{return (this.references.get(path)??0)>0;}
  private allowed(path:string):boolean {return !reserved(path)&&path!==this.app.vault.configDir&&!path.startsWith(this.app.vault.configDir+'/');}
  list():LocalEntry[] {return this.app.vault.getFiles().filter(file=>this.allowed(file.path)).map(file=>({path:file.path,mtime:file.stat.mtime,size:file.stat.size,embedded:this.embedded(file.path)}));}
  async stat(path:string):Promise<LocalEntry|null> {
    safePath(path);const info=await this.app.vault.adapter.stat(path);
    return info?.type==='file'?{path,mtime:info.mtime,size:info.size,embedded:this.embedded(path)}:null;
  }
  async read(path:string):Promise<Uint8Array>{safePath(path);return new Uint8Array(await this.app.vault.adapter.readBinary(path));}
  private async directories(path:string):Promise<void> {
    const parts=path.split('/').slice(0,-1);let current='';
    for(const part of parts) {current=current?current+'/'+part:part;if(!await this.app.vault.adapter.exists(current)){try{await this.app.vault.createFolder(current);}catch(error){if(!await this.app.vault.adapter.exists(current))throw error;}}}
  }
  async write(path:string,data:Uint8Array,expected?:Uint8Array|null,preserveBinary=true):Promise<void> {
    safePath(path);await this.directories(path);this.applying.add(path);
    try {
      const existing=this.app.vault.getAbstractFileByPath(path);
      if(existing&&!(existing instanceof TFile))throw new Error('A folder occupies the note path.');
      if(expected===null&&existing)throw new Error('A local file appeared during download; retrying.');
      if(existing instanceof TFile) {
        if(/\.(md|txt|canvas|base)$/i.test(path)) {
          const text=new TextDecoder('utf-8',{fatal:true}).decode(data);
          await this.app.vault.process(existing,current=>{
            if(expected&&!bytesEqual(new TextEncoder().encode(current),expected))throw new Error('The note changed during download; retrying.');
            return text;
          });
        } else {
          const before=await this.read(path);
          if(expected&&!bytesEqual(before,expected))throw new Error('The file changed during download; retrying.');
          // Binary overrides retain a recoverable local copy.
          if(preserveBinary){
            const backup=CONFLICT_DIR+'/binary-backups/'+Date.now()+'-'+crypto.randomUUID().slice(0,8)+'-'+existing.name;
            await this.directories(backup);await this.app.vault.createBinary(backup,arrayBuffer(before));
          }
          await this.app.vault.modifyBinary(existing,arrayBuffer(data));
        }
      } else await this.app.vault.createBinary(normalizePath(path),arrayBuffer(data));
    } finally {this.applying.delete(path);}
  }
  async trash(path:string):Promise<void> {
    const file=this.app.vault.getAbstractFileByPath(path);
    if(file instanceof TFile) {this.applying.add(path);try{await this.app.fileManager.trashFile(file);}finally{this.applying.delete(path);}}
  }
  async remove(path:string,expected:Uint8Array):Promise<void> {
    safePath(path);if(!this.allowed(path))throw new Error('Cannot remove an excluded file.');
    const file=this.app.vault.getAbstractFileByPath(path);
    if(file instanceof TFile){this.applying.add(path);try{
      if(!bytesEqual(await this.read(path),expected))throw new Error('The file changed before removal; retrying.');
      await this.app.vault.delete(file);
    }finally{this.applying.delete(path);}}
  }
  async move(from:string,to:string,expected:Uint8Array):Promise<void> {
    safePath(from);safePath(to);if(!this.allowed(from)||!this.allowed(to))throw new Error('Cannot move an excluded file.');
    const file=this.app.vault.getAbstractFileByPath(from);
    if(!(file instanceof TFile))throw new Error('The local move source disappeared.');
    await this.directories(to);this.applying.add(from);this.applying.add(to);
    try {
      if(await this.app.vault.adapter.exists(to))throw new Error('The local move destination already exists.');
      if(!bytesEqual(await this.read(from),expected))throw new Error('The local note changed before moving.');
      // vault.rename preserves bytes and the open TFile without rewriting all
      // links in the vault or generating a second set of uploads to the NAS.
      await this.app.vault.rename(file,normalizePath(to));
    } finally {this.applying.delete(from);this.applying.delete(to);}
  }
  async removeEmptyFolder(path:string):Promise<boolean|'retry'> {
    safePath(path);if(!this.allowed(path))return false;
    const folder=this.app.vault.getAbstractFileByPath(path);
    if(folder&&!(folder instanceof TFolder))return false;
    const adapter=this.app.vault.adapter;
    if(!await adapter.exists(path))return true;
    // Vault children omit hidden files. Check physical contents too. Obsidian's
    // desktop rmdir(false) rejects even empty folders, while mobile ignores the
    // flag. Use recoverable trash, never a recursive permanent deletion: a file
    // arriving between the check and the move must remain recoverable.
    const empty=async()=>{const items=await adapter.list(path);return !items.files.length&&!items.folders.length;};
    if(!await empty())return false;
    // Mobile vault events can lag behind a completed move/removal. Physical
    // emptiness with stale/missing index entries must remain queued, not be
    // mistaken for a deliberately preserved nonempty folder.
    if(!(folder instanceof TFolder)||folder.children.length)return 'retry';
    try {await this.app.vault.trash(folder,true);} catch(error) {
      if(!await adapter.exists(path))return true;
      if(!await empty())return false;
      throw error;
    }
    return await adapter.exists(path)?'retry':true;
  }
  /** Explicit fresh reset: all content, including ignored/hidden files, except
   * the active configuration and its ancestors. Never used by ordinary sync. */
  async resetContent(stopped:()=>boolean,progress:(path:string)=>void,keep?:ReadonlySet<string>):Promise<void> {
    const config=this.app.vault.configDir,adapter=this.app.vault.adapter;
    safePath(config);
    const keptFolders=new Set<string>();
    for(let path of keep??[])while(path.includes('/')){path=path.slice(0,path.lastIndexOf('/'));if(keptFolders.has(path))break;keptFolders.add(path);}
    const protectedPath=(path:string)=>path===config||path.startsWith(config+'/');
    const visit=async(path:string):Promise<void>=>{
      if(stopped())throw new SyncStoppedError();
      if(path){safePath(path);if(protectedPath(path))return;}
      const entries=await adapter.list(path);
      for(const file of entries.files){
        safePath(file);if(protectedPath(file)||keep?.has(file))continue;
        if(stopped())throw new SyncStoppedError();
        this.applying.add(file);
        try {
          const item=this.app.vault.getAbstractFileByPath(file);
          if(item instanceof TFile)await this.app.vault.delete(item);
          else if(!item)await adapter.remove(file);
          else throw new Error('A file became a folder during local reset; retrying.');
          this.forgetNote(file);progress(file);
        } finally {this.applying.delete(file);}
      }
      for(const folder of entries.folders)await visit(folder);
      if(path&&!config.startsWith(path+'/')&&!keptFolders.has(path)){
        if(stopped())throw new SyncStoppedError();
        const remaining=await adapter.list(path);
        if(remaining.files.length||remaining.folders.length)throw new Error('Local contents changed during reset; retrying.');
        const item=this.app.vault.getAbstractFileByPath(path);
        if(item instanceof TFolder)await this.app.vault.delete(item,true);
        // Hidden folders have no TFolder. Full reset explicitly authorizes
        // their removal; this recursive API is never used by normal cleanup.
        else if(await adapter.exists(path))await adapter.rmdir(path,true);
        progress(path);
      }
    };
    await visit('');
    if(!keep){this.noteImages.clear();this.references.clear();this.noteLinks.clear();this.linkedPaths.clear();this.flatLinks=undefined;this.referenceVersion++;}
  }
  async cleanupConflicts(activeCopies:string[],resolvedCopies?:string[]):Promise<void> {
    const root=this.app.vault.getAbstractFileByPath(CONFLICT_DIR);
    if(!(root instanceof TFolder))return;
    const activeFolders=new Set(activeCopies.map(path=>path.split('/').slice(0,2).join('/')));
    const resolved=resolvedCopies?new Set(resolvedCopies):undefined;
    for(const folder of [...root.children]) {
      if(!(folder instanceof TFolder)||!generatedConflictFolder(folder.path)||activeFolders.has(folder.path))continue;
      // A generated conflict folder contains exactly its one auxiliary file.
      // Extra files, manual folders and binary backups are kept intact.
      if(folder.children.length===1&&folder.children[0] instanceof TFile) {
        const file=folder.children[0];this.applying.add(file.path);
        try{if(!resolved||resolved.has(file.path))await this.app.vault.delete(file);}finally{this.applying.delete(file.path);}
      }
      if(folder.children.length===0)await this.app.fileManager.trashFile(folder);
    }
    // Obsidian's configured trash handles empty folders on desktop and mobile.
    // Never force recursive deletion: unexpected hidden files remain recoverable.
    if(root.children.length===0)await this.app.fileManager.trashFile(root);
  }
}
