"""Real Obsidian desktop test. Requires requests and websocket-client.

Run from the repository root after npm run build. Uses an isolated app profile,
vault and remote folder. Reads ignored .env; never prints or exports its secrets.
"""
import base64
import atexit
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
from urllib.parse import quote
import requests
import websocket
from concurrent.futures import ThreadPoolExecutor

ROOT = Path(__file__).resolve().parent.parent
ENV = {}
for line in (ROOT/'.env').read_text().splitlines():
    if '=' in line and not line.strip().startswith('#'):
        key, value = line.split('=', 1)
        ENV[key] = json.loads(value) if value.startswith('"') else value.strip()
prefix = ENV['OPENCLOUD_TEST_PATH']
assert prefix.startswith('/OpenCloud-Sync-Development-Test')
run = 'obsidian-' + str(int(time.time()*1000))
remote_run = '.' + run
VAULT = ROOT/'test-vault'/run/'OpenCloud-Sync-Test'
PROFILE = ROOT/'test-profile'/run
PRIVATE = ROOT/'.private'
for directory in [VAULT, PROFILE, PRIVATE, ROOT/'artifacts', ROOT/'docs/images']:
    directory.mkdir(parents=True, exist_ok=True)
PRIVATE.chmod(0o700)
plugin = VAULT/'.obsidian/plugins/opencloud-sync'
plugin.mkdir(parents=True, exist_ok=True)
for name in ['main.js', 'manifest.json', 'styles.css']:
    shutil.copyfile(ROOT/name, plugin/name)
config = {'enabled': False, 'url': ENV['OPENCLOUD_URL'], 'spaceId': ENV['OPENCLOUD_SPACE_ID'],
          'username': ENV['OPENCLOUD_USERNAME'], 'secretName': 'opencloud-sync-development-test',
          'remotePath': prefix+'/'+remote_run, 'pollSeconds': 2, 'debounceMs': 600, 'concurrency': 4}
(plugin/'data.json').write_text(json.dumps(config))
(VAULT/'.obsidian/community-plugins.json').write_text('["opencloud-sync"]')
(PROFILE/'obsidian.json').write_text(json.dumps({'vaults': {'2468ace013579bdf': {'path': str(VAULT), 'ts': int(time.time()*1000), 'open': True}}}))
SESSION = requests.Session()
SESSION.auth = (ENV['OPENCLOUD_USERNAME'], ENV['OPENCLOUD_PASSWORD'])
SPACE = ENV['OPENCLOUD_URL'].rstrip('/')+'/remote.php/dav/spaces/'+quote(ENV['OPENCLOUD_SPACE_ID'], safe='')
REMOTE = SPACE+prefix+'/'+remote_run
for path in [prefix, prefix+'/'+remote_run]:
    response = SESSION.request('MKCOL', SPACE+path, timeout=30)
    assert response.status_code in (201, 405), response.status_code


def remote(method, path, data=None, headers=None):
    assert '..' not in path.split('/')
    return SESSION.request(method, REMOTE+'/'+quote(path, safe='/'), data=data, headers=headers, timeout=30)



def clean_remote_fixture():
    assert REMOTE.startswith(SPACE+prefix+'/.obsidian-')
    response = SESSION.request('DELETE', REMOTE, timeout=60)
    assert response.status_code in (204,404), 'Isolated fixture cleanup failed'
    print(json.dumps({'isolatedFixtureCleaned': True}), flush=True)
atexit.register(clean_remote_fixture)


def page():
    pages = requests.get('http://127.0.0.1:19223/json', timeout=2).json()
    return next(p for p in pages if p.get('url', '').startswith('app://') and 'OpenCloud-Sync-Test' in p.get('title', ''))


def evaluate(expression, timeout=120):
    owned = network_socket is None
    sock = network_socket if network_socket is not None else websocket.create_connection(page()['webSocketDebuggerUrl'], suppress_origin=True, timeout=timeout)
    try:
        expression = '(async()=>{if(app.vault.adapter.getBasePath()!=='+json.dumps(str(VAULT))+')throw Error("Wrong vault");return await ('+expression+')})()'
        sock.send(json.dumps({'id': 1, 'method': 'Runtime.evaluate', 'params': {'expression': expression, 'awaitPromise': True, 'returnByValue': True}}))
        while True:
            response = json.loads(sock.recv())
            if response.get('id') == 1:
                result = response['result']
                if result.get('exceptionDetails'):
                    # Exception descriptions never contain request headers or credentials.
                    raise RuntimeError(result['exceptionDetails'].get('exception', {}).get('description', 'JS error'))
                return result.get('result', {}).get('value')
    finally:
        if owned:
            sock.close()


read_observation_errors = 0
def wait_for(fn, seconds=40):
    global read_observation_errors
    deadline = time.monotonic()+seconds
    while time.monotonic() < deadline:
        try:
            if fn():
                return
        except (requests.ConnectionError, requests.Timeout):
            # These predicates only observe remote GETs; never replay a write
            # whose result is uncertain. Retain the observation-failure count.
            read_observation_errors += 1
        time.sleep(.15)
    status = evaluate('({progress:app.plugins.plugins["opencloud-sync"].progress,detection:app.plugins.plugins["opencloud-sync"].remoteDetection,conflicts:app.plugins.plugins["opencloud-sync"].engine?.state.conflicts,modalTitles:[...document.querySelectorAll(".modal-title")].map(el=>el.textContent)})')
    raise AssertionError('Timeout waiting for propagation: '+json.dumps(status))


def wait_badge(path, status):
    expression='(()=>{const row=[...document.querySelectorAll(".nav-file-title[data-path]")].find(el=>el.dataset.path==='+json.dumps(path)+');return row?.querySelector(".ocs-file-status")?.dataset.ocsStatus;})()'
    wait_for(lambda: evaluate(expression)==status)


network_socket = None
def set_network(offline):
    global network_socket
    if network_socket is None:
        network_socket = websocket.create_connection(page()['webSocketDebuggerUrl'], suppress_origin=True, timeout=10)
    sock = network_socket
    try:
        for ident, method, params in [(1,'Network.enable',{}),(2,'Network.emulateNetworkConditions',{'offline':offline,'latency':0,'downloadThroughput':-1,'uploadThroughput':-1}),(3,'Network.overrideNetworkState',{'offline':offline,'latency':0,'downloadThroughput':-1,'uploadThroughput':-1})]:
            sock.send(json.dumps({'id':ident,'method':method,'params':params}))
            while True:
                response=json.loads(sock.recv())
                if response.get('id')==ident:
                    assert not response.get('error'),response.get('error')
                    break
    finally:
        # CDP overrides disappear on detach; keep this session throughout the
        # outage so navigator.onLine and the browser events remain emulated.
        if not offline:
            sock.close()
            network_socket = None


def focus_test_window():
    sock = websocket.create_connection(page()['webSocketDebuggerUrl'], suppress_origin=True, timeout=5)
    try:
        sock.send(json.dumps({'id': 8, 'method': 'Page.bringToFront'}))
        while json.loads(sock.recv()).get('id') != 8:
            pass
        sock.send(json.dumps({'id': 9, 'method': 'Runtime.evaluate', 'params': {'expression': 'window.focus();window.dispatchEvent(new Event("focus"));', 'userGesture': True}}))
        while json.loads(sock.recv()).get('id') != 9:
            pass
    finally:
        sock.close()


def screenshot(name, width=None, measure=None):
    sock = websocket.create_connection(page()['webSocketDebuggerUrl'], suppress_origin=True, timeout=15)
    measurement = None
    try:
        if width:
            sock.send(json.dumps({'id': 2, 'method': 'Emulation.setDeviceMetricsOverride', 'params': {'width': width, 'height': 900, 'deviceScaleFactor': 1, 'mobile': False}}))
            while json.loads(sock.recv()).get('id') != 2:
                pass
        if width or measure:
            # Obsidian resizes its workspace asynchronously. Measure after the
            # resize/side-panel animation settles, in this same emulated session.
            expression='(async()=>{if(app.vault.adapter.getBasePath()!=='+json.dumps(str(VAULT))+')throw Error("Wrong vault");await new Promise(resolve=>setTimeout(resolve,500));return ('+(measure or 'null')+');})()'
            sock.send(json.dumps({'id': 4, 'method': 'Runtime.evaluate', 'params': {'expression': expression, 'awaitPromise': True, 'returnByValue': True}}))
            while True:
                result=json.loads(sock.recv())
                if result.get('id')==4:
                    assert not result['result'].get('exceptionDetails'),'Layout measurement failed'
                    measurement=result['result']['result'].get('value')
                    break
        sock.send(json.dumps({'id': 3, 'method': 'Page.captureScreenshot', 'params': {'format': 'png'}}))
        while True:
            result = json.loads(sock.recv())
            if result.get('id') == 3:
                (ROOT/'docs/images'/name).write_bytes(base64.b64decode(result['result']['data']))
                break
    finally:
        sock.close()
    return measurement


results = []
def record(name, elapsed=None, **values):
    result = {'name': name, **values}
    if elapsed is not None:
        result['elapsedMs'] = round(elapsed*1000)
    results.append(result)
    print(json.dumps(result), flush=True)
    report_name='obsidian-folder-reset-0.1.19.json' if os.environ.get('OCS_FOLDER_FIXTURE') else 'obsidian-hybrid.json' if os.environ.get('OCS_HYBRID_FIXTURE') else ('obsidian-attachments-'+json.loads((ROOT/'manifest.json').read_text())['version']+'.json') if os.environ.get('OCS_ATTACHMENT_FIXTURE') else 'obsidian-downloads.json' if os.environ.get('OCS_DOWNLOAD_FIXTURE') else 'obsidian-network.json' if os.environ.get('OCS_NETWORK_FIXTURE') else 'obsidian-moves.json' if os.environ.get('OCS_MOVE_FIXTURE') else 'obsidian-reset-local.json' if os.environ.get('OCS_RESET_LOCAL_FIXTURE') else 'obsidian-awake.json' if os.environ.get('OCS_AWAKE_ONLY') else 'obsidian-bulk-conflicts.json' if os.environ.get('OCS_BULK_CONFLICT_FIXTURE') else 'obsidian-desktop.json'
    (ROOT/'artifacts'/report_name).write_text(json.dumps({'platform': 'Obsidian 1.15.1, Linux desktop, real OpenCloud NAS', 'pluginVersion': json.loads((ROOT/'manifest.json').read_text())['version'], 'hybridFixture': bool(os.environ.get('OCS_HYBRID_FIXTURE')), 'bundleSha256': hashlib.sha256((plugin/'main.js').read_bytes()).hexdigest(), 'results': results, 'limitations': ['Android/iOS hardware not tested.', 'Screenshots of narrow desktop layout do not constitute mobile hardware testing.']+(['HTTP 500 fixture responses are deliberately injected; the intermittent NAS failure was not reproduced.'] if os.environ.get('OCS_SERVER_ERROR_FIXTURE') else [])+(['Screen wake-lock tab and lifecycle checks use a controlled browser API and foreground state; the real desktop API observation is recorded separately.'] if os.environ.get('OCS_AWAKE_FIXTURE') else [])+(['A single PROPFIND 403 is deliberately injected to verify partial bulk-resolution recovery.'] if os.environ.get('OCS_BULK_CONFLICT_FIXTURE') else [])+(['One GET 403, a hung metadata transport and a truncated cache are deliberately injected for local recovery checks.'] if os.environ.get('OCS_RESET_LOCAL_FIXTURE') else [])}, indent=2)+'\n')


discovery_fixture = bool(os.environ.get('OCS_DISCOVERY_FIXTURE'))
if discovery_fixture:
    def create_folder(i):
        assert remote('MKCOL', 'discovery-'+str(i)).status_code in (201,405)
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(create_folder, range(96)))
    assert remote('PUT','early.md',b'# Download before discovery completes\n').status_code in (201,204)

if os.environ.get('OCS_DOWNLOAD_FIXTURE'):
    def seed_download_fixture(i):
        folder='cold-import/Area '+str(i%8)
        for path in ['cold-import',folder]:
            assert remote('MKCOL',path).status_code in (201,405)
        body=('# Synthetic native download '+str(i)+'\n'+'Unicode áéíóú. '*200).encode()
        assert remote('PUT',folder+'/Note '+str(i)+'.md',body).status_code in (201,204)
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(seed_download_fixture,range(96)))

attachment_files={}
if os.environ.get('OCS_ATTACHMENT_FIXTURE'):
    attachment_extensions='png,jpg,jpeg,gif,webp,avif,svg,bmp,heic,heif,pdf,flac,m4a,mp3,ogg,wav,webm,3gp,mkv,mov,mp4,ogv,zip,csv,docx'.split(',')
    for folder in ['Attachment tests','Attachment tests/Files']:
        assert remote('MKCOL',folder).status_code in (201,405)
    lines=['---','cover: "[[Attachment tests/Files/frontmatter.svg]]"','---','# Native references']
    for index,extension in enumerate(attachment_extensions):
        path='Attachment tests/Files/Archivo á '+str(index)+'.'+extension
        attachment_files[path]=bytes([index+1])*(0 if index==0 else 137*(index+1))
        relative=quote(path.split('/',1)[1].split('/',1)[1],safe='/')
        style=index%6
        lines.append('![[%s]]'%path if style==0 else '[[%s|label]]'%path if style==1 else '[document](<Files/%s#page=2>)'%relative if style==2 else '![asset](Files/%s)'%relative if style==3 else '[document](/%s)'%quote(path,safe='/') if style==4 else '![[%s#page=1|preview]]'%path.split('/')[-1])
    attachment_files['Attachment tests/Files/frontmatter.svg']=b'<svg xmlns="http://www.w3.org/2000/svg"/>'
    attachment_files['Attachment tests/Files/definition.pdf']=b'PDF linked with a reference definition'
    lines.extend(['[paper][citation]','','[citation]: Files/definition.pdf','`[[Attachment tests/Files/not-referenced.png]]`','[external](https://external.invalid/private.pdf)'])
    for size in [10*1024**2-1,10*1024**2,10*1024**2+1]:
        path='Attachment tests/Files/boundary-'+str(size)+'.pdf'
        assert remote('PUT',path,bytes([77])*size).status_code in (201,204)
        lines.append('[[%s]]'%path)
        if size<=10*1024**2: attachment_files[path]=bytes([77])*size
    for kind in ['canvas-only.png','group-only.webp','text-card.pdf']:
        attachment_files['Attachment tests/Files/'+kind]=('Canvas fixture '+kind).encode()
    attachment_files['Canvas root image.png']=b'Correct root image'
    def seed_attachment(item):
        path,data=item
        if '/boundary-' in path: return
        assert remote('PUT',path,data).status_code in (201,204)
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(seed_attachment,attachment_files.items()))
    for path in ['Attachment tests/Files/not-referenced.png','Attachment tests/Files/blocked.zip','Attachment tests/Files/unused.pdf']:
        assert remote('PUT',path,b'excluded').status_code in (201,204)
    assert remote('PUT','Attachment tests/Canvas root image.png',b'Wrong nearby image').status_code in (201,204)
    assert remote('PUT','Attachment tests/notes.md','\n'.join(lines).encode()).status_code in (201,204)
    nodes=[{'id':'one','type':'file','file':'Attachment tests/Files/canvas-only.png','x':0,'y':0,'width':200,'height':100},{'id':'two','type':'group','background':'Attachment tests/Files/group-only.webp','x':200,'y':0,'width':200,'height':100},{'id':'three','type':'text','text':'[PDF](Files/text-card.pdf)','x':400,'y':0,'width':200,'height':100},{'id':'four','type':'file','file':'Canvas root image.png','x':600,'y':0,'width':200,'height':100}]
    assert remote('PUT','Attachment tests/Board.canvas',json.dumps({'nodes':nodes,'edges':[]}).encode()).status_code in (201,204)
    assert remote('PUT','Attachment tests/Table.base',b'views: []\n').status_code in (201,204)

log = (PRIVATE/'obsidian.log').open('a')
application = None if os.environ.get('OCS_REUSE_INSTANCE') else subprocess.Popen(['obsidian', '--user-data-dir='+str(PROFILE), '--remote-debugging-port=19223', '--remote-debugging-address=127.0.0.1'], stdout=log, stderr=log)
def close_test_application():
    if application and application.poll() is None:
        application.terminate()
        try:
            application.wait(timeout=10)
        except subprocess.TimeoutExpired:
            application.kill()
            application.wait(timeout=5)
atexit.register(close_test_application)
deadline = time.monotonic()+90
while True:
    try:
        if evaluate('!!app.plugins?.setEnable && !app.plugins.isEnabled()'):
            evaluate('(async()=>{await app.plugins.setEnable(true);return true;})()')
        if evaluate('!!app.plugins.plugins["opencloud-sync"]'):
            break
    except (requests.RequestException, StopIteration, websocket.WebSocketException):
        pass
    if time.monotonic()>deadline:
        raise RuntimeError('Obsidian test instance did not start.')
    time.sleep(.3)
# This is our newly created synthetic vault and our own reviewed plugin bundle.
# Dismiss its author-trust prompt so it cannot hide later confirmation dialogs.
focus_test_window()
evaluate('''(()=>{const modal=[...document.querySelectorAll('.modal')].find(m=>m.querySelector('.modal-title')?.textContent==='Do you trust the author of this vault?');if(modal){const button=[...modal.querySelectorAll('button')].find(b=>/trust/i.test(b.textContent)&&!/(don't|do not|not trust)/i.test(b.textContent));if(!button)throw Error('Own test-vault trust action not found');button.click();}return true;})()''')
secret_expression = 'app.secretStorage.setSecret("opencloud-sync-development-test",'+json.dumps(ENV['OPENCLOUD_PASSWORD'])+')'
evaluate(secret_expression)
evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,...'+json.dumps(config)+',enabled:true});await p.openStatus();return p.progress;})()')
assert evaluate('app.plugins.plugins["opencloud-sync"].progress.phase') != 'error'
record('startup', plugin_loaded=True)

if os.environ.get('OCS_DOWNLOAD_FIXTURE'):
    wait_for(lambda: len(list((VAULT/'cold-import').rglob('*.md')))==96 and evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'),seconds=120)
    assert evaluate('Object.keys(app.plugins.plugins["opencloud-sync"].engine.state.conflicts).length')==0
    record('cold_native_import',notes=96,pending=0,conflicts=0)
    evaluate('''(()=>{const c=app.plugins.plugins['opencloud-sync'].engine.client;const original=c.transport.bind(c);window.__downloadObservations=[];c.transport=async request=>{const response=await original(request);if(request.method==='GET')window.__downloadObservations.push({identity:request.headers['Accept-Encoding']==='identity',fresh:request.headers['Cache-Control']==='no-cache, no-transform',strong:response.headers.etag===request.headers['If-Match'],status:response.status});return response;};return true;})()''')
    assert remote('PUT','cold-import/Area 0/Note 0.md',b'Native download update\n').status_code in (201,204)
    wait_for(lambda: (VAULT/'cold-import/Area 0/Note 0.md').read_text()=='Native download update\n')
    observations=evaluate('window.__downloadObservations')
    assert observations and all(item=={'identity':True,'fresh':True,'strong':True,'status':200} for item in observations),observations
    record('native_request_url_preserves_download_headers_and_strong_validator',passed=True,observed_gets=len(observations))

if discovery_fixture:
    wait_for(lambda: (VAULT/'early.md').exists())
    before=evaluate('({pending:app.plugins.plugins["opencloud-sync"].progress.foldersPending,complete:app.plugins.plugins["opencloud-sync"].progress.scanComplete})')
    assert before['pending']>0 and not before['complete'], before
    screenshot('dashboard-discovery.png',1200)
    pause_start=time.monotonic()
    evaluate('(()=>{window.__pausedEngine=app.plugins.plugins["opencloud-sync"].engine;document.querySelectorAll(".ocs-actions button")[1].click();return true;})()')
    wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="paused"'))
    count=evaluate('window.__pausedEngine.client.requests')
    time.sleep(.4)
    assert evaluate('window.__pausedEngine.client.requests')==count
    checkpoint=evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];return JSON.parse(await app.vault.adapter.read(p.statePath)).discovery.pending.length;})()')
    assert checkpoint>0
    record('pause_during_discovery',time.monotonic()-pause_start,requests_stopped=True,pending_folders=checkpoint)
    evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].toggle();return true;})()')
    wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'),seconds=90)
    record('resume_discovery_from_saved_checkpoint',passed=True)

if os.environ.get('OCS_AWAKE_ONLY'):
    evaluate('(async()=>{await app.vault.create("local-note.md","Awake test note\\n");return true;})()')
    wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
else:
    # Observe traffic without recording headers, URLs, or file contents.
    evaluate('''(()=>{const c=app.plugins.plugins['opencloud-sync'].engine.client;window.__ocsCalls=[];const original=c.request;c.request=async function(method,path,...rest){window.__ocsCalls.push({method,path});return original.call(this,method,path,...rest);};return true;})()''')

    start=time.monotonic()
    evaluate('(async()=>{await app.vault.create("local-note.md","# Local note\\nFirst version.\\n");return true;})()')
    wait_for(lambda: remote('GET','local-note.md').content==b'# Local note\nFirst version.\n')
    record('automatic_new_md_upload',time.monotonic()-start)
    start=time.monotonic()
    evaluate('(async()=>{await app.vault.modify(app.vault.getAbstractFileByPath("local-note.md"),"# Local note\\nEdited in Obsidian.\\n");return true;})()')
    wait_for(lambda: remote('GET','local-note.md').content==b'# Local note\nEdited in Obsidian.\n')
    record('automatic_md_edit_upload',time.monotonic()-start)

    start=time.monotonic()
    assert remote('PUT','local-note.md',b'# Local note\nEdited on NAS.\n').status_code in (201,204)
    wait_for(lambda: (VAULT/'local-note.md').read_bytes()==b'# Local note\nEdited on NAS.\n')
    record('automatic_md_edit_download',time.monotonic()-start)

    start=time.monotonic()
    evaluate('(async()=>{await app.vault.create("local-text.txt","Local TXT.\\n");return true;})()')
    wait_for(lambda: remote('GET','local-text.txt').content==b'Local TXT.\n')
    record('automatic_txt_upload',time.monotonic()-start)
    start=time.monotonic()
    assert remote('PUT','remote-text.txt',b'NAS TXT.\n').status_code in (201,204)
    wait_for(lambda: (VAULT/'remote-text.txt').exists() and (VAULT/'remote-text.txt').read_bytes()==b'NAS TXT.\n')
    record('automatic_txt_download',time.monotonic()-start)

    png=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=')
    start=time.monotonic()
    evaluate('(async()=>{await app.vault.createBinary("pasted.png",Uint8Array.from(atob('+json.dumps(base64.b64encode(png).decode())+'),c=>c.charCodeAt(0)).buffer);await app.vault.create("image-note.md","# Image\\n![[pasted.png]]\\n");return true;})()')
    wait_for(lambda: remote('GET','pasted.png').content==png)
    record('automatic_embedded_image_upload',time.monotonic()-start)
    assert remote('PUT','nas-only.png',png).status_code in (201,204)
    assert remote('PUT','nas-only.pdf',b'ignored PDF').status_code in (201,204)
    assert remote('PUT','signal.txt',b'filter cycle completed').status_code in (201,204)
    wait_for(lambda: (VAULT/'signal.txt').exists())
    assert not (VAULT/'nas-only.png').exists()
    assert not (VAULT/'nas-only.pdf').exists()
    assert not evaluate('window.__ocsCalls.some(c=>c.method==="GET"&&["nas-only.png","nas-only.pdf"].includes(c.path))')
    record('nas_images_and_other_files_not_downloaded',passed=True)

    # Establish a simultaneous edit before the 600 ms local debounce expires.
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'),seconds=180 if os.environ.get('OCS_ATTACHMENT_FIXTURE') else 40)
    evaluate('(async()=>{await app.vault.modify(app.vault.getAbstractFileByPath("local-note.md"),"LOCAL CONFLICT\\n");return true;})()')
    assert remote('PUT','local-note.md',b'REMOTE CONFLICT\n').status_code in (201,204)
    wait_for(lambda: evaluate('!!app.plugins.plugins["opencloud-sync"].engine.state.conflicts["local-note.md"]'))
    assert (VAULT/'local-note.md').read_bytes()==b'LOCAL CONFLICT\n'
    conflict=evaluate('app.plugins.plugins["opencloud-sync"].engine.state.conflicts["local-note.md"]')
    assert (VAULT/conflict['copyPath']).read_bytes()==b'REMOTE CONFLICT\n'
    record('automatic_conflict_preserves_both_versions',passed=True)
    if os.environ.get('OCS_FILE_STATUS_FIXTURE'):
        wait_badge('local-note.md','conflict')
        record('explorer_conflict_icon',passed=True)
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
    evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].engine.resolve("local-note.md","local");return true;})()')
    wait_for(lambda: remote('GET','local-note.md').content==b'LOCAL CONFLICT\n')
    record('visual_conflict_resolution_engine',passed=True)
    assert not (VAULT/conflict['copyPath']).exists()
    assert not (VAULT/'OpenCloud sync conflicts').exists()
    record('resolved_conflict_copy_and_empty_root_removed',passed=True)
    if os.environ.get('OCS_FILE_STATUS_FIXTURE'):
        wait_badge('local-note.md','synced')
        record('explorer_resolution_restores_synchronized_icon',passed=True)

    if os.environ.get('OCS_BULK_CONFLICT_FIXTURE'):
        def click_bulk(choice):
            wait_for(lambda: evaluate('(()=>{const button=document.querySelector("[data-conflict-choice='+choice+']");if(!button||button.disabled)return false;button.click();return true;})()'))

        def seed_conflicts(folder,count):
            evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,enabled:false});return true;})()')
            assert remote('MKCOL',folder).status_code==201
            def put_conflict(i):
                assert remote('PUT',folder+'/note-'+str(i)+'.md',('REMOTE '+str(i)+'\n').encode()).status_code in (201,204)
            with ThreadPoolExecutor(max_workers=4) as pool:
                list(pool.map(put_conflict,range(count)))
            evaluate('(async()=>{const folder='+json.dumps(folder)+';await app.vault.createFolder(folder);for(let i=0;i<'+str(count)+';i++)await app.vault.create(folder+"/note-"+i+".md","LOCAL "+i+"\\n");const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,enabled:true});await p.openStatus();return true;})()')
            wait_for(lambda: evaluate('Object.keys(app.plugins.plugins["opencloud-sync"].engine.state.conflicts).length')==count,seconds=180)
            wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'),seconds=180)
            wait_for(lambda: evaluate('!!document.querySelector("[data-conflict-choice=remote]")'))
            wait_for(lambda: evaluate('document.querySelector("[data-conflict-choice=local]")?.disabled===false'))

        seed_conflicts('bulk-remote',60)
        assert evaluate('document.querySelectorAll(".ocs-conflict").length')==50
        evaluate('document.querySelector(".ocs-conflict-actions").scrollIntoView({block:"start"})')
        screenshot('dashboard-bulk-conflicts-desktop.png',1200)
        evaluate('(()=>{app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse();return true;})()')
        geometry=screenshot('dashboard-bulk-conflicts-narrow.png',390,'''(()=>{const panel=document.querySelector('.opencloud-sync-panel');return {viewportWidth:innerWidth,overflow:panel.scrollWidth>panel.clientWidth,buttons:[...panel.querySelectorAll('.ocs-conflict-actions button')].map(b=>({height:b.getBoundingClientRect().height,width:b.getBoundingClientRect().width}))};})()''')
        assert geometry['viewportWidth']==390 and not geometry['overflow'] and all(b['height']>=44 and b['width']>60 for b in geometry['buttons']),geometry
        evaluate('(()=>{app.workspace.leftSplit.expand();return true;})()')
        start=time.monotonic()
        click_bulk('remote')
        wait_for(lambda: evaluate('!!app.plugins.plugins["opencloud-sync"].engine.bulkResolution?.active'))
        wait_for(lambda: evaluate('[...document.querySelectorAll(".ocs-conflict-actions button")].every(b=>b.disabled)'))
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution?.active===false'),seconds=180)
        result=evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution')
        assert result['resolved']==60 and result['failed']==0 and result['total']==60,result
        for i in range(60):assert (VAULT/'bulk-remote'/('note-'+str(i)+'.md')).read_bytes()==('REMOTE '+str(i)+'\n').encode()
        assert not (VAULT/'OpenCloud sync conflicts').exists()
        record('use_all_remote_button_resolves_all_60_conflicts_beyond_the_50_visible_rows',time.monotonic()-start,passed=True,layout=geometry)

        seed_conflicts('bulk-local',12)
        evaluate('''(()=>{const c=app.plugins.plugins['opencloud-sync'].engine.client;const original=c.transport.bind(c);window.__denyBulkConflict=true;c.transport=async request=>window.__denyBulkConflict&&request.method==='PROPFIND'&&request.url.endsWith('/bulk-local/note-0.md')?{status:403,headers:{},data:new ArrayBuffer(0)}:original(request);return true;})()''')
        click_bulk('local')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution?.active===false'),seconds=180)
        result=evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution')
        assert result['resolved']==11 and result['failed']==1,result
        assert evaluate('Object.keys(app.plugins.plugins["opencloud-sync"].engine.state.conflicts)')==['bulk-local/note-0.md']
        wait_for(lambda: evaluate('document.querySelector(".ocs-bulk-status")?.textContent.includes("HTTP 403")'))
        copy=evaluate('app.plugins.plugins["opencloud-sync"].engine.state.conflicts["bulk-local/note-0.md"].copyPath')
        assert (VAULT/copy).exists()
        for i in range(1,12):assert remote('GET','bulk-local/note-'+str(i)+'.md').content==('LOCAL '+str(i)+'\n').encode()
        record('use_all_local_button_uploads_healthy_notes_and_preserves_denied_conflict_with_visible_error',passed=True,resolved=11,failed=1,injected_response=True)
        wait_for(lambda: evaluate('document.querySelector("[data-conflict-choice=local]")?.disabled===false'))
        evaluate('window.__denyBulkConflict=false');click_bulk('local')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution?.active===false'),seconds=180)
        assert remote('GET','bulk-local/note-0.md').content==b'LOCAL 0\n'
        assert not (VAULT/'OpenCloud sync conflicts').exists()
        assert evaluate('Object.keys(app.plugins.plugins["opencloud-sync"].engine.state.conflicts).length')==0
        record('bulk_local_retry_resolves_remaining_conflict_and_removes_empty_conflict_folder',passed=True)

        seed_conflicts('bulk-stale',12)
        for i in range(12):assert remote('PUT','bulk-stale/note-'+str(i)+'.md',('LATEST '+str(i)+'\n').encode()).status_code in (201,204)
        click_bulk('remote')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution?.active===false'),seconds=180)
        result=evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution')
        assert result['failed']==12 and result['resolved']==0,result
        assert all((VAULT/'bulk-stale'/('note-'+str(i)+'.md')).read_bytes()==('LOCAL '+str(i)+'\n').encode() for i in range(12))
        click_bulk('remote')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution?.active===false'),seconds=180)
        result=evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution')
        assert result['resolved']==12 and result['failed']==0,result
        assert all((VAULT/'bulk-stale'/('note-'+str(i)+'.md')).read_bytes()==('LATEST '+str(i)+'\n').encode() for i in range(12))
        record('stale_remote_conflicts_refresh_automatically_then_resolve_on_next_bulk_choice',passed=True,conflicts=12)
        seed_conflicts('bulk-refresh',12)
        for i in range(12):assert remote('PUT','bulk-refresh/note-'+str(i)+'.md',('REFRESHED '+str(i)+'\n').encode()).status_code in (201,204)
        evaluate('''(()=>{window.__refreshCalls=[];const c=app.plugins.plugins['opencloud-sync'].engine.client,original=c.request.bind(c);c.request=(method,path,...rest)=>{if(app.plugins.plugins['opencloud-sync'].engine.bulkResolution?.active&&app.plugins.plugins['opencloud-sync'].engine.bulkResolution.choice==='refresh')window.__refreshCalls.push({method,path,depth:rest[0]?.Depth});return original(method,path,...rest);};return true;})()''')
        # Reproduce the render/poll race: the button is still enabled while a
        # check has just started. The UI action must wait rather than vanish.
        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running&&document.querySelector("[data-conflict-choice=refresh]")?.disabled===false'))
        evaluate('''(()=>{const p=app.plugins.plugins['opencloud-sync'],tree=p.engine.tree,scan=tree.scan.bind(tree);let release;const gate=new Promise(r=>release=r);tree.scan=async(...args)=>{await gate;tree.scan=scan;return scan(...args);};void p.syncNow();document.querySelector('[data-conflict-choice=refresh]').click();setTimeout(release,100);return true;})()''')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution?.active===false'),seconds=180)
        result=evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution')
        assert result['resolved']==12 and result['failed']==0 and result['choice']=='refresh',result
        refresh_calls=evaluate('window.__refreshCalls')
        assert len(refresh_calls)==24 and all(c.get('depth')!='1' and c['method'] in ['GET','PROPFIND'] for c in refresh_calls),refresh_calls
        assert all((VAULT/'bulk-refresh'/('note-'+str(i)+'.md')).read_bytes()==('LOCAL '+str(i)+'\n').encode() for i in range(12))
        click_bulk('remote')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution?.active===false'),seconds=180)
        result=evaluate('app.plugins.plugins["opencloud-sync"].engine.bulkResolution')
        assert result['resolved']==12 and result['failed']==0,result
        record('refresh_all_button_updates_conflicts_without_full_tree_discovery_then_resolves',passed=True,conflicts=12)

    if os.environ.get('OCS_NOTICE_FIXTURE'):
        def inject_notice_error(path,status):
            evaluate('''(()=>{const p=app.plugins.plugins['opencloud-sync'];const c=p.engine.client;const original=c.transport.bind(c);window.__noticeFailurePath='''+json.dumps(path)+''';window.__noticeFailureStatus='''+str(status)+''';c.transport=async request=>window.__noticeFailurePath&&request.method==='GET'&&request.url.endsWith('/'+window.__noticeFailurePath)?{status:window.__noticeFailureStatus,headers:{},data:new ArrayBuffer(0)}:original(request);return true;})()''')

        def note_tab():
            evaluate('''(async()=>{const leaf=app.workspace.getLeaf('tab');await leaf.openFile(app.vault.getAbstractFileByPath('local-note.md'));app.workspace.setActiveLeaf(leaf,{focus:true});return true;})()''')
            wait_for(lambda: evaluate('app.workspace.activeLeaf.view.getViewType()==="markdown"'))

        def toggle_notice_setting():
            evaluate('(()=>{app.plugins.plugins["opencloud-sync"].openSettings();return true;})()')
            wait_for(lambda: evaluate('[...app.setting.activeTab.containerEl.querySelectorAll(".setting-item-name")].some(r=>r.textContent==="Sync failure notifications")'))
            evaluate('''(()=>{const root=app.setting.activeTab.containerEl;const row=[...root.querySelectorAll('.setting-item')].find(r=>r.querySelector('.setting-item-name')?.textContent==='Sync failure notifications');row.querySelector('.checkbox-container').click();[...root.querySelectorAll('button')].find(b=>b.textContent==='Save and reconnect').click();return true;})()''')
            wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
            evaluate('(()=>{app.setting.close();return true;})()')

        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
        evaluate('''(()=>{const p=app.plugins.plugins['opencloud-sync'];window.__originalAlertClock=p.failureAlerts.now;window.__noticeNow=0;p.failureAlerts.now=()=>window.__noticeNow;return true;})()''')
        note_tab();inject_notice_error('notice-error.txt',403)
        assert remote('PUT','notice-error.txt',b'Notice error fixture\n').status_code in (201,204)
        wait_for(lambda: evaluate('!!document.querySelector(".ocs-sync-notice .ocs-notice-open")'))
        assert evaluate('app.workspace.activeLeaf.view.getViewType()')=='markdown'
        assert evaluate('document.querySelector(".ocs-sync-notice").textContent.includes("HTTP 403")')
        screenshot('sync-failure-notice.png',1200)
        for i in range(3):evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].syncNow();return true;})()')
        assert evaluate('document.querySelectorAll(".ocs-sync-notice").length')==1
        record('sync_failure_notice_appears_over_note_without_changing_tabs_and_does_not_repeat_per_retry',passed=True,injected_response=True)
        evaluate('document.querySelector(".ocs-notice-open").click()')
        wait_for(lambda: evaluate('app.workspace.activeLeaf.view.getViewType()==="opencloud-sync-status"'))
        wait_for(lambda: evaluate('!document.querySelector(".ocs-sync-notice")'))
        evaluate('(async()=>{window.__noticeNow=300001;await app.plugins.plugins["opencloud-sync"].syncNow();return true;})()')
        assert not evaluate('!!document.querySelector(".ocs-sync-notice")')
        record('notice_action_opens_dashboard_and_active_dashboard_suppresses_duplicate_popups',passed=True)
        toggle_notice_setting()
        assert not evaluate('app.plugins.plugins["opencloud-sync"].settings.notifySyncFailures')
        assert not evaluate('(async()=> (await app.plugins.plugins["opencloud-sync"].loadData()).notifySyncFailures)()')
        note_tab();inject_notice_error('notice-muted.txt',403)
        assert remote('PUT','notice-muted.txt',b'Muted notice fixture\n').status_code in (201,204)
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="error"'))
        assert not evaluate('!!document.querySelector(".ocs-sync-notice")')
        record('settings_switch_persists_and_mutes_failure_notices',passed=True)
        toggle_notice_setting()
        assert evaluate('app.plugins.plugins["opencloud-sync"].settings.notifySyncFailures')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
        evaluate('window.__noticeNow=500000');note_tab();inject_notice_error('notice-stalled.txt',412)
        assert remote('PUT','notice-stalled.txt',b'Stalled notice fixture\n').status_code in (201,204)
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="retrying"'))
        assert not evaluate('!!document.querySelector(".ocs-sync-notice")')
        evaluate('(async()=>{window.__noticeNow=559999;await app.plugins.plugins["opencloud-sync"].syncNow();return true;})()')
        assert not evaluate('!!document.querySelector(".ocs-sync-notice")')
        evaluate('(async()=>{window.__noticeNow=560001;await app.plugins.plugins["opencloud-sync"].syncNow();return true;})()')
        wait_for(lambda: evaluate('document.querySelector(".ocs-sync-notice")?.textContent.includes("waiting to sync")'))
        start=time.monotonic();wait_for(lambda: evaluate('!document.querySelector(".ocs-sync-notice")'),seconds=12)
        record('stalled_retry_notice_uses_one_minute_without_progress_and_dismisses_automatically',time.monotonic()-start,passed=True,controlled_notice_clock=True)
        evaluate('''(async()=>{const p=app.plugins.plugins['opencloud-sync'];window.__noticeFailurePath='';p.failureAlerts.now=window.__originalAlertClock;await p.syncNow();await p.openStatus();return true;})()''')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))

    if os.environ.get('OCS_DELETE_FIXTURE'):
        evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,syncDeletions:true});return true;})()')
        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
        evaluate('''(()=>{const c=app.plugins.plugins['opencloud-sync'].engine.client;window.__deleteCalls=[];const original=c.request;c.request=async function(method,path,...rest){window.__deleteCalls.push({method,path});return original.call(this,method,path,...rest);};return true;})()''')
        evaluate('(async()=>{await app.vault.create("delete-test.md","DELETE fixture\\n");return true;})()')
        wait_for(lambda: remote('GET','delete-test.md').content==b'DELETE fixture\n')
        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
        deletion_start=time.monotonic()
        evaluate('(async()=>{await app.fileManager.trashFile(app.vault.getAbstractFileByPath("delete-test.md"));return true;})()')
        wait_for(lambda: remote('GET','delete-test.md').status_code==404)
        assert evaluate('window.__deleteCalls.some(c=>c.method==="DELETE"&&c.path==="delete-test.md")')
        assert not evaluate('window.__deleteCalls.some(c=>c.method==="MOVE"&&c.path==="delete-test.md")')
        assert remote('PROPFIND','.opencloud-sync/trash').status_code==404
        record('obsidian_deletion_sends_normal_webdav_delete',time.monotonic()-deletion_start,plugin_trash_copy=False,opencloud_manages_retention=True)
        evaluate('(async()=>{await app.vault.create("remote-delete-test.txt","Remote DELETE fixture\\n");return true;})()')
        wait_for(lambda: remote('GET','remote-delete-test.txt').content==b'Remote DELETE fixture\n')
        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
        assert remote('DELETE','remote-delete-test.txt').status_code==204
        wait_for(lambda: not (VAULT/'remote-delete-test.txt').exists())
        record('nas_deletion_propagates_to_obsidian_trash',passed=True)

    if os.environ.get('OCS_MOVE_FIXTURE'):
        evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,enabled:false,syncDeletions:true});return true;})()')
        move_paths=['move-source/Área '+str(i%12)+'/Proyecto/2026/Notas/Nota '+str(i)+('.txt' if i%5==0 else '.md') for i in range(120)]
        for depth in range(1,7):
            level=sorted({'/'.join(path.split('/')[:depth]) for path in move_paths if len(path.split('/'))>depth})
            with ThreadPoolExecutor(max_workers=4) as pool:
                assert all(code in (201,405) for code in pool.map(lambda path:remote('MKCOL',path).status_code,level))
        with ThreadPoolExecutor(max_workers=4) as pool:
            assert all(code in (201,204) for code in pool.map(lambda path:remote('PUT',path,('Synthetic '+path+'\n').encode()).status_code,move_paths))
        evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,enabled:true});return true;})()')
        wait_for(lambda: all((VAULT/path).is_file() for path in move_paths),seconds=120)
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
        evaluate('''(()=>{window.__movePaths='''+json.dumps(move_paths)+''';window.__moveRefs=window.__movePaths.map(path=>app.vault.getAbstractFileByPath(path));const c=app.plugins.plugins['opencloud-sync'].engine.client,original=c.request;window.__moveGets=0;c.request=function(method,path,...rest){if(method==='GET'&&path.startsWith('move-'))window.__moveGets++;return original.call(this,method,path,...rest);};return true;})()''')
        start=time.monotonic()
        assert remote('MOVE','move-source',headers={'Destination':REMOTE+'/move-target','Overwrite':'F'}).status_code in (201,204)
        wait_for(lambda: not (VAULT/'move-source').exists() and all((VAULT/path.replace('move-source/','move-target/')).is_file() for path in move_paths),seconds=120)
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
        assert evaluate('window.__moveGets')==0
        assert evaluate('window.__movePaths.every((path,i)=>app.vault.getAbstractFileByPath(path.replace("move-source/","move-target/"))===window.__moveRefs[i])')
        record('nas_move_of_120_nested_notes_preserves_obsidian_file_objects_without_gets',time.monotonic()-start,notes=120,folderDepth=5,downloads=0,passed=True)
        set_network(True)
        wait_for(lambda: evaluate('navigator.onLine===false&&!app.plugins.plugins["opencloud-sync"].engine.running'))
        edited=move_paths[0].replace('move-source/','move-target/')
        other=move_paths[1].replace('move-source/','move-target/')
        evaluate('(async()=>{await app.vault.modify(app.vault.getAbstractFileByPath('+json.dumps(edited)+'),"Offline edit follows moved identity\\n");await app.plugins.plugins["opencloud-sync"].writeQueue;return true;})()')
        assert remote('PUT',other,b'NAS edit before second move\n').status_code in (201,204)
        if os.environ.get('OCS_NETWORK_FIXTURE'):
            deleted=move_paths[2].replace('move-source/','move-target/')
            deleted_conflict=move_paths[3].replace('move-source/','move-target/')
            evaluate('(async()=>{for(const path of '+json.dumps([deleted,deleted_conflict])+'){await app.fileManager.trashFile(app.vault.getAbstractFileByPath(path));}await app.plugins.plugins["opencloud-sync"].writeQueue;return true;})()')
            assert remote('PUT',deleted_conflict,b'NAS edit against offline deletion\n').status_code in (201,204)
        assert remote('MOVE','move-target',headers={'Destination':REMOTE+'/move-final','Overwrite':'F'}).status_code in (201,204)
        evaluate('(async()=>{await app.plugins.disablePlugin("opencloud-sync");await app.plugins.enablePlugin("opencloud-sync");return true;})()')
        wait_for(lambda: evaluate('!!app.plugins.plugins["opencloud-sync"].engine'))
        assert evaluate('app.plugins.plugins["opencloud-sync"].engine.client.requests')==0
        start=time.monotonic();set_network(False)
        final=edited.replace('move-target/','move-final/')
        wait_for(lambda: remote('GET',final).content==b'Offline edit follows moved identity\n',seconds=120)
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
        assert not (VAULT/'move-target').exists()
        assert remote('PROPFIND','move-target',headers={'Depth':'0'}).status_code==404
        assert (VAULT/other.replace('move-target/','move-final/')).read_bytes()==b'NAS edit before second move\n'
        if os.environ.get('OCS_NETWORK_FIXTURE'):
            final_deleted=deleted.replace('move-target/','move-final/')
            final_conflict=deleted_conflict.replace('move-target/','move-final/')
            assert remote('GET',final_deleted).status_code==404
            assert not (VAULT/final_deleted).exists()
            wait_for(lambda:evaluate('!!app.plugins.plugins["opencloud-sync"].engine.state.conflicts['+json.dumps(final_conflict)+']'))
            evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].openStatus();return true;})()')
            wait_for(lambda:evaluate('!!document.querySelector(".ocs-conflict")'))
            assert evaluate('document.querySelector(".ocs-conflict").textContent.includes("This device deleted")')
            evaluate('(()=>{const row=[...document.querySelectorAll(".ocs-conflict")].find(row=>row.querySelector("strong").textContent==='+json.dumps(final_conflict)+');[...row.querySelectorAll("button")].find(button=>button.textContent==="Use local").click();return true;})()')
            wait_for(lambda:remote('GET',final_conflict).status_code==404)
            wait_for(lambda:evaluate('Object.keys(app.plugins.plugins["opencloud-sync"].engine.state.conflicts).length===0'))
            record('offline_deletion_follows_moved_note_and_use_local_applies_conflicting_deletion',passed=True)
        assert evaluate('Object.keys(app.plugins.plugins["opencloud-sync"].engine.state.conflicts).length')==0
        record('offline_edit_follows_second_nas_move_after_plugin_reload_without_recreating_old_folder',time.monotonic()-start,passed=True)

    if os.environ.get('OCS_FOLDER_FIXTURE'):
        evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,syncDeletions:true});return true;})()')
        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
        for path in ['folder-old','folder-old/nested']:
            assert remote('MKCOL',path).status_code==201
        assert remote('PUT','folder-old/nested/note.md',b'Moved folder note\n').status_code in (201,204)
        wait_for(lambda: (VAULT/'folder-old/nested/note.md').exists())
        start=time.monotonic()
        assert remote('MOVE','folder-old',headers={'Destination':REMOTE+'/folder-new','Overwrite':'F'}).status_code in (201,204)
        wait_for(lambda: (VAULT/'folder-new/nested/note.md').exists() and not (VAULT/'folder-old').exists())
        wait_for(lambda: evaluate('!app.vault.getAbstractFileByPath("folder-old")'))
        assert (VAULT/'folder-new/nested/note.md').read_bytes()==b'Moved folder note\n'
        record('nas_folder_move_removes_old_empty_local_ancestors_and_explorer_rows',time.monotonic()-start,passed=True)
        assert remote('MKCOL','folder-keep').status_code==201
        assert remote('PUT','folder-keep/note.txt',b'Keep local attachment\n').status_code in (201,204)
        wait_for(lambda: (VAULT/'folder-keep/note.txt').exists())
        evaluate('(async()=>{await app.vault.adapter.write("folder-keep/.hidden","hidden fixture");return true;})()')
        assert remote('DELETE','folder-keep').status_code==204
        wait_for(lambda: not (VAULT/'folder-keep/note.txt').exists())
        assert (VAULT/'folder-keep/.hidden').read_text()=='hidden fixture'
        record('nas_folder_deletion_preserves_hidden_local_contents',passed=True)
        assert remote('MKCOL','retained-empty').status_code==201
        assert remote('PUT','retained-empty/note.txt',b'Note only deletion\n').status_code in (201,204)
        wait_for(lambda: (VAULT/'retained-empty/note.txt').exists())
        assert remote('DELETE','retained-empty/note.txt').status_code==204
        wait_for(lambda: not (VAULT/'retained-empty/note.txt').exists())
        assert (VAULT/'retained-empty').is_dir()
        assert remote('DELETE','retained-empty').status_code==204
        wait_for(lambda: not (VAULT/'retained-empty').exists())
        record('empty_local_folder_retained_until_it_is_removed_from_nas',passed=True)
        for path in ['offline-parent','offline-parent/deep','offline-parent/deep/nested']:
            assert remote('MKCOL',path).status_code==201
        assert remote('PUT','offline-parent/deep/nested/original.md',b'Original note\n').status_code in (201,204)
        wait_for(lambda: (VAULT/'offline-parent/deep/nested/original.md').exists())
        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
        set_network(True)
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="error"'))
        evaluate('(async()=>{await app.vault.create("offline-parent/deep/nested/new.md","Offline pending upload\\n");return true;})()')
        assert remote('MOVE','offline-parent',headers={'Destination':REMOTE+'/offline-moved','Overwrite':'F'}).status_code in (201,204)
        start=time.monotonic();set_network(False)
        wait_for(lambda: remote('GET','offline-parent/deep/nested/new.md').content==b'Offline pending upload\n')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
        assert not (VAULT/'offline-parent/deep/nested/original.md').exists()
        assert (VAULT/'offline-moved/deep/nested/original.md').read_bytes()==b'Original note\n'
        record('offline_nested_upload_recovers_after_nas_ancestor_move_without_retry_loop',time.monotonic()-start,passed=True)

    if os.environ.get('OCS_BULK_DELETE_FIXTURE'):
        assert evaluate('app.plugins.plugins["opencloud-sync"].settings.remoteDeletionLimit')==0
        paths=['bulk-note-'+str(i)+'.txt' for i in range(12)]
        def put_bulk(path):
            assert remote('PUT',path,b'Bulk deletion fixture\n').status_code in (201,204)
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(put_bulk,paths))
        wait_for(lambda: all((VAULT/path).exists() for path in paths))
        # Suspend the test plugin so the next scan sees the entire deletion batch.
        evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,enabled:false,syncDeletions:true,remoteDeletionLimit:5});return true;})()')
        def delete_bulk(path):
            assert remote('DELETE',path).status_code==204
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(delete_bulk,paths))
        evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,enabled:true});return true;})()')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="error"'))
        assert 'Remote deletion limit (5)' in evaluate('app.plugins.plugins["opencloud-sync"].progress.error')
        assert all((VAULT/path).exists() for path in paths)
        record('configured_bulk_deletion_limit_preserves_notes',passed=True,missing_notes=12,limit=5)
        # Reject invalid settings without replacing the running engine.
        assert evaluate('''(async()=>{const p=app.plugins.plugins['opencloud-sync'];const engine=p.engine;for(const limit of [-1,1.5,Infinity,NaN]){try{await p.configure({...p.settings,remoteDeletionLimit:limit});return false;}catch{if(p.engine!==engine||p.settings.remoteDeletionLimit!==5)return false;}}return true;})()''')
        record('invalid_bulk_deletion_limits_rejected',passed=True)
        evaluate('(()=>{app.plugins.plugins["opencloud-sync"].openSettings();return true;})()')
        # Change the actual settings control and save through its button.
        wait_for(lambda: evaluate('[...app.setting.activeTab.containerEl.querySelectorAll(".setting-item-name")].some(el=>el.textContent==="Remote deletion limit")'))
        evaluate('''(()=>{const rows=[...app.setting.activeTab.containerEl.querySelectorAll('.setting-item')];const row=rows.find(r=>r.querySelector('.setting-item-name')?.textContent==='Remote deletion limit');if(!row)throw Error('Missing deletion limit setting');const input=row.querySelector('input');if(input.value!=='5')throw Error('Unexpected deletion limit');input.value='0';input.dispatchEvent(new input.ownerDocument.defaultView.Event('input',{bubbles:true}));const save=rows.flatMap(r=>[...r.querySelectorAll('button')]).find(b=>b.textContent==='Save and reconnect');if(!save)throw Error('Missing save button');save.click();return true;})()''')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].settings.remoteDeletionLimit===0'))
        wait_for(lambda: all(not (VAULT/path).exists() for path in paths))
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
        assert evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];return (await p.loadData()).remoteDeletionLimit;})()')==0
        record('settings_ui_disables_limit_and_resumes_all_pending_deletions',passed=True,deleted_notes=12)
        evaluate('(()=>{app.setting.close();return true;})()')
        evaluate('(async()=>{await app.vault.create("after-bulk.md","Still synchronizing\\n");return true;})()')
        wait_for(lambda: remote('GET','after-bulk.md').content==b'Still synchronizing\n')
        record('automatic_upload_continues_after_bulk_deletions',passed=True)

    if os.environ.get('OCS_FILE_STATUS_FIXTURE'):
        assert evaluate('app.plugins.plugins["opencloud-sync"].settings.showFileStatus') is True
        wait_badge('local-note.md','synced')
        wait_badge('local-text.txt','synced')
        wait_badge('pasted.png','synced')
        evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,enabled:false});await app.vault.create("not-synced.md","Pending note\\n");await app.vault.create("excluded.pdf","Excluded fixture");return true;})()')
        wait_badge('not-synced.md','unsynced')
        wait_badge('excluded.pdf','excluded')
        record('explorer_pending_and_excluded_icons',passed=True)
        evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,enabled:true});return true;})()')
        wait_badge('not-synced.md','synced')
        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
        # Hold just this fixture's upload to observe overlapping row states.
        evaluate('''(()=>{const c=app.plugins.plugins['opencloud-sync'].engine.client;const original=c.upload.bind(c);c.upload=async(path,...rest)=>{if(path==='in-progress.md')await new Promise(resolve=>window.__releaseStatusUpload=resolve);return original(path,...rest);};return true;})()''')
        evaluate('(async()=>{await app.vault.create("in-progress.md","Upload in progress\\n");return true;})()')
        wait_badge('in-progress.md','syncing')
        evaluate('(async()=>{await app.vault.create("waiting.md","Waiting note\\n");return true;})()')
        wait_badge('waiting.md','unsynced')
        screenshot('explorer-file-status.png',1200)
        record('explorer_simultaneous_synchronized_uploading_and_pending_icons',passed=True)
        evaluate('(()=>{window.__releaseStatusUpload();return true;})()')
        wait_badge('in-progress.md','synced')
        wait_badge('waiting.md','synced')
        # Exercise the actual settings switch and Save and reconnect button.
        for enabled in [False, True]:
            evaluate('(()=>{app.plugins.plugins["opencloud-sync"].openSettings();return true;})()')
            wait_for(lambda: evaluate('[...app.setting.activeTab.containerEl.querySelectorAll(".setting-item-name")].some(el=>el.textContent==="File explorer status icons")'))
            evaluate('''(()=>{const root=app.setting.activeTab.containerEl;const row=[...root.querySelectorAll('.setting-item')].find(r=>r.querySelector('.setting-item-name')?.textContent==='File explorer status icons');row.querySelector('.checkbox-container').click();[...root.querySelectorAll('button')].find(b=>b.textContent==='Save and reconnect').click();return true;})()''')
            wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].settings.showFileStatus')==enabled)
            if enabled:
                wait_badge('local-note.md','synced')
            else:
                wait_for(lambda: evaluate('document.querySelectorAll(".ocs-file-status").length')==0)
            assert evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];return (await p.loadData()).showFileStatus;})()')==enabled
        evaluate('(()=>{app.setting.close();return true;})()')
        record('explorer_status_settings_switch_removes_and_restores_icons',passed=True)
        evaluate('(async()=>{await app.vault.rename(app.vault.getAbstractFileByPath("waiting.md"),"renamed.md");return true;})()')
        wait_badge('renamed.md','synced')
        assert evaluate('[...document.querySelectorAll(".nav-file-title[data-path]")].filter(el=>el.dataset.path==="renamed.md").every(el=>el.querySelectorAll(".ocs-file-status").length===1)')
        record('explorer_rename_updates_without_duplicate_icons',passed=True)

    if os.environ.get('OCS_RETRY_FIXTURE'):
        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
        evaluate('''(()=>{const c=app.plugins.plugins['opencloud-sync'].engine.client;const original=c.transport.bind(c);window.__injectPrecondition=true;c.transport=async request=>window.__injectPrecondition&&request.method==='GET'&&request.url.endsWith('/retry-412.txt')?{status:412,headers:{},data:new ArrayBuffer(0)}:original(request);return true;})()''')
        assert remote('PUT','retry-412.txt',b'Retry diagnostics fixture\n').status_code in (201,204)
        assert remote('PUT','retry-healthy.txt',b'Healthy note\n').status_code in (201,204)
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="retrying"'))
        wait_for(lambda: evaluate('document.querySelector(".ocs-retry-file")?.textContent.includes("GET /retry-412.txt")'))
        assert (VAULT/'retry-healthy.txt').read_bytes()==b'Healthy note\n'
        assert evaluate('app.plugins.plugins["opencloud-sync"].engine.pendingDetails[0].attempts')>=3
        assert evaluate('document.querySelector(".ocs-actions button").textContent')=='Retry now'
        screenshot('dashboard-retry-details.png',1200)
        record('persistent_412_shows_path_operation_and_attempts_while_healthy_notes_continue',passed=True,injected_response=True)
        evaluate('(async()=>{window.__injectPrecondition=false;await app.plugins.plugins["opencloud-sync"].syncNow();return true;})()')
        wait_for(lambda: (VAULT/'retry-412.txt').exists())
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
        wait_for(lambda: evaluate('!document.querySelector(".ocs-retry-file")'))
        record('412_queue_recovers_and_clears_diagnostics_without_cache_reset',passed=True)

    if os.environ.get('OCS_SERVER_ERROR_FIXTURE'):
        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
        # Keep real requestUrl for all other requests; inject a persistent 500 only
        # for this synthetic note, independently of actual NAS availability.
        evaluate('''(()=>{const c=app.plugins.plugins['opencloud-sync'].engine.client;const original=c.transport.bind(c);window.__injectServerError=true;c.transport=async request=>{if(window.__injectServerError&&request.method==='GET'&&request.url.endsWith('/server-500.txt'))return {status:500,headers:{'x-request-id':'injected-ui-500'},data:new ArrayBuffer(0)};return original(request);};return true;})()''')
        assert remote('PUT','server-500.txt',b'Queued during injected HTTP 500\n').status_code in (201,204)
        assert remote('PUT','server-healthy.txt',b'Other notes continue\n').status_code in (201,204)
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="retrying"'))
        assert (VAULT/'server-healthy.txt').read_bytes()==b'Other notes continue\n'
        assert not (VAULT/'server-500.txt').exists()
        assert evaluate('app.plugins.plugins["opencloud-sync"].engine.client.concurrency')==1
        assert evaluate('app.plugins.plugins["opencloud-sync"].progress.failed')==1
        evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].openStatus();return true;})()')
        wait_for(lambda: evaluate('document.querySelector(".opencloud-sync-panel")?.textContent.includes("GET /server-500.txt (request injected-ui-500)")'))
        screenshot('dashboard-server-retry.png',1200)
        assert evaluate('''(async()=>{const p=app.plugins.plugins['opencloud-sync'];await p.writeQueue;return JSON.parse(await app.vault.adapter.read(p.pendingPath)).paths.includes('server-500.txt');})()''')
        record('injected_http500_retains_pending_job_and_displays_operation_while_other_notes_download',passed=True)
        evaluate('(async()=>{window.__injectServerError=false;await app.plugins.plugins["opencloud-sync"].syncNow();return true;})()')
        wait_for(lambda: (VAULT/'server-500.txt').exists())
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
        assert (VAULT/'server-500.txt').read_bytes()==b'Queued during injected HTTP 500\n'
        record('injected_http500_pending_note_recovers_without_resetting_cache',passed=True)

    if os.environ.get('OCS_METADATA_FIXTURE'):
        assert remote('PUT','metadata-note.txt',b'Preserve local note during missing-parent metadata error\n').status_code in (201,204)
        wait_for(lambda: (VAULT/'metadata-note.txt').exists())
        wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
        evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];window.__previousDeletions=p.settings.syncDeletions;await p.configure({...p.settings,syncDeletions:true});return true;})()')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
        # Simulate the observed NAS inconsistency: the parent lists successfully
        # without this note, but its direct stat reports missing parent metadata.
        evaluate('''(()=>{const c=app.plugins.plugins['opencloud-sync'].engine.client;const original=c.transport.bind(c);window.__injectMetadataError=true;c.transport=async request=>{if(window.__injectMetadataError&&request.method==='PROPFIND'&&request.url.endsWith('/metadata-note.txt'))return {status:500,headers:{},data:new TextEncoder().encode('<d:error xmlns:d="DAV" xmlns:s="http://sabredav.org/ns"><s:message>stat:could not read child node: internal error: Missing parent ID on node</s:message></d:error>').buffer};return original(request);};return true;})()''')
        assert remote('DELETE','metadata-note.txt').status_code==204
        assert remote('PUT','metadata-healthy.txt',b'Healthy metadata note\n').status_code in (201,204)
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="retrying"'))
        assert (VAULT/'metadata-note.txt').read_bytes()==b'Preserve local note during missing-parent metadata error\n'
        assert (VAULT/'metadata-healthy.txt').read_bytes()==b'Healthy metadata note\n'
        assert evaluate('app.plugins.plugins["opencloud-sync"].engine.client.concurrency')==4
        assert evaluate('!!app.plugins.plugins["opencloud-sync"].engine.state.baselines["metadata-note.txt"]')
        evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].openStatus();return true;})()')
        wait_for(lambda: evaluate('document.querySelector(".opencloud-sync-panel")?.textContent.includes("Missing parent ID on node")'))
        screenshot('dashboard-metadata-repair.png',1200)
        record('missing_parent_metadata_preserves_local_note_with_deletion_propagation_enabled',passed=True)
        assert remote('PUT','metadata-note.txt',b'Preserve local note during missing-parent metadata error\n').status_code in (201,204)
        evaluate('(async()=>{window.__injectMetadataError=false;await app.plugins.plugins["opencloud-sync"].syncNow();return true;})()')
        wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
        evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,syncDeletions:window.__previousDeletions});return true;})()')
        record('metadata_repair_recovers_queued_note_without_cache_reset',passed=True)

if os.environ.get('OCS_ATTACHMENT_FIXTURE'):
    wait_for(lambda: all((VAULT/path).exists() for path in attachment_files) and evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'),seconds=180)
    for path,data in attachment_files.items(): assert (VAULT/path).read_bytes()==data,path
    for path in ['Attachment tests/Files/not-referenced.png','Attachment tests/Files/blocked.zip','Attachment tests/Files/unused.pdf','Attachment tests/Files/boundary-10485761.pdf','Attachment tests/Canvas root image.png']:
        assert not (VAULT/path).exists(),path
        assert not evaluate('window.__ocsCalls.some(c=>c.method==="GET"&&c.path==='+json.dumps(path)+')'),path
    assert (VAULT/'Attachment tests/Table.base').read_text()=='views: []\n'
    assert (VAULT/'Attachment tests/Board.canvas').exists()
    record('native_metadata_all_attachment_formats_and_link_syntaxes',passed=True,formats=attachment_extensions,files=len(attachment_files),defaultLimitBytes=10*1024**2,unreferencedAndOversizedSkipped=True,canvasFileTextAndBackgroundReferences=True,frontmatterAndDefinitionLinks=True)
    evaluate('''(()=>{const c=app.plugins.plugins['opencloud-sync'].engine.client;const original=c.transport.bind(c);window.__holdAttachment=true;window.__attachmentStarted=false;c.transport=async request=>{if(window.__holdAttachment&&request.method==='GET'&&decodeURIComponent(new URL(request.url).pathname).endsWith('/Attachment tests/Files/Archivo á 1.jpg')){window.__attachmentStarted=true;await new Promise(resolve=>window.__releaseAttachment=resolve);}return original(request);};return true;})()''')
    assert remote('PUT','Attachment tests/Files/Archivo á 1.jpg',b'attachment update').status_code in (201,204)
    wait_for(lambda: evaluate('window.__attachmentStarted'))
    try:
        evaluate('(async()=>{await app.vault.modify(app.vault.getAbstractFileByPath("local-note.md"),"PRIORITY NOTE UPDATE\\n");return true;})()')
        start=time.monotonic()
        wait_for(lambda: remote('GET','local-note.md').content==b'PRIORITY NOTE UPDATE\n',seconds=15)
        assert evaluate('app.plugins.plugins["opencloud-sync"].engine.running')
        record('local_note_upload_does_not_wait_for_attachment_download',elapsed=time.monotonic()-start,passed=True)
    finally:
        evaluate('(()=>{window.__holdAttachment=false;window.__releaseAttachment?.();return true;})()')
    wait_for(lambda: (VAULT/'Attachment tests/Files/Archivo á 1.jpg').read_bytes()==b'attachment update')
    for path,body in [('Attachment tests/Board.canvas','{"nodes":[],"edges":[]}'),('Attachment tests/Table.base','views:\n  - type: table\n    name: Updated\n')]:
        assert remote('PUT',path,body.encode()).status_code in (201,204)
        wait_for(lambda path=path,body=body: (VAULT/path).read_text()==body)
    evaluate('(async()=>{await app.vault.createBinary("local-recording.webm",new Uint8Array([1,2,3,4]).buffer);await app.vault.create("recording-note.md","[Recording](local-recording.webm#play)\\n");return true;})()')
    wait_for(lambda: remote('GET','local-recording.webm').content==bytes([1,2,3,4]))
    record('core_canvas_base_updates_and_referenced_local_audio_upload',passed=True)
    evaluate('(()=>{app.plugins.plugins["opencloud-sync"].openSettings();return true;})()')
    wait_for(lambda: evaluate('[...app.setting.activeTab.containerEl.querySelectorAll(".setting-item-name")].some(el=>el.textContent==="Only referenced files")'))
    controls=evaluate('(()=>{const names=[...app.setting.activeTab.containerEl.querySelectorAll(".setting-item-name")].map(el=>el.textContent);return {references:names.includes("Only referenced files"),limit:names.includes("Maximum download size (MB)")};})()')
    assert all(controls.values()),controls
    evaluate('(()=>{app.setting.close();return true;})()')
    record('attachment_filter_settings_visible',**controls)


if os.environ.get('OCS_HYBRID_FIXTURE'):
    def wait_stream_connected(seconds=40):
        deadline=time.monotonic()+seconds
        last_signal=0
        while evaluate('app.plugins.plugins["opencloud-sync"].remoteDetection.sse')!='CONNECTED':
            if time.monotonic()>deadline:
                raise AssertionError('Stream did not connect: '+json.dumps(evaluate('app.plugins.plugins["opencloud-sync"].remoteDetection')))
            if time.monotonic()-last_signal>2:
                assert remote('PUT','native-sse-connection-signal.txt',str(time.time()).encode()).status_code in (201,204)
                last_signal=time.monotonic()
            time.sleep(.2)
    assert evaluate('app.plugins.plugins["opencloud-sync"].settings.remoteDetection.mode')=='polling'
    record('existing_configuration_keeps_fixed_polling',passed=True)
    evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,syncDeletions:true,remoteDetection:{...p.settings.remoteDetection,mode:"hybrid",pollingStrategy:"fixed",reconciliationSeconds:30,onFocus:false}});return true;})()')
    wait_stream_connected(40)
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running && !app.plugins.plugins["opencloud-sync"].triggers.pendingTriggers.length'))
    time.sleep(.8)
    evaluate("""(()=>{const p=app.plugins.plugins['opencloud-sync'],c=p.engine.client,original=c.request.bind(c);window.__hybridCalls=[];c.request=async(method,path,...rest)=>{window.__hybridCalls.push({method,path});return original(method,path,...rest);};return true;})()""")
    time.sleep(5)
    idle_calls=evaluate('window.__hybridCalls.length')
    assert idle_calls==0,idle_calls
    record('native_authenticated_stream_suppresses_idle_polling',passed=True,idleSeconds=5,webdavRequests=idle_calls)
    for body in [b'Native SSE remote create\n',b'Native SSE remote edit\n']:
        start=time.monotonic()
        assert remote('PUT','native-event.md',body).status_code in (201,204)
        wait_for(lambda: (VAULT/'native-event.md').exists() and (VAULT/'native-event.md').read_bytes()==body,seconds=15)
        assert evaluate('app.plugins.plugins["opencloud-sync"].remoteDetection.lastEventType') in ['postprocessing-finished','file-touched','item-moved']
        record('native_remote_sse_create_or_edit',elapsed=time.monotonic()-start,passed=True)
    assert remote('MKCOL','native-event-folder').status_code==201
    assert remote('PUT','native-event-folder/inside.md',b'SSE nested note\n').status_code in (201,204)
    wait_for(lambda: (VAULT/'native-event-folder/inside.md').exists(),seconds=15)
    assert remote('MOVE','native-event-folder',headers={'Destination':REMOTE+'/native-event-moved','Overwrite':'F'}).status_code==201
    wait_for(lambda: (VAULT/'native-event-moved/inside.md').exists() and not (VAULT/'native-event-folder/inside.md').exists(),seconds=15)
    assert remote('DELETE','native-event-moved/inside.md').status_code==204
    wait_for(lambda: not (VAULT/'native-event-moved/inside.md').exists(),seconds=15)
    record('native_sse_folder_move_and_deletion',passed=True)
    # Inject only the streaming fetch failure; WebDAV continues to reach the NAS.
    evaluate("""(()=>{const l=app.plugins.plugins['opencloud-sync'].triggers.listener,original=l.fetcher;window.__blockSse=true;l.fetcher=(...args)=>window.__blockSse?Promise.reject(new TypeError('Controlled SSE outage')):original(...args);l.restart();return true;})()""")
    wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].remoteDetection.status==="POLLING_FALLBACK"'))
    assert remote('PUT','fallback-event.txt',b'Found without SSE delivery\n').status_code in (201,204)
    wait_for(lambda: (VAULT/'fallback-event.txt').exists(),seconds=15)
    record('native_hybrid_fallback_continues_webdav_during_injected_stream_failure',passed=True)
    evaluate('window.__blockSse=false')
    wait_stream_connected(20)
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running && !app.plugins.plugins["opencloud-sync"].triggers.running && !app.plugins.plugins["opencloud-sync"].triggers.pendingTriggers.length'))
    record('native_sse_automatically_recovers_and_reconciles',passed=True)
    # Realtime must remain quiet when SSE fails, then recover through its real timer.
    evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,remoteDetection:{...p.settings.remoteDetection,mode:"realtime"}});return true;})()')
    wait_stream_connected(40)
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running && !app.plugins.plugins["opencloud-sync"].triggers.running && !app.plugins.plugins["opencloud-sync"].triggers.pendingTriggers.length'))
    evaluate("""(()=>{const p=app.plugins.plugins['opencloud-sync'],l=p.triggers.listener,c=p.engine.client,original=c.request.bind(c);window.__realtimeCalls=[];c.request=async(method,path,...rest)=>{window.__realtimeCalls.push({method,path});return original(method,path,...rest);};l.fetcher=()=>Promise.reject(new TypeError('Controlled SSE outage'));l.restart();return true;})()""")
    wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].remoteDetection.sse==="RECONNECTING"'))
    assert remote('PUT','reconciliation-only.md',b'Deliberately missed event\n').status_code in (201,204)
    time.sleep(5)
    assert not (VAULT/'reconciliation-only.md').exists()
    assert evaluate('window.__realtimeCalls.length')==0
    wait_for(lambda: (VAULT/'reconciliation-only.md').exists(),seconds=40)
    record('native_realtime_avoids_frequent_polling_and_real_safety_timer_recovers_missed_event',passed=True,reconciliationSeconds=30)
    evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,remoteDetection:{...p.settings.remoteDetection,mode:"hybrid"}});return true;})()')
    wait_stream_connected(40)
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running && !app.plugins.plugins["opencloud-sync"].triggers.running && !app.plugins.plugins["opencloud-sync"].triggers.pendingTriggers.length'))
    evaluate(r'(async()=>{const p=app.plugins.plugins["opencloud-sync"];p.triggers.suspend();await app.vault.modify(app.vault.getAbstractFileByPath("native-event.md"),"HYBRID LOCAL CONFLICT\n");return true;})()')
    assert remote('PUT','native-event.md',b'HYBRID REMOTE CONFLICT\n').status_code in (201,204)
    evaluate('app.plugins.plugins["opencloud-sync"].triggers.resume()')
    wait_for(lambda: evaluate('!!app.plugins.plugins["opencloud-sync"].engine.state.conflicts["native-event.md"]'))
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running && !app.plugins.plugins["opencloud-sync"].triggers.running && !app.plugins.plugins["opencloud-sync"].triggers.pendingTriggers.length'))
    assert (VAULT/'native-event.md').read_bytes()==b'HYBRID LOCAL CONFLICT\n'
    evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].engine.resolve("native-event.md","remote");return true;})()')
    assert (VAULT/'native-event.md').read_bytes()==b'HYBRID REMOTE CONFLICT\n'
    record('native_hybrid_keeps_both_conflict_versions_and_existing_resolution',passed=True)
    evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].openStatus();return true;})()')
    wait_for(lambda: evaluate('!!document.querySelector(".ocs-detection")'))
    record('native_detection_dashboard_visible',passed=True)

if os.environ.get('OCS_AWAKE_FIXTURE'):
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
    # Observe the real platform result, then use a controlled browser API to
    # verify Obsidian tab/lifecycle wiring without claiming phone hardware tests.
    evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].openStatus();return true;})()')
    wait_for(lambda: evaluate('document.querySelector(".ocs-awake-status")?.dataset.awakeStatus!=="requesting"'))
    native=evaluate('({supported:!!navigator.wakeLock,status:document.querySelector(".ocs-awake-status")?.dataset.awakeStatus,focused:document.hasFocus(),visibility:document.visibilityState})')
    record('screen_awake_native_desktop_api_observation',**native)
    evaluate('''(async()=>{const note=app.workspace.getLeaf('tab');await note.openFile(app.vault.getAbstractFileByPath('local-note.md'));for(const leaf of app.workspace.getLeavesOfType('opencloud-sync-status'))leaf.detach();window.__originalFocus=Object.getOwnPropertyDescriptor(document,'hasFocus');Object.defineProperty(document,'hasFocus',{configurable:true,value:()=>true});window.__originalWakeLock=Object.getOwnPropertyDescriptor(navigator,'wakeLock');window.__wakeRequests=0;window.__wakeLocks=[];Object.defineProperty(navigator,'wakeLock',{configurable:true,value:{request:async type=>{if(type!=='screen')throw Error('Unexpected lock type');window.__wakeRequests++;const lock=new EventTarget();lock.released=false;lock.type='screen';lock.release=async()=>{lock.released=true;lock.dispatchEvent(new Event('release'));};window.__wakeLocks.push(lock);return lock;}}});await app.plugins.plugins['opencloud-sync'].openStatus();return true;})()''')
    wait_for(lambda: evaluate('document.querySelector(".ocs-awake-status")?.dataset.awakeStatus==="active"'))
    assert evaluate('window.__wakeRequests')==1
    note_leaf=evaluate('''(async()=>{const leaf=app.workspace.getLeaf('tab');await leaf.openFile(app.vault.getAbstractFileByPath('local-note.md'));return leaf.id;})()''')
    wait_for(lambda: evaluate('window.__wakeLocks.every(lock=>lock.released)'))
    before=evaluate('window.__wakeRequests')
    time.sleep(.3)
    assert evaluate('window.__wakeRequests')==before
    record('screen_awake_released_on_note_tab_without_new_lock_requests',passed=True)
    evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].openStatus();return true;})()')
    wait_for(lambda: evaluate('document.querySelector(".ocs-awake-status")?.dataset.awakeStatus==="active"'))
    assert evaluate('window.__wakeRequests')==before+1
    assert evaluate('getComputedStyle(document.querySelector(".ocs-awake-retry")).display')=='none'
    evaluate('(()=>{const lock=window.__wakeLocks[window.__wakeLocks.length-1];lock.released=true;lock.dispatchEvent(new Event("release"));return true;})()')
    wait_for(lambda: evaluate('document.querySelector(".ocs-awake-status")?.dataset.awakeStatus==="released"'))
    assert evaluate('getComputedStyle(document.querySelector(".ocs-awake-retry")).display')!='none'
    evaluate('(()=>{document.querySelector(".ocs-awake-retry").click();return true;})()')
    wait_for(lambda: evaluate('document.querySelector(".ocs-awake-status")?.dataset.awakeStatus==="active"'))
    assert evaluate('getComputedStyle(document.querySelector(".ocs-awake-retry")).display')=='none'
    record('screen_awake_retry_button_only_visible_when_needed_and_restores_lock',passed=True)
    # Exercise the dashboard switch; it must not restart synchronization.
    evaluate('''(()=>{window.__awakeEngine=app.plugins.plugins['opencloud-sync'].engine;const row=[...document.querySelectorAll('.opencloud-sync-panel .setting-item')].find(el=>el.querySelector('.setting-item-name')?.textContent==='Keep screen awake');row.querySelector('.checkbox-container').click();return true;})()''')
    wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].settings.keepScreenAwake===false'))
    wait_for(lambda: evaluate('window.__wakeLocks.every(lock=>lock.released)'))
    assert evaluate('app.plugins.plugins["opencloud-sync"].engine===window.__awakeEngine')
    wait_for(lambda: evaluate('(async()=>!(await app.plugins.plugins["opencloud-sync"].loadData()).keepScreenAwake)()'))
    record('screen_awake_dashboard_switch_persists_without_restarting_sync',passed=True)
    evaluate('(()=>{app.plugins.plugins["opencloud-sync"].openSettings();return true;})()')
    wait_for(lambda: evaluate('[...app.setting.activeTab.containerEl.querySelectorAll(".setting-item-name")].some(el=>el.textContent==="Keep screen awake in sync dashboard")'))
    evaluate('''(()=>{const root=app.setting.activeTab.containerEl;const row=[...root.querySelectorAll('.setting-item')].find(el=>el.querySelector('.setting-item-name')?.textContent==='Keep screen awake in sync dashboard');row.querySelector('.checkbox-container').click();[...root.querySelectorAll('button')].find(el=>el.textContent==='Save and reconnect').click();return true;})()''')
    wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].settings.keepScreenAwake===true'))
    evaluate('(()=>{app.setting.close();return true;})()')
    wait_for(lambda: evaluate('document.querySelector(".ocs-awake-status")?.dataset.awakeStatus==="active"'))
    record('screen_awake_global_settings_switch_restores_the_lock',passed=True)
    evaluate('(()=>{for(const leaf of app.workspace.getLeavesOfType("opencloud-sync-status"))leaf.detach();return true;})()')
    wait_for(lambda: evaluate('window.__wakeLocks.every(lock=>lock.released)'))
    evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].openStatus();return true;})()')
    wait_for(lambda: evaluate('document.querySelector(".ocs-awake-status")?.dataset.awakeStatus==="active"'))
    record('screen_awake_released_on_dashboard_close_and_reacquired_on_reopen',passed=True)
    # Simulate background/foreground using the same visibility event as mobile.
    evaluate('''(()=>{window.__originalVisibility=Object.getOwnPropertyDescriptor(document,'visibilityState');Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));return true;})()''')
    wait_for(lambda: evaluate('window.__wakeLocks.every(lock=>lock.released)'))
    evaluate('''(()=>{if(window.__originalVisibility)Object.defineProperty(document,'visibilityState',window.__originalVisibility);else delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'));return true;})()''')
    wait_for(lambda: evaluate('document.querySelector(".ocs-awake-status")?.dataset.awakeStatus==="active"'))
    record('screen_awake_released_in_background_and_restored_on_return',passed=True)
    evaluate('''(async()=>{await app.plugins.disablePlugin('opencloud-sync');return true;})()''')
    wait_for(lambda: evaluate('window.__wakeLocks.every(lock=>lock.released)'))
    evaluate('''(async()=>{await app.plugins.enablePlugin('opencloud-sync');await app.plugins.plugins['opencloud-sync'].openStatus();return true;})()''')
    wait_for(lambda: evaluate('document.querySelector(".ocs-awake-status")?.dataset.awakeStatus==="active"'))
    wait_for(lambda: evaluate('!!app.plugins.plugins["opencloud-sync"].engine'))
    assert evaluate('app.plugins.plugins["opencloud-sync"].settings.keepScreenAwake') is True
    record('screen_awake_released_on_plugin_unload_and_preference_survives_reload',passed=True)
    # Release the controlled lock and restore the genuine browser API/state.
    evaluate('''(async()=>{for(const leaf of app.workspace.getLeavesOfType('opencloud-sync-status'))leaf.detach();if(window.__originalWakeLock)Object.defineProperty(navigator,'wakeLock',window.__originalWakeLock);else delete navigator.wakeLock;if(window.__originalFocus)Object.defineProperty(document,'hasFocus',window.__originalFocus);else delete document.hasFocus;await app.plugins.plugins['opencloud-sync'].openStatus();return true;})()''')

if os.environ.get('OCS_FOLDER_FIXTURE'):
    evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.configure({...p.settings,syncDeletions:true});return true;})()')
    for path in ['Lag fixture','Lag fixture/Old','Lag fixture/Old/Deep']:
        assert remote('MKCOL',path).status_code in (201,405)
    assert remote('PUT','Lag fixture/Old/Deep/note.md',b'Nested move with delayed local index').status_code in (201,204)
    wait_for(lambda:(VAULT/'Lag fixture/Old/Deep/note.md').exists())
    evaluate('''(()=>{const local=app.plugins.plugins['opencloud-sync'].local,original=local.removeEmptyFolder.bind(local);window.__lagResults=[];window.__lagBudget=2;local.removeEmptyFolder=async path=>{const folder=app.vault.getAbstractFileByPath(path);if(path==='Lag fixture/Old/Deep'&&folder&&window.__lagBudget-->0){const children=folder.children;folder.children=[{path:path+'/already-moved.md'}];try{const result=await original(path);window.__lagResults.push(result);return result;}finally{folder.children=children;}}return original(path);};return true;})()''')
    assert remote('MOVE','Lag fixture/Old',headers={'Destination':REMOTE+'/Lag fixture/Moved','Overwrite':'F'}).status_code==201
    wait_for(lambda:(VAULT/'Lag fixture/Moved/Deep/note.md').exists() and not (VAULT/'Lag fixture/Old').exists())
    assert evaluate('window.__lagResults.length===2&&window.__lagResults.every(result=>result==="retry")')
    assert (VAULT/'Lag fixture/Moved/Deep/note.md').read_bytes()==b'Nested move with delayed local index'
    record('nested_nas_move_cleans_old_folders_after_injected_mobile_index_lag',passed=True,injectedLagChecks=2)
    evaluate('''(async()=>{const p=app.plugins.plugins['opencloud-sync'];await app.vault.createFolder('Historic orphan/Deep');p.engine.state.managedFolders=[...p.engine.state.managedFolders,'Historic orphan','Historic orphan/Deep'];delete p.engine.state.folderCleanupVersion;await p.persist(p.engine.state);await p.configure({...p.settings});return true;})()''')
    wait_for(lambda:not (VAULT/'Historic orphan').exists())
    record('upgrade_repairs_previously_forgotten_managed_empty_folders',passed=True)

if os.environ.get('OCS_RESET_LOCAL_FIXTURE'):
    evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];window.__resetProto=Object.getPrototypeOf(p.engine.client);await p.configure({...p.settings,enabled:false});return true;})()')
    evaluate('(async()=>{await app.vault.createFolder("Untracked empty/Deep");await app.vault.adapter.mkdir(".hidden-reset-content");await app.vault.adapter.write(".hidden-reset-content/discard.bin","discard");await app.vault.adapter.write(".obsidian/reset-preserve.json","preserve config");return true;})()')
    for path in ['Reset fixture','Reset fixture/Local only','Reset fixture/Local only/Deep']:
        evaluate('(async()=>{await app.vault.createFolder('+json.dumps(path)+');return true;})()')
    evaluate('(async()=>{await app.vault.create("Reset fixture/note.md","LOCAL DIFFERENT");await app.vault.create("Reset fixture/Local only/Deep/discard.txt","LOCAL ONLY");await app.vault.createBinary("Reset fixture/keep.png",new Uint8Array([1,2,3]).buffer);return true;})()')
    assert remote('MKCOL','Reset fixture').status_code==201
    assert remote('PUT','Reset fixture/note.md',b'NAS REFERENCE').status_code in (201,204)
    assert remote('PUT','Reset fixture/new.txt',b'NAS NEW').status_code in (201,204)
    evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].openStatus();return true;})()')
    wait_for(lambda: evaluate('!!document.querySelector("[data-reset-local]")'))
    focus_test_window()
    evaluate('(async()=>{document.querySelector(".ocs-detection").open=true;await new Promise(resolve=>setTimeout(resolve,200));return true;})()')
    evaluate('(()=>{const b=document.querySelector("[data-reset-local]");if(b.disabled)throw Error("Reset button unexpectedly disabled");b.click();return true;})()')
    wait_for(lambda: evaluate('document.querySelector(".modal-title")?.textContent==="Reset local from NAS"'))
    assert 'No backup or local trash' in evaluate('document.querySelector(".modal-content").textContent')
    evaluate('(()=>{[...document.querySelectorAll(".modal button")].find(b=>b.textContent==="Cancel").click();return true;})()')
    assert (VAULT/'Reset fixture/Local only/Deep/discard.txt').read_bytes()==b'LOCAL ONLY'
    assert not evaluate('app.plugins.plugins["opencloud-sync"].settings.enabled')
    record('reset_confirmation_explains_permanent_replacement_and_cancel_has_no_effect',passed=True)
    # Instrument the client class before the button constructs its new engine.
    evaluate('''(()=>{window.__resetRequest=window.__resetProto.request;window.__resetCalls=[];window.__resetBlocked=true;window.__resetProto.request=async function(method,path,...rest){window.__resetCalls.push({method,path});if(window.__resetBlocked&&method==='GET'&&path==='Reset fixture/note.md')return {status:403,headers:{},data:new ArrayBuffer(0)};return window.__resetRequest.call(this,method,path,...rest);};return true;})()''')
    # Deliberately hang the next old-engine metadata request. Obsidian's
    # requestUrl has no abort API; cancelling its engine must still release it.
    evaluate('''(async()=>{const p=app.plugins.plugins['opencloud-sync'];p.settings.enabled=true;await p.start();window.__resetOldEngine=p.engine;const c=p.engine.client,original=c.transport.bind(c);window.__resetHung=false;c.transport=request=>{if(request.method==='PROPFIND'){window.__resetHung=true;return new Promise(()=>{});}return original(request);};return true;})()''')
    wait_for(lambda: evaluate('window.__resetHung&&window.__resetOldEngine.running'))
    evaluate('(()=>{document.querySelector("[data-reset-local]").click();return true;})()')
    wait_for(lambda: evaluate('document.querySelector(".modal-title")?.textContent==="Reset local from NAS"'))
    evaluate('(()=>{window.__resetCalls=[];[...document.querySelectorAll(".modal button")].find(b=>b.textContent==="Replace local from NAS").click();return true;})()')
    wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].engine?.state.recovery&&app.plugins.plugins["opencloud-sync"].progress.phase==="retrying"&&!app.plugins.plugins["opencloud-sync"].engine.running'))
    assert evaluate('window.__resetOldEngine!==app.plugins.plugins["opencloud-sync"].engine&&!window.__resetOldEngine.running')
    assert not (VAULT/'Reset fixture/note.md').exists()
    assert (VAULT/'Reset fixture/new.txt').read_bytes()==b'NAS NEW'
    assert not (VAULT/'Reset fixture/Local only/Deep/discard.txt').exists()
    assert not (VAULT/'Reset fixture/Local only').exists()
    assert not (VAULT/'Untracked empty').exists()
    assert not (VAULT/'.hidden-reset-content').exists()
    assert (VAULT/'.obsidian/reset-preserve.json').read_text()=='preserve config'
    assert not (VAULT/'Reset fixture/keep.png').exists()
    assert not any(p.name=='discard.txt' for p in (VAULT/'.trash').rglob('*')) if (VAULT/'.trash').exists() else True
    assert evaluate('window.__resetCalls.every(c=>["PROPFIND","GET"].includes(c.method))')
    assert evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];return await app.vault.adapter.exists(p.recoveryPath);})()')
    record('dashboard_reset_interrupts_sync_restores_healthy_files_and_deletes_local_only_without_trash_or_nas_writes',passed=True)
    # Offline reload with a deliberately truncated large cache. The separate
    # recovery marker must still prevent ordinary two-way uploads.
    set_network(True)
    wait_for(lambda: evaluate('navigator.onLine===false'))
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
    evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];window.__resetStatePath=p.statePath;await app.plugins.disablePlugin("opencloud-sync");await app.vault.adapter.write(window.__resetStatePath,"{");await app.vault.create("Reset fixture/offline.md","DISCARD OFFLINE");await app.plugins.enablePlugin("opencloud-sync");return true;})()')
    wait_for(lambda: evaluate('!!app.plugins.plugins["opencloud-sync"].engine?.state.recovery'))
    assert evaluate('app.plugins.plugins["opencloud-sync"].engine.client.requests')==0
    assert (VAULT/'Reset fixture/offline.md').exists()
    evaluate('''(()=>{const proto=Object.getPrototypeOf(app.plugins.plugins['opencloud-sync'].engine.client);window.__resetCalls=[];const original=proto.request;proto.request=async function(method,path,...rest){window.__resetCalls.push({method,path});return original.call(this,method,path,...rest);};return true;})()''')
    set_network(False)
    wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].engine?.state.lastRecovery&&!app.plugins.plugins["opencloud-sync"].engine.state.recovery&&!app.plugins.plugins["opencloud-sync"].engine.running'),seconds=90)
    assert (VAULT/'Reset fixture/note.md').read_bytes()==b'NAS REFERENCE'
    assert not (VAULT/'Reset fixture/offline.md').exists()
    assert remote('GET','Reset fixture/offline.md').status_code==404
    assert evaluate('window.__resetCalls.every(c=>["PROPFIND","GET"].includes(c.method))')
    assert evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];return !await app.vault.adapter.exists(p.recoveryPath);})()')
    assert not (VAULT/'OpenCloud sync recovery').exists()
    record('offline_reset_survives_plugin_reload_and_corrupt_cache_then_resumes_without_backups_or_nas_writes',passed=True,injected_get_status=403,cache_deliberately_truncated=True)
    evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].openStatus();app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse();return true;})()')
    evaluate('document.querySelector(".ocs-detection").open=true')
    geometry=screenshot('dashboard-reset-narrow.png',390,'''(()=>{const p=document.querySelector('.opencloud-sync-panel'),b=p.querySelector('[data-reset-local]');return {width:innerWidth,overflow:p.scrollWidth>p.clientWidth,buttonHeight:b.getBoundingClientRect().height,buttonWidth:b.getBoundingClientRect().width};})()''')
    assert geometry['width']==390 and not geometry['overflow'] and geometry['buttonHeight']>=44,geometry
    record('reset_button_narrow_layout',passed=True,**geometry)
    evaluate('(async()=>{await app.vault.modify(app.vault.getAbstractFileByPath("Reset fixture/note.md"),"EDIT AFTER RESET");return true;})()')
    wait_for(lambda: remote('GET','Reset fixture/note.md').content==b'EDIT AFTER RESET')
    record('ordinary_two_way_sync_resumes_after_successful_reset',passed=True)

if os.environ.get('OCS_OFFLINE_FIXTURE'):
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
    evaluate('''(()=>{const c=app.plugins.plugins['opencloud-sync'].engine.client;const original=c.request.bind(c);window.__offlineRequests=0;c.request=(...args)=>{window.__offlineRequests++;return original(...args);};return true;})()''')
    set_network(True)
    wait_for(lambda: evaluate('navigator.onLine===false'))
    wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
    before=evaluate('window.__offlineRequests')
    evaluate('(async()=>{const p=app.plugins.plugins["opencloud-sync"];await p.writeQueue;window.__offlineCache=await app.vault.adapter.read(p.statePath);return true;})()')
    evaluate('(async()=>{await app.vault.create("offline-note.md","Created while offline\\n");await app.vault.modify(app.vault.getAbstractFileByPath("local-text.txt"),"Edited while offline\\n");return true;})()')
    time.sleep(1)
    assert evaluate('window.__offlineRequests')==before
    assert remote('GET','offline-note.md').status_code==404
    assert 'Offline' in evaluate('app.plugins.plugins["opencloud-sync"].progress.error')
    record('offline_edits_queue_without_nas_requests',passed=True)
    assert evaluate('''(async()=>{const p=app.plugins.plugins['opencloud-sync'];await p.writeQueue;const queued=JSON.parse(await app.vault.adapter.read(p.pendingPath));return await app.vault.adapter.read(p.statePath)===window.__offlineCache&&queued.paths.includes('offline-note.md')&&queued.paths.includes('local-text.txt');})()''')
    evaluate('(async()=>{await app.plugins.disablePlugin("opencloud-sync");await app.plugins.enablePlugin("opencloud-sync");return true;})()')
    wait_for(lambda: evaluate('!!app.plugins.plugins["opencloud-sync"].engine'))
    assert evaluate('app.plugins.plugins["opencloud-sync"].engine.pending')>=2
    assert evaluate('app.plugins.plugins["opencloud-sync"].engine.client.requests')==0
    record('small_offline_queue_survives_plugin_reload_without_rewriting_cache',passed=True)
    start=time.monotonic()
    set_network(False)
    wait_for(lambda: remote('GET','offline-note.md').content==b'Created while offline\n')
    wait_for(lambda: remote('GET','local-text.txt').content==b'Edited while offline\n')
    wait_for(lambda: evaluate('app.plugins.plugins["opencloud-sync"].progress.phase==="idle"'))
    record('online_event_automatically_resumes_queued_edits',time.monotonic()-start,passed=True)

wait_for(lambda: evaluate('!app.plugins.plugins["opencloud-sync"].engine.running'))
evaluate('(async()=>{await app.plugins.plugins["opencloud-sync"].syncNow();await app.plugins.plugins["opencloud-sync"].openStatus();return true;})()')
time.sleep(.2)
screenshot('dashboard-desktop.png',1200)
evaluate('(async()=>{app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse();return true;})()')
screenshot('dashboard-narrow-desktop.png',390)
if os.environ.get('OCS_LAYOUT_FIXTURE'):
    # Exercise Obsidian's mobile CSS rules on desktop. This is a layout preview,
    # not a claim that Android/iOS WebViews were tested.
    evaluate('document.body.addClass("is-mobile")')
    time.sleep(.2)
    geometry=evaluate('''(()=>{const panel=document.querySelector('.opencloud-sync-panel');const awake=panel.querySelector('.ocs-awake');const buttons=[...panel.querySelectorAll('.ocs-actions button')];return {overflow:panel.scrollWidth>panel.clientWidth,awakeHeight:awake.getBoundingClientRect().height,buttonHeights:buttons.map(b=>b.getBoundingClientRect().height),awakeDescriptionInsideControl:!!awake.querySelector('.setting-item-description .ocs-awake-status'),settingsAccessible:!!panel.querySelector('.ocs-settings-button[aria-label]')};})()''')
    assert not geometry['overflow'],geometry
    assert geometry['awakeHeight']<100,geometry
    assert all(43<=height<=45 for height in geometry['buttonHeights']),geometry
    assert geometry['awakeDescriptionInsideControl'] and geometry['settingsAccessible'],geometry
    minimal=evaluate('''(()=>{const panel=document.querySelector('.opencloud-sync-panel'),details=panel.querySelector('.ocs-detection');return {detailsCollapsed:!details.open,recoveryHidden:!panel.querySelector('.ocs-recovery').getClientRects().length,policiesHidden:!panel.querySelector('.ocs-policy').getClientRects().length,activityHidden:![...panel.querySelectorAll('.ocs-activity')].some(el=>el.getClientRects().length),idleProgressHidden:!panel.querySelector('.ocs-sync-card progress'),technicalCountersHidden:details.textContent.includes('Requests / received'),taglineRemoved:!panel.textContent.includes('Your notes, on your own cloud.')};})()''')
    assert all(minimal.values()),minimal
    wait_for(lambda: evaluate('document.querySelector(".ocs-last-sync").textContent==="Last synced "+new Date(app.plugins.plugins["opencloud-sync"].progress.lastSuccess).toLocaleString(undefined,{dateStyle:"short",timeStyle:"short"})'))
    record('last_sync_includes_localized_date_and_time',passed=True)
    evaluate('''(async()=>{const view=app.workspace.getLeavesOfType('opencloud-sync-status')[0].view;view.contentEl.querySelector('.ocs-detection').open=true;await new Promise(resolve=>setTimeout(resolve,100));view.render();if(!view.contentEl.querySelector('.ocs-detection').open)throw Error('Details collapsed during a status update');view.contentEl.querySelector('.ocs-detection').open=false;await new Promise(resolve=>setTimeout(resolve,100));return true;})()''')
    record('minimal_dashboard_hides_diagnostics_and_preserves_expanded_details',passed=True,**minimal)
    screenshot('dashboard-mobile-css-preview.png',390)
    record('mobile_css_layout_preview_has_compact_controls_and_no_horizontal_overflow',passed=True,**geometry)
    evaluate('document.body.removeClass("is-mobile")')
evaluate('(async()=>{app.workspace.leftSplit.expand();return true;})()')
screenshot('dashboard-desktop.png',1200)
record('dashboard_layout',desktop_width=1200,narrow_desktop_width=390)
record('read_only_probe_transient_errors',count=read_observation_errors)

info=requests.get('http://127.0.0.1:19223/json/version').json()
sock=websocket.create_connection(info['webSocketDebuggerUrl'],suppress_origin=True,timeout=5)
sock.send(json.dumps({'id':1,'method':'Browser.close'}))
try: sock.recv()
except websocket.WebSocketException: pass
sock.close()
if application:
    application.wait(timeout=20)
log.close()
print('PASS: real Obsidian automatic synchronization. Test instance closed; secrets remain only in local .env and the isolated keychain.',flush=True)
