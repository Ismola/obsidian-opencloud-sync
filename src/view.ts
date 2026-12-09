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
    const labels={off:this.plugin.settings.keepScreenAwake?'Waiting for this tab to be active':'Normal screen timeout',requesting:'Activating…',active:'Active in this tab only',unsupported:'Not supported on this device',unavailable:'Blocked by the device',released:'Released by the device'};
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
    const action=(label:string,icon:string,cls='')=>{const button=actions.createEl('button',{cls});setIcon(button.createSpan({cls:'ocs-button-icon'}),icon);button.createSpan({text:label});return button;};
    const sync=action(p.phase==='retrying'?'Retry now':'Sync now','refresh-cw','mod-cta');sync.disabled=!this.plugin.settings.enabled||!!this.plugin.engine?.running;sync.onclick=()=>void this.plugin.syncNow();
    const pause=action(this.plugin.settings.enabled?'Pause':'Resume',this.plugin.settings.enabled?'pause':'play');pause.onclick=()=>void this.plugin.toggle();
    const settings=action('Settings','settings','ocs-settings-button');settings.setAttribute('aria-label','Open sync settings');settings.onclick=()=>this.plugin.openSettings();
    const summary=root.createDiv({cls:'ocs-sync-card'});
    const state=summary.createDiv({cls:'ocs-state ocs-state-'+p.phase});const icon=state.createSpan();setIcon(icon,p.phase==='error'?'circle-alert':p.phase==='idle'?'circle-check':p.phase==='paused'?'pause':p.phase==='retrying'?'clock-3':'refresh-cw');
    const labels={paused:'Synchronization paused',idle:p.conflicts?'Review conflicting notes':'Everything is up to date',retrying:'Waiting to retry',checking:'Checking connection',discovering:'Discovering remote folders',uploading:'Uploading',downloading:'Downloading',error:'Connection needs attention'};
    state.createEl('strong',{text:labels[p.phase]});
    if(p.current)summary.createEl('p',{text:p.current,cls:'ocs-current'});
    if(p.error)summary.createEl('p',{text:p.error,cls:'ocs-error'});
    if(p.phase==='retrying') {
      summary.createEl('p',{text:`${this.plugin.engine?.pending??0} files pending${this.plugin.engine?.pendingFolders?` · ${this.plugin.engine.pendingFolders} folders to check`:''}. Retrying automatically.`,cls:'ocs-muted'});
      for(const item of this.plugin.engine?.pendingDetails??[]) {
        const row=summary.createDiv({cls:'ocs-retry-file'});row.createEl('strong',{text:item.path});
        row.createSpan({text:item.reason,cls:'ocs-muted'});
        if(item.attempts)row.createSpan({text:`${item.attempts} failed attempts · Other files continue syncing`,cls:'ocs-muted'});
      }
    }
    const progress=summary.createEl('progress',{cls:'ocs-progress'});progress.max=Math.max(1,p.total);progress.value=p.phase==='idle'?progress.max:p.done;
    if(!p.scanComplete) {
      if(p.phase!=='paused'&&p.phase!=='error')progress.removeAttribute('value');
      summary.createEl('p',{text:`${p.foldersScanned} folders checked · ${p.foldersPending} waiting · ${p.discovered} matching files found`,cls:'ocs-muted'});
      if(p.scanCurrent)summary.createEl('p',{text:'Scanning: '+p.scanCurrent,cls:'ocs-current'});
      summary.createEl('p',{text:'Files transfer during discovery. Pause saves progress.',cls:'ocs-muted'});
    }
    summary.createEl('p',{text:p.total?`${p.done} / ${p.total} files processed`:p.scanComplete?'No files waiting to transfer':'Looking for matching files…',cls:'ocs-muted ocs-transfer-count'});
    const metrics=root.createDiv({cls:'ocs-metrics'});
    for(const [value,label]of [[p.uploads,'Uploaded'],[p.downloads,'Downloaded'],[p.requests,'Requests'],[(p.bytes/1024).toFixed(1)+' KB','Received']] as const) {
      const card=metrics.createDiv({cls:'ocs-metric'});card.createEl('strong',{text:String(value)});card.createSpan({text:label});
    }
    root.createEl('p',{text:p.lastSuccess?'Last check: '+new Date(p.lastSuccess).toLocaleTimeString()+' · '+(p.elapsedMs/1000).toFixed(2)+' s':'Waiting for the first successful sync.',cls:'ocs-muted'});
    const awake=root.createDiv({cls:'ocs-awake'});
    const wakeSetting=new Setting(awake).setName('Keep screen awake').addToggle(c=>{c.toggleEl.setAttribute('aria-label','Keep screen awake in this tab');c.setValue(this.plugin.settings.keepScreenAwake).onChange(enabled=>void this.plugin.setKeepScreenAwake(enabled).catch(()=>new Notice('Could not save the screen awake setting.')));});
    wakeSetting.descEl.createSpan({cls:'ocs-awake-status'});
    const retry=wakeSetting.descEl.createEl('button',{text:'Retry',cls:'ocs-awake-retry'});retry.onclick=()=>this.awake?.retry();this.renderAwakeStatus();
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
