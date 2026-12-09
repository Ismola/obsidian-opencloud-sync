import { Component, TFile, setIcon } from 'obsidian';
import type OpenCloudSync from './main';
import type { FileSyncStatus } from './types';
import { Rules } from './rules';

const ROW='.nav-file-title[data-path]';
const icons:Record<FileSyncStatus,string>={synced:'circle-check',syncing:'refresh-cw',unsynced:'cloud-off',conflict:'triangle-alert',excluded:'circle-minus'};
const labels:Record<FileSyncStatus,string>={synced:'Synchronized (last verified state)',syncing:'Synchronizing',unsynced:'Not synchronized',conflict:'Conflict: review both versions in the dashboard',excluded:'Excluded by file rules'};
interface ExplorerRoot {observer:MutationObserver;rows:Map<HTMLElement,string>}

/** Decorate existing explorer rows; never enumerate the vault or read files. */
export class ExplorerStatus extends Component {
  private roots=new Map<HTMLElement,ExplorerRoot>();
  private paths=new Map<string,Set<HTMLElement>>();
  private pending=new Set<HTMLElement>();private timer:number|undefined;
  private disposed=false;
  private rules:Rules;
  constructor(private plugin:OpenCloudSync){super();this.rules=new Rules(plugin.settings.rules,plugin.local.excludedPrefixes);}
  onload():void {
    this.registerEvent(this.plugin.app.workspace.on('layout-change',()=>this.attach()));
    this.plugin.app.workspace.onLayoutReady(()=>this.attach());
  }
  configure():void {
    this.rules=new Rules(this.plugin.settings.rules,this.plugin.local.excludedPrefixes);
    for(const rows of this.paths.values())for(const row of rows)this.queue(row);
    this.attach();
  }
  changed(path:string):void {for(const row of this.paths.get(path)??[])this.queue(row);}
  private queue(row:HTMLElement):void {
    this.pending.add(row);
    if(this.timer===undefined)this.timer=window.setTimeout(()=>this.flush(),40);
  }
  private flush():void {
    this.timer=undefined;let count=0;
    for(const row of this.pending) {
      this.pending.delete(row);if(row.isConnected)this.render(row);
      if(++count>=100)break;
    }
    if(this.pending.size)this.timer=window.setTimeout(()=>this.flush(),0);
  }
  private eachRow(node:Node,visit:(row:HTMLElement)=>void):void {
    // Node type checks also work in Obsidian popout windows.
    if(node.nodeType!==1)return;
    const el=node as HTMLElement;
    if(el.matches(ROW))visit(el);
    for(const row of el.querySelectorAll<HTMLElement>(ROW))visit(row);
  }
  private remove(row:HTMLElement,path:string):void {
    const rows=this.paths.get(path);rows?.delete(row);if(!rows?.size)this.paths.delete(path);
    this.pending.delete(row);
  }
  private attach():void {
    if(this.disposed)return;
    const containers=new Set(this.plugin.app.workspace.getLeavesOfType('file-explorer').map(leaf=>leaf.view.containerEl));
    for(const [root,info]of this.roots)if(!containers.has(root)) {
      info.observer.disconnect();for(const [row,path]of info.rows){this.clear(row);this.remove(row,path);}this.roots.delete(root);
    }
    for(const root of containers) {
      if(this.roots.has(root))continue;
      const rows=new Map<HTMLElement,string>();
      const add=(row:HTMLElement)=>{
        const path=row.dataset.path;if(!path)return;
        const old=rows.get(row);if(old&&old!==path)this.remove(row,old);
        rows.set(row,path);let matching=this.paths.get(path);if(!matching){matching=new Set();this.paths.set(path,matching);}matching.add(row);this.queue(row);
      };
      const remove=(row:HTMLElement)=>{const path=rows.get(row);if(path)this.remove(row,path);rows.delete(row);};
      const observer=new MutationObserver(records=>{
        for(const record of records) {
          const target=record.target as HTMLElement;
          if(target.closest?.('.ocs-file-status'))continue;
          if(record.type==='attributes') {if(target.matches(ROW))add(target);else remove(target);}
          else {for(const node of record.removedNodes)this.eachRow(node,remove);for(const node of record.addedNodes)this.eachRow(node,add);}
        }
      });
      this.roots.set(root,{observer,rows});
      observer.observe(root,{childList:true,subtree:true,attributes:true,attributeFilter:['data-path']});
      this.eachRow(root,add);
    }
  }
  private clear(row:HTMLElement):void {row.querySelector(':scope > .ocs-file-status')?.remove();row.classList.remove('ocs-has-file-status');}
  private render(row:HTMLElement):void {
    if(!this.plugin.settings.showFileStatus){this.clear(row);return;}
    const path=row.dataset.path;const file=path?this.plugin.app.vault.getAbstractFileByPath(path):null;
    if(!(file instanceof TFile)){this.clear(row);return;}
    const embedded=this.plugin.local.embedded(file.path);
    const status=this.plugin.engine?.fileStatus({path:file.path,mtime:file.stat.mtime,size:file.stat.size,embedded})
      ??(this.rules.download(file.path)||this.rules.upload(file.path,embedded)?'unsynced':'excluded');
    let badge=row.querySelector<HTMLElement>(':scope > .ocs-file-status');
    if(!badge){badge=row.ownerDocument.createElement('span');badge.className='ocs-file-status';badge.setAttribute('role','img');row.append(badge);}
    row.classList.add('ocs-has-file-status');
    if(badge.dataset.ocsStatus===status)return;
    badge.dataset.ocsStatus=status;const label='OpenCloud: '+labels[status];
    badge.setAttribute('aria-label',label);badge.title=label;setIcon(badge,icons[status]);
  }
  onunload():void {
    this.disposed=true;
    if(this.timer!==undefined)window.clearTimeout(this.timer);
    for(const info of this.roots.values())info.observer.disconnect();
    for(const info of this.roots.values())for(const row of info.rows.keys())this.clear(row);
    this.roots.clear();this.paths.clear();this.pending.clear();
  }
}
