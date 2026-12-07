(() => {
'use strict';

const Core=TimelineCore;
const EVENTS=Core.KEYS.events;
const SNAPS=Core.KEYS.snapshots;
const SETTINGS=Core.KEYS.settings;
const TOOL_STATE=Core.KEYS.toolState;
const HEALTH=Core.KEYS.health;
const LAST_BACKUP=Core.KEYS.lastBackup;
const SESSION_GAP=30*60*1000;
const MERGE_GAP=2*60*1000;
const SNAP_GAP=15*60*1000;
const TOOL_POLL_MS=5000;
const BACKUP_GAP=6*60*60*1000;
const STALE_SNAPSHOT=35*60*1000;
const RETENTION_CHECK_GAP=60*60*1000;
let q=Promise.resolve(),wired=false,pollTimer=null,knownToolTabs=new Set(),toolBaselineReady=false,lastHealthTick=0,lastSearchSignatures=null,toolStatePersisted=false;

const{call,get,set,remove}=Core.hostClient(Otzaria);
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
const tabList=Core.tabList;
const bookKey=d=>d.bookUid||d.currentBookId||d.bookId||d.currentBook||d.book||d.toolId||'';

function toolKind(id){return id&&id.startsWith('builtin.')?'tool':'plugin'}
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

// Storage of recorded events and snapshots. This page is the only writer of
// the day keys, the day index (meta), the snapshots and the applied-request
// list; see timeline-core.js. Everything that reads or writes them here goes
// through eventStore and snapStore.
const KEYS=Core.KEYS;
// Identifies this run of the background page. "Pause until restart" stores
// the id it applies to, so a new run ends the pause without this page
// writing the settings, which belong to the timeline page.
const bootId='b-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,6);
let meta=null,todayCache=null,lastEvent=null,readyPromise=null;
const saveMeta=()=>set(KEYS.eventsMeta,meta);
async function ready(){
  if(meta)return;
  if(!readyPromise)readyPromise=ensureDayStorage().then(removeLegacyIfVerified).finally(()=>{readyPromise=null});
  await readyPromise;
}
// Moves events from the single legacy key into day keys, once. A backup file
// in the format the restore screen reads is written first.
async function ensureDayStorage(){
  const stored=await get(KEYS.eventsMeta,null);
  if(stored&&stored.schemaVersion===1&&stored.days&&typeof stored.days==='object'){meta=stored;return}
  let legacy=await get(EVENTS,null);
  if((!Array.isArray(legacy)||!legacy.length)&&!await get(KEYS.legacyMigrationDone,false)){
    const v1=await get(KEYS.legacyEvents,[]);
    if(Array.isArray(v1)&&v1.length)legacy=v1;
  }
  legacy=Array.isArray(legacy)?legacy:[];
  const now=Date.now();
  let backupOk=true;
  if(legacy.length){
    const payload={schemaVersion:1,createdAt:new Date(now).toISOString(),events:legacy,snaps:await snapStore.read(),settings:await get(SETTINGS,{})};
    const r=await call('fs.writeFile',{path:'backups/pre-day-storage-'+now+'.json',content:JSON.stringify(payload)});
    backupOk=!!(r&&r.success);
  }
  const next=Core.emptyMeta();
  let moved=0;
  for(const[day,list]of Core.groupByDay(legacy)){
    const r=await set(Core.shardKey(day),list);
    if(!r||r.success===false)throw new Error('day storage migration failed at '+day);
    next.days[day]={count:list.length,rev:1};moved+=list.length;
  }
  Object.assign(next,{rev:1,migratedAt:now,migratedEvents:moved,skippedEvents:legacy.length-moved,legacyBackupOk:backupOk});
  const w=await set(KEYS.eventsMeta,next);
  if(!w||w.success===false)throw new Error('day storage migration failed writing the index');
  meta=next;
  await updateHealth({dayStorageMigratedAt:now,dayStorageMigratedEvents:moved});
}
// Removes the legacy keys once the migration is verified: the backup file
// was written and every migrated event is readable from the day keys.
// Otherwise they are kept and the check runs again on the next start.
async function removeLegacyIfVerified(){
  if(!meta||meta.legacyRemoved||!meta.migratedAt)return;
  if(!meta.legacyBackupOk){await updateHealth({legacyKeptReason:'backup failed'});return}
  let readable=0;
  for(const day of Core.sortedDays(meta))readable+=(await readDay(day)).length;
  if(readable<Number(meta.migratedEvents||0)){await updateHealth({legacyKeptReason:'verification failed'});return}
  await remove(EVENTS);await remove(KEYS.legacyEvents);
  meta.legacyRemoved=true;await saveMeta();
  await updateHealth({legacyKeptReason:null,legacyRemovedAt:Date.now()});
}
async function readDay(day){
  if(todayCache&&todayCache.day===day)return todayCache.list;
  const raw=await get(Core.shardKey(day),[]);
  return Array.isArray(raw)?raw:[];
}
async function writeDay(day,list){
  const r=list.length?await set(Core.shardKey(day),list):await remove(Core.shardKey(day));
  if(r&&r.success===false)throw new Error('could not write '+Core.shardKey(day));
  if(todayCache&&todayCache.day===day)todayCache.list=list;
  if(list.length)meta.days[day]={count:list.length,rev:Number((meta.days[day]||{}).rev||0)+1};
  else delete meta.days[day];
  meta.rev++;
}
async function newestStoredEvent(before){
  const days=Core.sortedDays(meta).filter(d=>d<before);
  for(let i=days.length-1;i>=0;i--){const list=await readDay(days[i]);if(list.length)return list[list.length-1]}
  return null;
}
const eventStore={
  async readAll(){
    await ready();
    const out=[];
    for(const day of Core.sortedDays(meta))for(const e of await readDay(day))out.push(e);
    return out;
  },
  // Adds an event to today's key, or extends the previous one when
  // merge(prev) says so. Only today's key and the index are written.
  async record(event,merge,maxEvents){
    await ready();
    const day=Core.dayKey(Date.now());
    if(!todayCache||todayCache.day!==day)todayCache={day,list:await readDay(day)};
    const list=todayCache.list.slice();
    if(lastEvent===null)lastEvent=await newestStoredEvent(day);
    const prev=list.length?list[list.length-1]:lastEvent;
    if(!(list.length&&merge(prev)))list.push(event(prev));
    await writeDay(day,list);
    lastEvent=list[list.length-1];
    await eventStore.enforceCap(maxEvents);
    await saveMeta();
  },
  // Drops the oldest events beyond maxEvents.
  async enforceCap(maxEvents){
    let excess=Core.metaTotal(meta)-maxEvents;
    for(const day of Core.sortedDays(meta)){
      if(excess<=0)break;
      const list=await readDay(day);
      const drop=Math.min(excess,list.length);
      await writeDay(day,list.slice(drop));
      excess-=drop;
    }
  },
  // Removes the events older than cutoff, after archive(expired) has run.
  // Whole days are dropped; only the day that contains the cutoff is filtered.
  async expireBefore(cutoff,archive){
    await ready();
    const cutoffDay=Core.dayKey(cutoff),touched=[],expired=[];
    for(const day of Core.sortedDays(meta)){
      if(day>cutoffDay)break;
      const list=await readDay(day),keep=list.filter(e=>Number(e.time||0)>=cutoff);
      if(keep.length===list.length)continue;
      for(const e of list)if(Number(e.time||0)<cutoff)expired.push(e);
      touched.push([day,keep]);
    }
    await archive(expired);
    for(const[day,keep]of touched)await writeDay(day,keep);
    if(touched.length)await saveMeta();
    return expired.length;
  },
  // Applies one change request from the timeline page to the stored days.
  async applyOp(op){
    await ready();
    for(const day of Core.opDays(op,Core.sortedDays(meta))){
      const list=await readDay(day),next=Core.applyOpToEvents(list,op,day);
      if(next.length!==list.length||op.kind==='importMerge'||op.kind==='replaceAll')await writeDay(day,next);
    }
    lastEvent=null;
    await saveMeta();
  }
};
const snapStore={
  async read(){const raw=await get(SNAPS,[]);return Array.isArray(raw)?raw:[]},
  async write(list){
    const r=await set(SNAPS,list);
    if(r&&r.success===false)throw new Error('could not write '+SNAPS);
    await ready();meta.snapsRev=Number(meta.snapsRev||0)+1;meta.rev++;await saveMeta();
  }
};
// Applies the timeline page's pending change requests, oldest first, and
// records their ids so the page can drop them from its list.
let appliedOps=null;
async function applyUiOps(){
  const pending=await get(KEYS.uiOps,[]);
  if(!Array.isArray(pending)||!pending.length)return;
  if(appliedOps===null){const raw=await get(KEYS.uiOpsApplied,[]);appliedOps=Array.isArray(raw)?raw:[]}
  const done=new Set(appliedOps);
  for(const op of pending){
    if(!op||!op.id||done.has(op.id))continue;
    if(op.kind==='applyLimits'){
      const days=Number(op.retentionDays);
      if(Number.isFinite(days)&&days>0){
        const cutoff=op.at-days*86400000;
        const expiredSnaps=[];
        await eventStore.expireBefore(cutoff,async expired=>{
          const snaps=await snapStore.read();
          for(const s of snaps)if(Number(s.time||0)<cutoff)expiredSnaps.push(s);
          await archiveExpired(expired,expiredSnaps);
        });
        if(expiredSnaps.length){const snaps=await snapStore.read();await snapStore.write(snaps.filter(s=>Number(s.time||0)>=cutoff))}
      }
      await eventStore.enforceCap(Core.clampMaxEvents(op.maxEvents));
      await saveMeta();
    }else{
      await eventStore.applyOp(op);
      const snaps=await snapStore.read(),next=Core.applyOpToSnapshots(snaps,op);
      if(next!==snaps)await snapStore.write(next);
    }
    if(op.kind==='addSnapshot'&&op.snap)lastSnapshotTime=Math.max(Number(lastSnapshotTime||0),Number(op.snap.time||0));
    appliedOps.push(op.id);done.add(op.id);
    if(appliedOps.length>200)appliedOps.splice(0,appliedOps.length-200);
    await set(KEYS.uiOpsApplied,appliedOps);
  }
}
// Time of the newest stored snapshot, so that recording an event does not
// have to read the whole snapshot list to decide whether a new one is due.
let lastSnapshotTime=null;
const newestSnapshotTime=list=>Array.isArray(list)&&list.length?Number(list[list.length-1].time||0):0;
async function knownLastSnapshotTime(){
  if(lastSnapshotTime===null)lastSnapshotTime=newestSnapshotTime(await snapStore.read());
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
  const tabs=Core.snapshotTabs(rs.data);
  const snap={id:'snap-'+now.toString(36),time:now,workspace:ws.success?ws.data:null,active:{bookUid:rs.data.bookUid,bookId:rs.data.currentBookId,index:rs.data.currentIndex},tabs};
  const list=await snapStore.read();
  list.push(snap);if(list.length>Core.MAX_SNAPSHOTS)list.splice(0,list.length-Core.MAX_SNAPSHOTS);await snapStore.write(list);
  lastSnapshotTime=now;
  await updateHealth({lastSnapshotAt:now,lastSnapshotError:null});
  return snap;
}

async function readSummaryArchive(){
  const r=await call('fs.readFile',{path:Core.ARCHIVE_PATH});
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
async function archiveExpired(expiredEvents,expiredSnaps=[]){
  if(!expiredEvents.length&&!expiredSnaps.length)return;
  const old=await readSummaryArchive(),addSummary=Core.summarizeArchive(expiredEvents,expiredSnaps);
  const archivedDays=Core.mergeDayMaps(old.archivedDays||{},addSummary.days||{});
  const merged=Core.archivePayload(archivedDays,{days:{},totals:{snapshots:0}});
  merged.archivedBefore=Date.now();
  await call('fs.writeFile',{path:Core.ARCHIVE_PATH,content:JSON.stringify(merged)});
}
async function applyRetention(force=false){
  const now=Date.now(),health=await loadHealth();
  if(!force&&now-Number(health.lastRetentionAt||0)<RETENTION_CHECK_GAP)return false;
  const settings=Object.assign({retentionDays:180},await get(SETTINGS,{}));
  const days=Number(settings.retentionDays||0);
  if(days<=0){await updateHealth({lastRetentionAt:now});return true}
  const cutoff=now-days*86400000;
  const allSnaps=await snapStore.read();
  const expiredSnaps=allSnaps.filter(s=>Number(s.time||0)<cutoff);
  const removedEvents=await eventStore.expireBefore(cutoff,expired=>archiveExpired(expired,expiredSnaps));
  if(expiredSnaps.length)await snapStore.write(allSnaps.filter(s=>Number(s.time||0)>=cutoff));
  await updateHealth({lastRetentionAt:now,lastRetentionRemovedEvents:removedEvents,lastRetentionRemovedSnapshots:expiredSnaps.length,retentionDays:days});
  return true;
}
async function writeSummaryArchive(events,snaps,settings){
  if(settings.summaryArchiveEnabled===false)return;
  const current=Core.summarizeArchive(events,snaps),old=await readSummaryArchive();
  const merged=Core.archivePayload(old.archivedDays||{},current);
  merged.totals.snapshots=Array.isArray(snaps)?snaps.length:0;
  await call('fs.writeFile',{path:Core.ARCHIVE_PATH,content:JSON.stringify(merged)});
}

async function rotateBackups(force=false){
  // A full backup is taken at most every six hours, and only when the stored
  // history changed since the previous one (the index revision differs).
  await ready();
  const now=Date.now(),raw=await get(LAST_BACKUP,0);
  const last=raw&&typeof raw==='object'?raw:{at:Number(raw||0),rev:null};
  if(!force&&now-Number(last.at||0)<BACKUP_GAP)return false;
  if(!force&&last.rev===meta.rev)return true;
  const rev=meta.rev;
  const[events,snaps,settings]=await Promise.all([eventStore.readAll(),snapStore.read(),get(SETTINGS,{})]);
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
  await set(LAST_BACKUP,{at:now,rev});
  await updateHealth({lastBackupAt:now});
  return true;
}

async function checkHealth(force=false){
  const now=Date.now();
  if(!force&&now-lastHealthTick<60000)return;
  lastHealthTick=now;
  const[perms,snaps,health]=await Promise.all([call('app.getGrantedPermissions'),snapStore.read(),loadHealth()]);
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
    const pausedThisRun=settings.pauseUntilRestart&&settings.pauseBootId===bootId;
    if(settings.paused||pausedThisRun||Number(settings.pauseUntil||0)>now)return;
    const enabled={book:settings.trackBooks!==false,ref:settings.trackRefs!==false,plugin:settings.trackPlugins!==false,tool:settings.trackTools!==false,workspace:settings.trackWorkspaces!==false,navigation:settings.trackNavigation!==false,find:settings.trackFind!==false,search:settings.trackSearches!==false,setting:settings.trackSettingsChanges!==false};
    if(enabled[type]===false)return;
    if((type==='plugin'||type==='tool')&&p&&p.toolId==='timeline-plugin')return;
    if((type==='navigation'||type==='find')&&p&&Object.values(p).some(v=>typeof v==='string'&&/timeline-plugin|(?:^|\W)ציר זמן(?:$|\W)/i.test(v)))return;
    const d=clean(p);
    await eventStore.record(prev=>{
      const sid=prev&&now-(prev.endTime||prev.time)<SESSION_GAP?prev.sessionId:'s-'+now.toString(36);
      return{id:'e-'+now.toString(36)+'-'+Math.random().toString(36).slice(2,6),time:now,endTime:now,type,sessionId:sid,count:1,data:d};
    },prev=>{
      const same=prev&&prev.type===type&&bookKey(prev.data||{})===bookKey(d)&&now-(prev.endTime||prev.time)<MERGE_GAP;
      if(!same||new Date(prev.time).toDateString()!==new Date(now).toDateString()||!['book','ref','navigation'].includes(type))return false;
      prev.endTime=now;prev.count=(prev.count||1)+1;prev.data=Object.assign({},prev.data,d);delete prev.label;
      return true;
    },Core.clampMaxEvents(settings.maxEvents));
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
    try{await detectToolTabs();await detectSearches();await enqueue('ui-ops',applyUiOps);await runMaintenance();await checkHealth();await flushHealth()}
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
  await set(KEYS.runtime,{bootId,bootedAt:Date.now()});
  wire();
  await registerLocalizedShortcuts();
  await enqueue('boot',async()=>{await snapshot(false);await rotateBackups(false);await applyRetention(true)});
  await checkHealth(true);
  await flushHealth();
  await startPolling();
});
})();