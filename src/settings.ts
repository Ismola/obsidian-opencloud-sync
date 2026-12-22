import { App, PluginSettingTab, Setting, SecretComponent, Notice } from 'obsidian';
import type OpenCloudSync from './main';
import { DEFAULTS } from './types';
import type { Mode, Settings } from './types';
import { Rules } from './rules';
import { RecoveryModal } from './recovery-modal';

export class SyncSettingsTab extends PluginSettingTab {
  private draft:Settings;
  constructor(app:App,private plugin:OpenCloudSync){super(app,plugin);this.draft=structuredClone(plugin.settings);}
  display():void {this.draft=structuredClone(this.plugin.settings);this.render();}
  private render():void {
    const root=this.containerEl;root.empty();const draft=this.draft;
    new Setting(root).setName('Automatic synchronization').setDesc('Runs while Obsidian is open. Start with a dedicated remote folder.').addToggle(c=>c.setValue(draft.enabled).onChange(v=>draft.enabled=v));
    new Setting(root).setName('OpenCloud URL').setDesc('HTTPS server address, for example https://cloud.example.com.').addText(c=>c.setPlaceholder('https://cloud.example.com').setValue(draft.url).onChange(v=>draft.url=v.trim().replace(/\/+$/,'')));
    new Setting(root).setName('Space ID').setDesc('The identifier after /remote.php/dav/spaces/ in your WebDAV address.').addText(c=>c.setValue(draft.spaceId).onChange(v=>{try{draft.spaceId=decodeURIComponent(v.trim());}catch{draft.spaceId=v.trim();}}));
    new Setting(root).setName('Username').addText(c=>c.setValue(draft.username).onChange(v=>draft.username=v.trim()));
    const secret=new Setting(root).setName('App token').setDesc('Select or create a secret in the Obsidian keychain. Only its name is saved in plugin settings.');
    new SecretComponent(this.app,secret.controlEl).setValue(draft.secretName).onChange(v=>draft.secretName=v??'');
    new Setting(root).setName('Remote folder').setDesc('An existing folder inside your Space. Its contents are filtered by the rules below.').addText(c=>c.setValue(draft.remotePath).onChange(v=>draft.remotePath=v.trim()));
    new Setting(root).setName('Transfer progress').setDesc('Open the visual dashboard to see uploads, downloads, errors and conflicts.').addButton(c=>c.setButtonText('Open dashboard').onClick(()=>void this.plugin.openStatus()));
    new Setting(root).setName('Recover a stuck sync').setDesc('Empty all local content, preserving only Obsidian configuration, then download again using the saved rules. No backup or local trash.').addButton(c=>c.setButtonText('Reset local from NAS').onClick(()=>new RecoveryModal(this.app,this.plugin).open()));
    new Setting(root).setName('File explorer status icons').setDesc('Show a small icon beside each file: synchronized, synchronizing, not synchronized, conflicting or excluded.').addToggle(c=>c.setValue(draft.showFileStatus).onChange(v=>draft.showFileStatus=v));
    new Setting(root).setName('Sync failure notifications').setDesc('Show a brief notice outside the dashboard for sync errors or files stuck retrying for over a minute. Includes an Open dashboard button. Repeated failures remind at most every five minutes.').addToggle(c=>c.setValue(draft.notifySyncFailures).onChange(v=>draft.notifySyncFailures=v));
    new Setting(root).setName('File rules').setHeading();
    root.createEl('p',{text:'The first matching rule wins. Extensions are comma-separated; expressions match the relative file path. Unmatched files are excluded. Referenced-only rules use links and embeds in Markdown notes and Canvas cards. Unreferenced NAS attachments stay on the NAS.',cls:'setting-item-description'});
    draft.rules.forEach((rule,index)=>{
      const card=root.createDiv({cls:'ocs-rule'});
      new Setting(card).setName(`Rule ${index+1}`).addText(c=>c.setPlaceholder('Rule name').setValue(rule.name).onChange(v=>rule.name=v)).addExtraButton(c=>c.setIcon('arrow-up').setTooltip('Move earlier').setDisabled(index===0).onClick(()=>{[draft.rules[index-1],draft.rules[index]]=[draft.rules[index]!,draft.rules[index-1]!];this.render();})).addExtraButton(c=>c.setIcon('trash-2').setTooltip('Remove rule').onClick(()=>{draft.rules.splice(index,1);this.render();}));
      new Setting(card).setName('Match').addDropdown(c=>c.addOptions({extensions:'File extensions',regex:'Regular expression'}).setValue(rule.kind).onChange(v=>rule.kind=v as 'extensions'|'regex')).addText(c=>c.setPlaceholder('md,txt or \\.(md|txt)$').setValue(rule.pattern).onChange(v=>rule.pattern=v));
      new Setting(card).setName('Direction').addDropdown(c=>c.addOptions({both:'Both ways',upload:'Upload only',download:'Download only',ignore:'Exclude'}).setValue(rule.mode).onChange(v=>rule.mode=v as Mode));
      new Setting(card).setName('Only embedded files').setDesc('Upload only files embedded in a Markdown note, such as pasted images.').addToggle(c=>c.setValue(!!rule.embeddedOnly).onChange(v=>rule.embeddedOnly=v));
      new Setting(card).setName('Only referenced files').setDesc('Sync attachments only when a note links to or embeds them, or a Canvas references them. Does not download unrelated NAS files. Removing a reference does not delete the attachment.').addToggle(c=>c.setValue(!!rule.referencedOnly).onChange(v=>rule.referencedOnly=v));
      new Setting(card).setName('Maximum download size (MB)').setDesc('Per-file download limit. Referenced attachments default to 10 MB. 0 = unlimited. Upload size is not limited.').addText(c=>{c.inputEl.type='number';c.inputEl.min='0';c.inputEl.step='1';c.setValue(String(rule.maxDownloadMB??0)).onChange(v=>rule.maxDownloadMB=Number(v));});
    });
    new Setting(root).addButton(c=>c.setButtonText('Add rule').onClick(()=>{draft.rules.push({name:'New rule',kind:'extensions',pattern:'',mode:'ignore'});this.render();})).addButton(c=>c.setButtonText('Restore default rules').onClick(()=>{draft.rules=structuredClone(DEFAULTS.rules);this.render();}));
    let sample='';const preview=root.createEl('p',{cls:'ocs-muted',text:'Try a relative path to preview the matching rule.'});
    new Setting(root).setName('Test a path').addText(c=>c.setPlaceholder('Notes/example.txt').onChange(v=>{
      sample=v;try{const rules=new Rules(draft.rules);const rule=rules.rule(sample);preview.setText(rule?`${rule.name}: ${rule.mode}${rule.embeddedOnly?' (requires an embed for upload)':''}${rule.referencedOnly?' (requires a note or Canvas reference)':''}${rule.maxDownloadMB?`; maximum download ${rule.maxDownloadMB} MB`:''}`:'Excluded');}catch(error){preview.setText((error as Error).message);}
    }));
    new Setting(root).setName('Remote change detection').setHeading();
    const detection=draft.remoteDetection;
    new Setting(root).setName('Detection mode').setDesc('Events only trigger guarded ETag checks. Existing installations keep polling until you choose another mode.').addDropdown(c=>c.addOptions({hybrid:'Hybrid — SSE + Polling',realtime:'Real-time — SSE',polling:'Polling only'}).setValue(detection.mode).onChange(v=>{detection.mode=v as typeof detection.mode;this.render();}));
    if(detection.mode!=='realtime'){
      new Setting(root).setName('Polling strategy').setDesc('Hybrid polls while the event connection is unavailable. Adaptive polling slows down when idle.').addDropdown(c=>c.addOptions({fixed:'Fixed',adaptive:'Adaptive'}).setValue(detection.pollingStrategy).onChange(v=>{detection.pollingStrategy=v as typeof detection.pollingStrategy;this.render();}));
      if(detection.pollingStrategy==='fixed')new Setting(root).setName('Remote check interval').setDesc('Seconds between periodic checks. An unchanged tree uses one metadata request.').addText(c=>c.setValue(String(draft.pollSeconds)).onChange(v=>draft.pollSeconds=Number(v)));
      else {
        new Setting(root).setName('Minimum polling interval').setDesc('Seconds after activity or reconnection; 1–3600.').addText(c=>{c.inputEl.type='number';c.inputEl.min='1';c.inputEl.max='3600';c.setValue(String(detection.minPollSeconds)).onChange(v=>detection.minPollSeconds=Number(v));});
        new Setting(root).setName('Maximum polling interval').setDesc('Maximum idle interval in seconds; at least the minimum.').addText(c=>{c.inputEl.type='number';c.inputEl.min='1';c.inputEl.max='3600';c.setValue(String(detection.maxPollSeconds)).onChange(v=>detection.maxPollSeconds=Number(v));});
      }
    }
    if(detection.mode!=='polling'){
      new Setting(root).setName('Reconciliation interval').setDesc('Safety ETag check in seconds (30–86400). Always active, including when SSE is unavailable in Real-time mode.').addText(c=>{c.inputEl.type='number';c.inputEl.min='30';c.inputEl.max='86400';c.setValue(String(detection.reconciliationSeconds)).onChange(v=>detection.reconciliationSeconds=Number(v));});
      new Setting(root).setName('Automatic event reconnection').setDesc('Reconnect with bounded backoff and jitter. Authentication failures wait for a manual retry or configuration change.').addToggle(c=>c.setValue(detection.autoReconnect).onChange(v=>detection.autoReconnect=v));
    }
    new Setting(root).setName('Sync on startup').setDesc('Check when the plugin starts. Establishing an SSE connection always reconciles missed events.').addToggle(c=>c.setValue(detection.onStartup).onChange(v=>detection.onStartup=v));
    new Setting(root).setName('Sync on reconnect').addToggle(c=>c.setValue(detection.onReconnect).onChange(v=>detection.onReconnect=v));
    new Setting(root).setName('Sync on resume').setDesc('Check when Obsidian returns from the background. Mobile operating systems may suspend connections.').addToggle(c=>c.setValue(detection.onResume).onChange(v=>detection.onResume=v));
    new Setting(root).setName('Sync on focus').addToggle(c=>c.setValue(detection.onFocus).onChange(v=>detection.onFocus=v));
    new Setting(root).setName('Performance').setHeading();
    new Setting(root).setName('Keep screen awake in sync dashboard').setDesc('On by default. Keeps the screen on only while the OpenCloud Sync tab is active and Obsidian is in the foreground. Other tabs use the normal screen timeout.').addToggle(c=>c.setValue(draft.keepScreenAwake).onChange(v=>draft.keepScreenAwake=v));
    new Setting(root).setName('Upload delay').setDesc('Milliseconds after editing before syncing; minimum 200.').addText(c=>c.setValue(String(draft.debounceMs)).onChange(v=>draft.debounceMs=Number(v)));
    new Setting(root).setName('Concurrent transfers').setDesc('Maximum between 1 and 8. Automatically reduced after temporary server errors. Use 1 for a busy NAS.').addText(c=>c.setValue(String(draft.concurrency)).onChange(v=>draft.concurrency=Number(v)));
    new Setting(root).setName('Propagate note deletions').setDesc('Off by default. Applies to two-way rules only. Local deletions use WebDAV DELETE; OpenCloud manages retention. Remote note removals use Obsidian trash. Old synced folders are removed locally only when empty and confirmed absent from the NAS.').addToggle(c=>c.setValue(draft.syncDeletions).onChange(v=>draft.syncDeletions=v));
    new Setting(root).setName('Remote deletion limit').setDesc('Maximum missing NAS notes per sync before pausing synchronization. 0 = unlimited (default). Applies only when Propagate note deletions is enabled.').addText(c=>{
      c.inputEl.type='number';c.inputEl.min='0';c.inputEl.step='1';
      c.setValue(String(draft.remoteDeletionLimit??0)).onChange(v=>draft.remoteDeletionLimit=Number(v));
    });
    new Setting(root).addButton(c=>c.setButtonText('Save and reconnect').setCta().onClick(async()=>{
      try{await this.plugin.configure(draft);new Notice(this.plugin.progress.phase==='error'?this.plugin.progress.error:'OpenCloud Sync settings saved.');}catch(error){new Notice((error as Error).message);}
    }));
  }
}
