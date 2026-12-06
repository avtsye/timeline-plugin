(() => {
'use strict';

const EVENTS='timeline.events.v2';
const SNAPS='timeline.snapshots.v1';
const SETTINGS='timeline.settings.v1';
const TOOL_STATE='timeline.tool_state.v1';
const HEALTH='timeline.health.v1';
const LAST_BACKUP='timeline.last_backup.v1';
const SESSION_GAP=30*60*1000;
const MERGE_GAP=2*60*1000;
const SNAP_GAP=15*60*1000;
const TOOL_POLL_MS=5000;
const BACKUP_GAP=30*60*1000;
const STALE_SNAPSHOT=35*60*1000;
const RETENTION_CHECK_GAP=60*60*1000;
let q=Promise.resolve(),wired=false,pollTimer=null,knownToolTabs=new Set(),toolBaselineReady=false,lastHealthTick=0,bootPrivacyCleared=false,lastSearchSignatures=null,toolStatePersisted=false;

const call=async(m,p={})=>{try{return await Otzaria.call(m,p)}catch(_){return{success:false,data:null}}};
const get=async(k,f)=>{const r=await call('storage.get',{key:k});return r&&r.success&&r.data!=null?r.data:f};
const set=(k,v)=>call('storage.set',{key:k,value:v});
// The health record is kept in memory and written in batches: it changes on
// every recorded event, but only the diagnostics screen reads it.
let healthCache=null,healthDirty=false;
async function loadHealth(){if(!healthCache)healthCache=Object.assign({},await get(HEALTH,{}));return healthCache}
async function updateHealth(patch,flushNow=false){await loadHealth();Object.assign(healthCache,patch);healthDirty=true;if(flushNow)await flushHealth()}
async function flushHealth(){if(!healthDirty||!healthCache)return;healthDirty=false;await set(HEALTH,{...healthCache})}
async function bgLanguage(){
  const s=await get(SETTINGS,{});
  if(s.language&&s.language!=='auto')return s.language==='en'?'en':'he';
  const r=await call('app.getLocale');
  const lang=r&&r.success&&r.data&&(r.data.language||r.data.locale)||'he';
  return String(lang).toLowerCase().startsWith('en')?'en':'he';
}
async function bgText(key){
  const lang=await bgLanguage();
  const map={
    he:{
      trackingIncomplete:'מעקב ציר הזמן אינו מלא: חסרות הרשאות רקע',
      snapshotStale:'ציר הזמן פעיל אך לא נוצרה נקודת שחזור זמן רב',
      snapshotSaved:'נקודת שחזור נשמרה',
      openTimeline:'פתח ציר זמן',
      saveSnapshot:'שמור נקודת שחזור בציר הזמן'
    },
    en:{
      trackingIncomplete:'Timeline tracking is incomplete: background permissions are missing',
      snapshotStale:'Timeline is active, but no restore point has been created for a while',
      snapshotSaved:'Restore point saved',
      openTimeline:'Open Timeline',
      saveSnapshot:'Save a Timeline restore point'
    }
  };
  return map[lang][key]||map.he[key]||key;
}
async function registerLocalizedShortcuts(){
  await call('app.registerShortcut',{id:'open-timeline',label:await bgText('openTimeline'),key:'ctrl+alt+t',command:'openTimeline'});
  await call('app.registerShortcut',{id:'save-timeline-snapshot',label:await bgText('saveSnapshot'),key:'ctrl+alt+s',command:'saveTimelineSnapshot'});
}
const clean=o=>{const x={};for(const k of ['book','bookId','bookUid','id','type','source','index','currentBook','currentBookId','currentIndex','currentRef','screen','workspaceId','workspaceName','toolId','title','query','ref','key','newValue'])if(o&&o[k]!=null)x[k]=o[k];return x};
const tabList=state=>Array.isArray(state&&state.openTabs)?state.openTabs.filter(t=>t&&typeof t==='object'):[];
const bookKey=d=>d.bookUid||d.currentBookId||d.bookId||d.currentBook||d.book||d.toolId||'';

function toolKind(id){return id&&id.startsWith('builtin.')?'tool':'plugin'}
function toolLabel(id){if(!id)return'כלי';return id.startsWith('builtin.')?'כלי: '+id.slice(8):'תוסף: '+id}
function label(type,d){
  if(type==='book'||type==='ref')return d.currentBook||d.book||d.currentBookId||d.bookId||'ספר';
  if(type==='workspace')return'שולחן עבודה';
  if(type==='navigation')return'מעבר '+(d.screen||'');
  if(type==='find')return'מסך האיתור';
  if(type==='search')return'חיפוש'+(d.query?': '+d.query:'');
  if(type==='setting')return'שינוי הגדרה'+(d.key?': '+d.key:'');
  if(type==='plugin'||type==='tool')return toolLabel(d.toolId);
  return'פעילות';
}
async function notify(message,type='info'){const s=await get(SETTINGS,{});if(s.inAppNotifications===false)return;await call('notifications.showInApp',{message,type})}
async function currentState(){const rs=await call('reader.getCurrentState');return rs.success&&rs.data?rs.data:null}

async function detectToolTabs(){
  const settings=Object.assign({trackPlugins:true,trackTools:true},await get(SETTINGS,{}));
  const state=await currentState();if(!state)return;
  const tabs=tabList(state).filter(t=>t.toolId&&!t.isSelf&&t.toolId!=='timeline-plugin');
  const current=new Set();
  for(const t of tabs){
    const key=t.toolId+'|'+(t.book||t.bookId||'');
    current.add(key);
    const kind=toolKind(t.toolId);
    if(toolBaselineReady&&!knownToolTabs.has(key)&&((kind==='plugin'&&settings.trackPlugins!==false)||(kind==='tool'&&settings.trackTools!==false)))record(kind,{toolId:t.toolId,title:t.book||t.bookId||t.toolId});
  }
  const changed=!toolStatePersisted||current.size!==knownToolTabs.size||[...current].some(k=>!knownToolTabs.has(k));
  knownToolTabs=current;toolBaselineReady=true;
  if(changed){await set(TOOL_STATE,{open:[...current],updatedAt:Date.now()});toolStatePersisted=true}
}

// Time of the newest stored snapshot, so that recording an event does not
// have to read the whole snapshot list to decide whether a new one is due.
let lastSnapshotTime=null;
const newestSnapshotTime=list=>Array.isArray(list)&&list.length?Number(list[list.length-1].time||0):0;
async function knownLastSnapshotTime(){
  if(lastSnapshotTime===null)lastSnapshotTime=newestSnapshotTime(await get(SNAPS,[]));
  return lastSnapshotTime;
}
async function snapshot(force=false){
  const now=Date.now();
  if(!force&&now-await knownLastSnapshotTime()<SNAP_GAP)return null;
  const[rs,ws]=await Promise.all([call('reader.getCurrentState'),call('workspace.getActive')]);
  if(!rs.success||!rs.data){
    await updateHealth({lastSnapshotErrorAt:now,lastSnapshotError:'reader.getCurrentState unavailable'});
    return null;
  }
  const tabs=tabList(rs.data).map(t=>({id:t.id,toolId:t.toolId,isSelf:t.isSelf,type:t.type,source:t.source,bookId:t.bookId,bookUid:t.bookUid,book:t.book,index:t.index,currentRef:t.currentRef}));
  const snap={id:'snap-'+now.toString(36),time:now,workspace:ws.success?ws.data:null,active:{bookUid:rs.data.bookUid,bookId:rs.data.currentBookId,index:rs.data.currentIndex},tabs};
  const raw=await get(SNAPS,[]),list=Array.isArray(raw)?raw:[];
  list.push(snap);if(list.length>300)list.splice(0,list.length-300);await set(SNAPS,list);
  lastSnapshotTime=now;
  await updateHealth({lastSnapshotAt:now,lastSnapshotError:null});
  return snap;
}

function summarizeArchive(events,snaps){
  const days={};
  for(const e of Array.isArray(events)?events:[]){
    const d=new Date(e.time||0);
    const key=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
    if(!days[key])days[key]={events:0,sessions:{},types:{},books:{},plugins:{}};
    const x=days[key];x.events++;if(e.sessionId)x.sessions[e.sessionId]=1;x.types[e.type]=(x.types[e.type]||0)+1;
    const data=e.data||{},book=data.currentBook||data.book||data.currentBookId||data.bookId,plugin=data.toolId;
    if(book&&(e.type==='book'||e.type==='ref'))x.books[book]=(x.books[book]||0)+1;
    if(plugin&&e.type==='plugin')x.plugins[plugin]=(x.plugins[plugin]||0)+1;
  }
  return {
    schemaVersion:1,updatedAt:new Date().toISOString(),
    totals:{events:Array.isArray(events)?events.length:0,snapshots:Array.isArray(snaps)?snaps.length:0,days:Object.keys(days).length},
    days:Object.fromEntries(Object.entries(days).map(([k,v])=>[k,{
      events:v.events,sessions:Object.keys(v.sessions).length,types:v.types,
      topBooks:Object.entries(v.books).sort((a,b)=>b[1]-a[1]).slice(0,10),
      topPlugins:Object.entries(v.plugins).sort((a,b)=>b[1]-a[1]).slice(0,10)
    }]))
  };
}
async function readSummaryArchive(){
  const r=await call('fs.readFile',{path:'backups/archive-summary.json'});
  if(!r.success||!r.data||typeof r.data.content!=='string')return{schemaVersion:3,archivedDays:{},days:{}};
  try{
    const parsed=JSON.parse(r.data.content)||{};
    if(!parsed.archivedDays){
      parsed.archivedDays={};
      for(const [day,x] of Object.entries(parsed.days||{}))if(x&&x.archived)parsed.archivedDays[day]=x;
    }
    return parsed;
  }catch(_){return{schemaVersion:3,archivedDays:{},days:{}}}
}
function mergeDayMaps(baseDays,incomingDays){
  const out={...baseDays};
  for(const [day,x] of Object.entries(incomingDays||{})){
    if(!out[day]){out[day]={...x};continue}
    const prev=out[day],types={...(prev.types||{})};
    for(const [k,v] of Object.entries(x.types||{}))types[k]=(types[k]||0)+Number(v||0);
    const bookCounts={};for(const [k,v] of [...(prev.topBooks||[]),...(x.topBooks||[])])bookCounts[k]=(bookCounts[k]||0)+Number(v||0);
    const pluginCounts={};for(const [k,v] of [...(prev.topPlugins||[]),...(x.topPlugins||[])])pluginCounts[k]=(pluginCounts[k]||0)+Number(v||0);
    out[day]={
      events:Number(prev.events||0)+Number(x.events||0),
      sessions:Number(prev.sessions||0)+Number(x.sessions||0),
      types,
      topBooks:Object.entries(bookCounts).sort((a,b)=>b[1]-a[1]).slice(0,10),
      topPlugins:Object.entries(pluginCounts).sort((a,b)=>b[1]-a[1]).slice(0,10)
    };
  }
  return out;
}
function archivePayload(archivedDays,currentSummary){
  const currentDays=(currentSummary&&currentSummary.days)||{},days=mergeDayMaps(archivedDays,currentDays),vals=Object.values(days);
  return{
    schemaVersion:3,updatedAt:new Date().toISOString(),archivedDays,days,
    totals:{
      events:vals.reduce((n,x)=>n+Number(x.events||0),0),
      days:Object.keys(days).length,
      snapshots:Number((currentSummary&&currentSummary.totals&&currentSummary.totals.snapshots)||0)
    }
  };
}
async function archiveExpired(expiredEvents,expiredSnaps=[]){
  if(!expiredEvents.length&&!expiredSnaps.length)return;
  const old=await readSummaryArchive(),addSummary=summarizeArchive(expiredEvents,expiredSnaps);
  const archivedDays=mergeDayMaps(old.archivedDays||{},addSummary.days||{});
  const merged=archivePayload(archivedDays,{days:{},totals:{snapshots:0}});
  merged.archivedBefore=Date.now();
  await call('fs.writeFile',{path:'backups/archive-summary.json',content:JSON.stringify(merged)});
}
async function applyRetention(force=false){
  const now=Date.now(),health=await loadHealth();
  if(!force&&now-Number(health.lastRetentionAt||0)<RETENTION_CHECK_GAP)return false;
  const settings=Object.assign({retentionDays:180},await get(SETTINGS,{}));
  const days=Number(settings.retentionDays||0);
  if(days<=0){await updateHealth({lastRetentionAt:now});return true}
  const cutoff=now-days*86400000;
  const [rawEvents,rawSnaps]=await Promise.all([get(EVENTS,[]),get(SNAPS,[])]);
  const allEvents=Array.isArray(rawEvents)?rawEvents:[],allSnaps=Array.isArray(rawSnaps)?rawSnaps:[];
  const expiredEvents=allEvents.filter(e=>Number(e.time||0)<cutoff);
  const expiredSnaps=allSnaps.filter(s=>Number(s.time||0)<cutoff);
  if(expiredEvents.length||expiredSnaps.length){
    await archiveExpired(expiredEvents,expiredSnaps);
    await Promise.all([
      set(EVENTS,allEvents.filter(e=>Number(e.time||0)>=cutoff)),
      set(SNAPS,allSnaps.filter(s=>Number(s.time||0)>=cutoff))
    ]);
  }
  await updateHealth({lastRetentionAt:now,lastRetentionRemovedEvents:expiredEvents.length,lastRetentionRemovedSnapshots:expiredSnaps.length,retentionDays:days});
  return true;
}
async function writeSummaryArchive(events,snaps,settings){
  if(settings.summaryArchiveEnabled===false)return;
  const current=summarizeArchive(events,snaps),old=await readSummaryArchive();
  const merged=archivePayload(old.archivedDays||{},current);
  merged.totals.snapshots=Array.isArray(snaps)?snaps.length:0;
  await call('fs.writeFile',{path:'backups/archive-summary.json',content:JSON.stringify(merged)});
}

async function rotateBackups(force=false){
  const now=Date.now(),last=await get(LAST_BACKUP,0);
  if(!force&&now-Number(last||0)<BACKUP_GAP)return false;
  const[events,snaps,settings]=await Promise.all([get(EVENTS,[]),get(SNAPS,[]),get(SETTINGS,{})]);
  const payload=JSON.stringify({schemaVersion:1,createdAt:new Date(now).toISOString(),events,snaps,settings});
  const name='backups/backup-'+now+'.json';
  const wr=await call('fs.writeFile',{path:name,content:payload});
  await writeSummaryArchive(events,snaps,settings);
  if(!wr.success)return false;
  const list=await call('fs.listDir',{path:'backups'});
  if(list.success&&list.data&&Array.isArray(list.data.entries)){
    const files=list.data.entries.filter(x=>x.type==='file'&&/^backup-\d+\.json$/.test(x.name)).sort((a,b)=>String(a.name).localeCompare(String(b.name)));
    while(files.length>5){const x=files.shift();await call('fs.deleteEntry',{path:x.path})}
  }
  await set(LAST_BACKUP,now);
  await updateHealth({lastBackupAt:now});
  return true;
}

async function checkHealth(force=false){
  const now=Date.now();
  if(!force&&now-lastHealthTick<60000)return;
  lastHealthTick=now;
  const[perms,snaps,health]=await Promise.all([call('app.getGrantedPermissions'),get(SNAPS,[]),loadHealth()]);
  const ps=perms.success&&perms.data&&Array.isArray(perms.data.permissions)?perms.data.permissions:[];
  const missing=['app.run_on_startup','app.background_keep_alive'].filter(x=>!ps.includes(x));
  const lastSnap=newestSnapshotTime(snaps);
  // The timeline page can add snapshots too; pick those up here, once a minute.
  if(Array.isArray(snaps))lastSnapshotTime=lastSnap;
  const lastWarn=Number(health.lastWarningAt||0);
  await updateHealth({lastHealthCheckAt:now,missingPermissions:missing,lastSnapshotAt:lastSnap||health.lastSnapshotAt||0});
  if(missing.length&&now-lastWarn>6*60*60*1000){
    await notify(await bgText('trackingIncomplete'),'error');
    await updateHealth({lastWarningAt:now});
  }else if(lastSnap&&Number(health.lastEventAt||0)>lastSnap&&now-lastSnap>STALE_SNAPSHOT&&now-lastWarn>60*60*1000){
    await notify(await bgText('snapshotStale'),'error');
    await updateHealth({lastWarningAt:now});
  }
}

// Every task that reads and rewrites stored history runs through this queue,
// so two of them never interleave inside the background page.
function enqueue(label,task){
  q=q.then(task).catch(err=>reportRecordError(label,err));
  return q;
}
function record(type,p){
  return enqueue(type,async()=>{
    const settings=Object.assign({
      paused:false,maxEvents:5000,trackBooks:true,trackRefs:true,trackPlugins:true,trackTools:true,trackWorkspaces:true,trackNavigation:true,
      trackFind:true,trackSearches:true,trackSettingsChanges:true,pauseUntil:0,pauseUntilRestart:false
    },await get(SETTINGS,{}));
    const now=Date.now();
    if(settings.paused||settings.pauseUntilRestart||Number(settings.pauseUntil||0)>now)return;
    const enabled={book:settings.trackBooks!==false,ref:settings.trackRefs!==false,plugin:settings.trackPlugins!==false,tool:settings.trackTools!==false,workspace:settings.trackWorkspaces!==false,navigation:settings.trackNavigation!==false,find:settings.trackFind!==false,search:settings.trackSearches!==false,setting:settings.trackSettingsChanges!==false};
    if(enabled[type]===false)return;
    if((type==='plugin'||type==='tool')&&p&&p.toolId==='timeline-plugin')return;
    if((type==='navigation'||type==='find')&&p&&Object.values(p).some(v=>typeof v==='string'&&/timeline-plugin|(?:^|\W)ציר זמן(?:$|\W)/i.test(v)))return;
    const d=clean(p),raw=await get(EVENTS,[]),list=Array.isArray(raw)?raw:[];
    const prev=list[list.length-1];
    const same=prev&&prev.type===type&&bookKey(prev.data||{})===bookKey(d)&&now-(prev.endTime||prev.time)<MERGE_GAP;
    if(same&&new Date(prev.time).toDateString()===new Date(now).toDateString()&&['book','ref','navigation'].includes(type)){
      prev.endTime=now;prev.count=(prev.count||1)+1;prev.data=Object.assign({},prev.data,d);prev.label=label(type,prev.data);
    }else{
      const sid=prev&&now-(prev.endTime||prev.time)<SESSION_GAP?prev.sessionId:'s-'+now.toString(36);
      list.push({id:'e-'+now.toString(36)+'-'+Math.random().toString(36).slice(2,6),time:now,endTime:now,type,label:label(type,d),sessionId:sid,count:1,data:d});
    }
    const max=Math.max(500,Math.min(50000,Number(settings.maxEvents)||5000));if(list.length>max)list.splice(0,list.length-max);
    await set(EVENTS,list);
    await updateHealth({lastEventAt:now,lastEventType:type});
    backupPending=retentionPending=true;
    await snapshot(type==='workspace');
  });
}
// Backups and retention only have work to do after something was recorded,
// as before, when they ran from record(): an idle Otzaria writes nothing.
let backupPending=false,retentionPending=false;
function runMaintenance(){
  if(!backupPending&&!retentionPending)return q;
  return enqueue('maintenance',async()=>{
    if(backupPending&&await rotateBackups(false))backupPending=false;
    if(retentionPending&&await applyRetention(false))retentionPending=false;
  });
}
function takeSnapshot(force){
  let snap=null;
  return enqueue('snapshot',async()=>{snap=await snapshot(force)}).then(()=>snap);
}
async function reportRecordError(type,err){
  try{
    const message=String(err&&err.message||err).slice(0,500);
    await updateHealth({lastRecordErrorAt:Date.now(),lastRecordErrorType:type,lastRecordError:message},true);
  }catch(_){}
}


function searchSignature(x){
  return [x&&x.query||'',x&&x.ref||'',x&&x.workspaceName||''].join('|');
}
async function detectSearches(){
  const settings=Object.assign({trackSearches:true},await get(SETTINGS,{}));
  const r=await call('history.listSearches',{limit:20});
  if(!r.success||!Array.isArray(r.data))return;
  const rows=r.data,signatures=rows.map(searchSignature);
  if(lastSearchSignatures===null){lastSearchSignatures=signatures;return}
  if(settings.trackSearches!==false){
    const previous=new Set(lastSearchSignatures);
    const fresh=[];
    for(const row of rows){
      const sig=searchSignature(row);
      if(previous.has(sig))break;
      fresh.push(row);
    }
    for(const row of fresh.reverse())await record('search',row);
  }
  lastSearchSignatures=signatures;
}

async function startPolling(){
  if(pollTimer)return;
  const saved=await get(TOOL_STATE,{open:[]});
  if(!toolBaselineReady&&saved&&Array.isArray(saved.open)){knownToolTabs=new Set(saved.open);toolBaselineReady=true}
  await detectToolTabs();
  await detectSearches();
  const tick=async()=>{
    try{await detectToolTabs();await detectSearches();await runMaintenance();await checkHealth();await flushHealth()}
    catch(err){await reportRecordError('poll',err)}
    finally{pollTimer=setTimeout(tick,TOOL_POLL_MS)}
  };
  pollTimer=setTimeout(tick,TOOL_POLL_MS);
}
function wire(){
  if(wired)return;wired=true;
  Otzaria.on('navigation.changed',p=>{
    const values=['screen','target','route','page','path','name','title','view','section'].map(k=>p&&p[k]).filter(v=>typeof v==='string');
    const screen=values.join(' ').toLowerCase();
    const isFind=/(^|[^a-z])(find|locator|locate)([^a-z]|$)/.test(screen)||screen.includes('איתור');
    const normalized={...(p&&typeof p==='object'?p:{}),screen:values[0]||''};
    if(values.some(v=>/timeline-plugin/i.test(v)))return;
    if(isFind)record('find',normalized);
    else record('navigation',normalized);
    detectToolTabs();
  });
  Otzaria.on('reader.current_book_changed',p=>{record('book',p);detectToolTabs()});
  Otzaria.on('reader.current_ref_changed',p=>record('ref',p));
  Otzaria.on('workspace.changed',p=>{record('workspace',p);detectToolTabs();takeSnapshot(true)});
  // Workspace changes can affect the active book even without a book-change notification.
  Otzaria.on('plugin.resumed',()=>{detectToolTabs();takeSnapshot(false)});
  Otzaria.on('settings.changed',p=>record('setting',p));
  Otzaria.on('app.command',async p=>{
    if(!p)return;
    if(p.command==='openTimeline')await call('plugin.openSelf',{param:{view:'timeline'}});
    if(p.command==='saveTimelineSnapshot'){const s=await takeSnapshot(true);if(s)await notify(await bgText('snapshotSaved'),'success')}
  });
}
Otzaria.on('plugin.boot',async()=>{
  if(!bootPrivacyCleared){
    bootPrivacyCleared=true;
    const s=Object.assign({},await get(SETTINGS,{}));
    if(s.pauseUntilRestart){s.pauseUntilRestart=false;await set(SETTINGS,s)}
  }
  wire();
  await registerLocalizedShortcuts();
  await enqueue('boot',async()=>{await snapshot(false);await rotateBackups(false);await applyRetention(true)});
  await checkHealth(true);
  await flushHealth();
  await startPolling();
});
})();