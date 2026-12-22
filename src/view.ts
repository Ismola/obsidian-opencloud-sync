import { ItemView, WorkspaceLeaf, Notice, Setting, setIcon } from 'obsidian';
import type OpenCloudSync from './main';
import { ScreenAwake } from './awake';
import { RecoveryModal } from './recovery-modal';
export const VIEW_TYPE='opencloud-sync-status';
export class SyncStatusView extends ItemView {
  private awake:ScreenAwake|undefined;
  private visibleConflicts=50;
  private detectionExpanded=false;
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
  private async resolveAll(choice:'local'|'remote'|'refresh'):Promise<void> {
    try {
      const engine=this.plugin.engine;if(!engine)return;
      // A poll can start after the last render while the button still looks
      // enabled. Queue this explicit action behind that check instead of losing
      // the click with a transient "wait for sync" error.
      await engine.flush();
      if(engine!==this.plugin.engine)throw new Error('The connection changed. Review the current conflicts and choose again.');
      const result=await engine.resolveAll(choice);
      new Notice(choice==='refresh'?`${result.resolved} conflicts refreshed. Choose which versions to use.`:`${result.resolved} conflicts resolved using ${choice==='remote'?'OpenCloud':'this device'}. ${result.total-result.resolved} remain from this batch.`);
    } catch(error){new Notice(error instanceof Error?error.message:'Could not resolve conflicts.');}
    finally {this.render();}
  }
  private async changeConflict(path:string,choice:'local'|'remote'|'refresh'):Promise<void> {
    try {
      const engine=this.plugin.engine;if(!engine)return;
      await engine.flush();
      if(engine!==this.plugin.engine)throw new Error('The connection changed. Review the current conflict and choose again.');
      if(choice==='refresh')await engine.refreshConflict(path);else await engine.resolve(path,choice);
    } catch(error){new Notice(error instanceof Error?error.message:'Could not update conflict.');}
    finally{this.render();}
  }
  render():void {
    const root=this.contentEl;root.empty();root.addClass('opencloud-sync-panel');
    const p=this.plugin.progress;
    const detection=this.plugin.remoteDetection;
    const time=(stamp:number)=>stamp?new Date(stamp).toLocaleString(undefined,{dateStyle:'short',timeStyle:'short'}):'—';
    const header=root.createDiv({cls:'ocs-header'});const logo=header.createDiv({cls:'ocs-logo'});setIcon(logo,'cloud-upload');
    header.createEl('h2',{text:'OpenCloud Sync'});
    const actions=root.createDiv({cls:'ocs-actions'});
    const action=(label:string,icon:string,cls='')=>{const button=actions.createEl('button',{cls});setIcon(button.createSpan({cls:'ocs-button-icon'}),icon);button.createSpan({text:label});return button;};
    const sync=action(p.phase==='retrying'?'Retry now':'Sync now','refresh-cw','mod-cta');sync.disabled=!this.plugin.settings.enabled||!!this.plugin.engine?.running;sync.onclick=()=>void this.plugin.syncNow();
    const pause=action(this.plugin.settings.enabled?'Pause':'Resume',this.plugin.settings.enabled?'pause':'play');pause.onclick=()=>void this.plugin.toggle();
    const settings=action('Settings','settings','ocs-settings-button');settings.setAttribute('aria-label','Open sync settings');settings.onclick=()=>this.plugin.openSettings();
    const summary=root.createDiv({cls:'ocs-sync-card'});
    const state=summary.createDiv({cls:'ocs-state ocs-state-'+p.phase});const icon=state.createSpan();setIcon(icon,p.phase==='error'?'circle-alert':p.phase==='idle'?'circle-check':p.phase==='paused'?'pause':p.phase==='retrying'?'clock-3':'refresh-cw');
    const labels={paused:'Synchronization paused',idle:p.conflicts?'Review conflicting notes':'Everything is up to date',retrying:'Waiting to retry',checking:'Checking connection',discovering:'Discovering remote folders',uploading:'Uploading',downloading:'Downloading',moving:'Moving local notes',error:'Connection needs attention'};
    const recovering=!!this.plugin.engine?.state.recovery;
    state.createEl('strong',{text:recovering?'Restoring local from NAS':this.plugin.engine?.bulkResolution?.active?'Resolving conflicts':labels[p.phase]});
    if(recovering)summary.createEl('p',{text:'Rebuilding local content from the NAS. Recovery resumes automatically after interruptions.',cls:'ocs-muted'});
    if(p.current)summary.createEl('p',{text:p.current,cls:'ocs-current'});
    if(p.error)summary.createEl('p',{text:p.error,cls:'ocs-error'});
    if(detection.mode==='realtime'&&['ERROR','UNSUPPORTED','RECONNECTING','OFFLINE'].includes(detection.sse))summary.createEl('p',{text:'Live updates unavailable. Safety checks remain active; see Details.',cls:'ocs-muted'});
    if(p.phase==='retrying') {
      summary.createEl('p',{text:`${this.plugin.engine?.pending??0} files pending${this.plugin.engine?.pendingFolders?` · ${this.plugin.engine.pendingFolders} folders to check`:''}. Retrying automatically.`,cls:'ocs-muted'});
    }
    const busy=!['idle','paused','error'].includes(p.phase);
    const progress=busy?summary.createEl('progress',{cls:'ocs-progress'}):undefined;
    if(progress){progress.max=Math.max(1,p.total);progress.value=p.done;}
    if(!p.scanComplete) {
      progress?.removeAttribute('value');
      summary.createEl('p',{text:`${p.foldersScanned} folders checked · ${p.foldersPending} waiting · ${p.discovered} matching files found`,cls:'ocs-muted'});
      if(p.scanCurrent)summary.createEl('p',{text:'Scanning: '+p.scanCurrent,cls:'ocs-current'});
    }
    if(busy)summary.createEl('p',{text:p.total?`${p.done} / ${p.total} files processed`:p.scanComplete?'No files waiting to transfer':'Looking for matching files…',cls:'ocs-muted ocs-transfer-count'});
    const metrics=root.createDiv({cls:'ocs-metrics'});
    for(const [value,label]of [[p.uploads,'uploaded'],[p.downloads,'downloaded'],[p.moves,'moved']] as const) {
      if(!value)continue;
      const card=metrics.createSpan({cls:'ocs-metric'});card.createEl('strong',{text:String(value)});card.createSpan({text:label});
    }
    if(!metrics.childElementCount)metrics.remove();
    root.createEl('p',{text:p.lastSuccess?'Last synced '+time(p.lastSuccess):'Waiting for the first successful sync.',cls:'ocs-muted ocs-last-sync'});
    const remote=root.createEl('details',{cls:'ocs-detection'});remote.open=this.detectionExpanded;remote.ontoggle=()=>{this.detectionExpanded=remote.open;};
    remote.createEl('summary',{text:'Details'});
    const fields=remote.createEl('dl');
    for(const [name,value]of [
      ['Remote detection',detection.status.replace(/_/g,' ').toLowerCase()],['Mode',detection.mode],['Active mechanism',detection.mechanism],['Event connection',detection.sse.toLowerCase()],
      ['Last remote event',detection.lastEventAt?`${detection.lastEventType} · ${time(detection.lastEventAt)}`:'—'],
      ['Last sync trigger',detection.lastTrigger||'—'],['Last successful check',time(p.lastSuccess)],
      ['Last reconciliation',time(detection.lastReconciliationAt)],['Next remote check',time(detection.nextCheckAt)],
      ['Event reconnections',String(detection.reconnections)],['Events received / ignored / deduplicated',`${detection.acceptedEvents} / ${detection.ignoredEvents} / ${detection.duplicateEvents}`],
      ['Requests / received',`${p.requests} / ${(p.bytes/1024).toFixed(1)} KB`],['Last check duration',`${(p.elapsedMs/1000).toFixed(2)} s`]
    ]){fields.createEl('dt',{text:name});fields.createEl('dd',{text:value});}
    if(p.phase==='retrying')for(const item of this.plugin.engine?.pendingDetails??[]) {
      const row=remote.createDiv({cls:'ocs-retry-file'});row.createEl('strong',{text:item.path});
      row.createSpan({text:item.reason,cls:'ocs-muted'});
      if(item.attempts)row.createSpan({text:`${item.attempts} failed attempts · Other files continue syncing`,cls:'ocs-muted'});
    }
    if(detection.suspended)remote.createEl('p',{text:'Detection is suspended while Obsidian is in the background.',cls:'ocs-muted'});
    if(detection.fallbackReason)remote.createEl('p',{text:detection.fallbackReason,cls:'ocs-error'});
    if(this.plugin.settings.remoteDetection.mode==='realtime'&&detection.sse!=='CONNECTED')remote.createEl('p',{text:'No frequent fallback polling. Safety reconciliations and local/manual sync remain active.',cls:'ocs-muted'});
    if(this.plugin.settings.remoteDetection.mode!=='polling'&&this.plugin.settings.enabled&&detection.sse!=='CONNECTED')remote.createEl('button',{text:'Retry event connection'}).onclick=()=>this.plugin.retryEventConnection();
    const awake=root.createDiv({cls:'ocs-awake'});
    const wakeSetting=new Setting(awake).setName('Keep screen awake').addToggle(c=>{c.toggleEl.setAttribute('aria-label','Keep screen awake in this tab');c.setValue(this.plugin.settings.keepScreenAwake).onChange(enabled=>void this.plugin.setKeepScreenAwake(enabled).catch(()=>new Notice('Could not save the screen awake setting.')));});
    wakeSetting.descEl.createSpan({cls:'ocs-awake-status'});
    const retry=wakeSetting.descEl.createEl('button',{text:'Retry',cls:'ocs-awake-retry'});retry.onclick=()=>this.awake?.retry();this.renderAwakeStatus();
    const recovery=remote.createDiv({cls:'ocs-recovery'});
    const recoveryText=recovery.createDiv();recoveryText.createEl('strong',{text:'Recover a stuck sync'});
    recoveryText.createEl('p',{text:'Empty local content and download again. Only Obsidian configuration is kept. No backup.',cls:'ocs-muted'});
    if(this.plugin.engine?.state.lastRecovery&&!recovering)recoveryText.createEl('p',{text:'Last reset: '+new Date(this.plugin.engine.state.lastRecovery.completedAt).toLocaleString(),cls:'ocs-muted'});
    const reset=recovery.createEl('button',{text:'Reset local from NAS',attr:{'data-reset-local':'true'}});reset.disabled=this.plugin.resetting;
    reset.onclick=()=>new RecoveryModal(this.app,this.plugin).open();
    remote.createEl('h3',{text:'File directions'});
    const rules=remote.createDiv({cls:'ocs-policy'});
    const directions={both:'↔ Both ways',upload:'↑ Upload only',download:'↓ Download only',ignore:'Excluded'};
    for(const rule of this.plugin.settings.rules) {
      const row=rules.createDiv({cls:'ocs-policy-row'});row.createSpan({text:rule.name||rule.pattern});row.createSpan({text:directions[rule.mode]+(rule.embeddedOnly?' · embedded':'')+(rule.referencedOnly?' · referenced only':'')+(rule.maxDownloadMB?` · ≤ ${rule.maxDownloadMB} MB`: '')});
    }
    const conflicts=Object.values(this.plugin.engine?.state.conflicts??{});
    const batch=this.plugin.engine?.bulkResolution;
    if(conflicts.length||batch) {
      root.createEl('h3',{text:`Conflicts (${conflicts.length})`});
      if(conflicts.length) {
        root.createEl('p',{text:'Remote = OpenCloud (NAS). Local = this device. Apply one choice to all current conflicts; files that changed again stay available for review.',cls:'ocs-muted'});
        const actions=root.createDiv({cls:'ocs-conflict-actions'});
        for(const [label,choice]of [['Use all remote','remote'],['Use all local','local'],['Refresh all conflicts','refresh']] as const) {
          const button=actions.createEl('button',{text:label,attr:{'data-conflict-choice':choice}});button.disabled=recovering||!!this.plugin.engine?.running;
          button.onclick=()=>void this.resolveAll(choice);
        }
      }
      if(batch) {
        const status=root.createDiv({cls:'ocs-bulk-status',attr:{'aria-live':'polite'}});
        status.createEl('strong',{text:`${batch.active?'Processing':'Finished'} · ${batch.choice==='refresh'?'Refresh all conflicts':batch.choice==='remote'?'Use all remote':'Use all local'}`});
        status.createEl('p',{text:`${batch.resolved} ${batch.choice==='refresh'?'refreshed':'resolved'} · ${batch.failed} failed · ${batch.total-batch.processed} ${batch.active?'waiting':'not processed'}`,cls:'ocs-muted'});
        const meter=status.createEl('progress',{cls:'ocs-progress'});meter.max=Math.max(1,batch.total);meter.value=batch.processed;
        for(const error of batch.errors)status.createEl('p',{text:(error.path?error.path+': ':'')+error.message,cls:'ocs-bulk-error ocs-muted'});
        if(!batch.active)status.createEl('button',{text:'Dismiss summary'}).onclick=()=>{if(this.plugin.engine)this.plugin.engine.bulkResolution=undefined;this.render();};
      }
      if(conflicts.length>this.visibleConflicts)root.createEl('p',{text:`Showing ${this.visibleConflicts} of ${conflicts.length}. Bulk actions include all conflicts.`,cls:'ocs-muted'});
      for(const conflict of conflicts.slice(0,this.visibleConflicts)) {
        const row=root.createDiv({cls:'ocs-conflict'});row.createEl('strong',{text:conflict.path});
        row.createEl('p',{text:conflict.localHash?'Both versions are preserved. Choose which version should become the shared note.':'This device deleted the note. Use local applies the deletion; Use remote restores the NAS version.',cls:'ocs-muted'});
        if(conflict.copyPath)row.createEl('button',{text:'View remote copy'}).onclick=()=>void this.app.workspace.openLinkText(conflict.copyPath,'',false);
        for(const [label,choice]of [['Use local','local'],['Use remote','remote']] as const) {
          const button=row.createEl('button',{text:label});button.disabled=recovering||!!this.plugin.engine?.running||(choice==='remote'&&!this.plugin.engine?.rules.download(conflict.path));
          button.onclick=()=>void this.changeConflict(conflict.path,choice);
        }
        const refresh=row.createEl('button',{text:'Refresh'});refresh.disabled=recovering||!!this.plugin.engine?.running;
        refresh.onclick=()=>void this.changeConflict(conflict.path,'refresh');
      }
      if(conflicts.length>this.visibleConflicts)root.createEl('button',{text:'Show more conflicts'}).onclick=()=>{this.visibleConflicts+=50;this.render();};
    }
    remote.createEl('h3',{text:'Recent activity'});
    if(!this.plugin.history.length)remote.createEl('p',{text:'Transfers will appear here.',cls:'ocs-muted'});
    for(const event of this.plugin.history.slice(0,12)) {
      const row=remote.createDiv({cls:'ocs-activity'});row.createSpan({text:event.phase==='uploading'?'↑':event.phase==='moving'?'↪':'↓'});row.createSpan({text:event.path});row.createSpan({text:new Date(event.at).toLocaleTimeString(),cls:'ocs-muted'});
    }
    // Keep diagnostics last, after screen controls and any conflicts needing a decision.
    root.append(remote);
  }
}
