import { ItemView, WorkspaceLeaf, Notice, Setting, setIcon } from 'obsidian';
import type OpenCloudSync from './main';
import { ScreenAwake } from './awake';
export const VIEW_TYPE='opencloud-sync-status';
export class SyncStatusView extends ItemView {
  private awake:ScreenAwake|undefined;
  constructor(leaf:WorkspaceLeaf,private plugin:OpenCloudSync){super(leaf);}
  getViewType():string{return VIEW_TYPE;}
  getDisplayText():string{return 'OpenCloud sync';}
  getIcon():string{return 'cloud-upload';}
  async onOpen():Promise<void>{
    const doc=this.containerEl.ownerDocument;const win=doc.defaultView;
    this.awake=new ScreenAwake(win?.navigator.wakeLock,()=>this.renderAwakeStatus());
    this.registerEvent(this.app.workspace.on('active-leaf-change',()=>this.updateAwake()));
    this.registerEvent(this.app.workspace.on('layout-change',()=>this.updateAwake()));
    this.registerDomEvent(doc,'visibilitychange',()=>this.updateAwake());
    if(win){this.registerDomEvent(win,'focus',()=>this.updateAwake());this.registerDomEvent(win,'blur',()=>this.updateAwake());}
    this.register(()=>this.stopKeepingAwake());
    this.render();this.updateAwake();
  }
  async onClose():Promise<void>{this.stopKeepingAwake();}
  stopKeepingAwake():void {this.awake?.dispose();}
  updateAwake():void {
    const doc=this.containerEl.ownerDocument;
    this.awake?.setWanted(this.plugin.settings.keepScreenAwake&&doc.visibilityState==='visible'&&doc.hasFocus()&&this.app.workspace.getActiveViewOfType(SyncStatusView)===this);
    this.renderAwakeStatus();
  }
  private renderAwakeStatus():void {
    const status=this.awake?.status??'off';
    const labels={off:'Normal screen timeout',requesting:'Requesting screen wake lock…',active:'Screen stays awake while this tab is active',unsupported:'Keeping the screen awake is not supported on this device',unavailable:'The device did not allow keeping the screen awake',released:'The device released the screen wake lock'};
    const label=this.contentEl.querySelector<HTMLElement>('.ocs-awake-status');
    if(label){label.textContent=labels[status];label.dataset.awakeStatus=status;}
    const retry=this.contentEl.querySelector<HTMLButtonElement>('.ocs-awake-retry');
    if(retry)retry.hidden=!this.plugin.settings.keepScreenAwake||!['unavailable','released'].includes(status);
  }
  render():void {
    const root=this.contentEl;root.empty();root.addClass('opencloud-sync-panel');
    const p=this.plugin.progress;
    const header=root.createDiv({cls:'ocs-header'});const logo=header.createDiv({cls:'ocs-logo'});setIcon(logo,'cloud-upload');
    const title=header.createDiv();title.createEl('h2',{text:'OpenCloud Sync'});title.createEl('p',{text:'Your notes, on your own cloud.',cls:'ocs-muted'});
    const actions=root.createDiv({cls:'ocs-actions'});
    const sync=actions.createEl('button',{text:'Sync now',cls:'mod-cta'});sync.disabled=!this.plugin.settings.enabled||!!this.plugin.engine?.running;sync.onclick=()=>void this.plugin.syncNow();
    const pause=actions.createEl('button',{text:this.plugin.settings.enabled?'Pause':'Resume'});pause.onclick=()=>void this.plugin.toggle();
    actions.createEl('button',{text:'Settings'}).onclick=()=>this.plugin.openSettings();
    new Setting(root).setName('Keep screen awake').addToggle(c=>c.setValue(this.plugin.settings.keepScreenAwake).onChange(enabled=>void this.plugin.setKeepScreenAwake(enabled).catch(()=>new Notice('Could not save the screen awake setting.'))));
    const awake=root.createDiv({cls:'ocs-muted'});awake.createSpan({cls:'ocs-awake-status'});
    const retry=awake.createEl('button',{text:'Retry',cls:'ocs-awake-retry'});retry.onclick=()=>this.awake?.retry();this.renderAwakeStatus();
    const state=root.createDiv({cls:'ocs-state ocs-state-'+p.phase});const icon=state.createSpan();setIcon(icon,p.phase==='error'?'circle-alert':p.phase==='idle'?'circle-check':p.phase==='paused'?'pause':'refresh-cw');
    const labels={paused:'Synchronization paused',idle:p.conflicts?'Review conflicting notes':'Everything is up to date',retrying:'Files are queued for retry',checking:'Checking connection',discovering:'Discovering remote folders',uploading:'Uploading',downloading:'Downloading',error:'Connection needs attention'};
    state.createEl('strong',{text:labels[p.phase]});
    if(p.current)root.createEl('p',{text:p.current,cls:'ocs-current'});
    if(p.error)root.createEl('p',{text:p.error,cls:'ocs-error'});
    if(p.phase==='retrying')root.createEl('p',{text:`Files waiting to retry: ${this.plugin.engine?.pending??0}. ${p.error.includes('Missing parent ID on node')?'The affected path needs a metadata repair in OpenCloud. Its data is preserved; other files continue.':p.failed?`Files with server errors: ${p.failed}. Retries slow down while the server recovers.`:'Files changed during synchronization and will retry on the next check.'}`,cls:'ocs-muted'});
    const progress=root.createEl('progress',{cls:'ocs-progress'});progress.max=Math.max(1,p.total);progress.value=p.phase==='idle'?progress.max:p.done;
    if(!p.scanComplete) {
      if(p.phase!=='paused'&&p.phase!=='error')progress.removeAttribute('value');
      root.createEl('p',{text:`${p.foldersScanned} folders checked · ${p.foldersPending} waiting · ${p.discovered} matching files found`,cls:'ocs-muted'});
      if(p.scanCurrent)root.createEl('p',{text:'Scanning: '+p.scanCurrent,cls:'ocs-current'});
      root.createEl('p',{text:'Files transfer as folders are discovered. The initial scan can take time for a large Space; Pause saves progress for the next connection.',cls:'ocs-muted'});
    }
    root.createEl('p',{text:p.total?`${p.done} / ${p.total} files processed`:p.scanComplete?'No files waiting to transfer':'Looking for matching files; discovery is still in progress.',cls:'ocs-muted'});
    const metrics=root.createDiv({cls:'ocs-metrics'});
    for(const [value,label]of [[p.uploads,'Uploaded'],[p.downloads,'Downloaded'],[p.requests,'Requests'],[(p.bytes/1024).toFixed(1)+' KB','Received']] as const) {
      const card=metrics.createDiv({cls:'ocs-metric'});card.createEl('strong',{text:String(value)});card.createSpan({text:label});
    }
    root.createEl('p',{text:p.lastSuccess?'Last check: '+new Date(p.lastSuccess).toLocaleTimeString()+' · '+(p.elapsedMs/1000).toFixed(2)+' s':'Waiting for the first successful sync.',cls:'ocs-muted'});
    root.createEl('h3',{text:'File directions'});
    const rules=root.createDiv({cls:'ocs-policy'});
    const directions={both:'↔ Both ways',upload:'↑ Upload only',download:'↓ Download only',ignore:'Excluded'};
    for(const rule of this.plugin.settings.rules) {
      const row=rules.createDiv({cls:'ocs-policy-row'});row.createSpan({text:rule.name||rule.pattern});row.createSpan({text:directions[rule.mode]+(rule.embeddedOnly?' · embedded':'')});
    }
    const conflicts=Object.values(this.plugin.engine?.state.conflicts??{});
    if(conflicts.length) {
      root.createEl('h3',{text:'Conflicts'});
      for(const conflict of conflicts) {
        const row=root.createDiv({cls:'ocs-conflict'});row.createEl('strong',{text:conflict.path});
        row.createEl('p',{text:'Both versions are preserved. Choose which version should become the shared note.',cls:'ocs-muted'});
        if(conflict.copyPath)row.createEl('button',{text:'View remote copy'}).onclick=()=>void this.app.workspace.openLinkText(conflict.copyPath,'',false);
        for(const [label,choice]of [['Use local','local'],['Use remote','remote']] as const) {
          const button=row.createEl('button',{text:label});button.disabled=!!this.plugin.engine?.running||(choice==='remote'&&!this.plugin.engine?.rules.download(conflict.path));
          button.onclick=()=>void this.plugin.engine?.resolve(conflict.path,choice).then(()=>this.render()).catch(error=>new Notice((error as Error).message));
        }
        row.createEl('button',{text:'Refresh'}).onclick=()=>void this.plugin.engine?.refreshConflict(conflict.path).then(()=>this.render()).catch(error=>new Notice((error as Error).message));
      }
    }
    root.createEl('h3',{text:'Recent activity'});
    if(!this.plugin.history.length)root.createEl('p',{text:'Transfers will appear here.',cls:'ocs-muted'});
    for(const event of this.plugin.history.slice(0,12)) {
      const row=root.createDiv({cls:'ocs-activity'});row.createSpan({text:event.phase==='uploading'?'↑':'↓'});row.createSpan({text:event.path});row.createSpan({text:new Date(event.at).toLocaleTimeString(),cls:'ocs-muted'});
    }
  }
}
