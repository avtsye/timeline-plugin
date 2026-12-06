const fs=require('fs');
// timeline-core.js is loaded by both pages, so its source counts for both.
const core=fs.readFileSync('timeline-core.js','utf8');
const app=fs.readFileSync('app.js','utf8')+';'+core;
const html=fs.readFileSync('index.html','utf8');
const background=fs.readFileSync('background.js','utf8')+';'+core;
const manifest=JSON.parse(fs.readFileSync('manifest.json','utf8'));

const ids=[...app.matchAll(/\$\('([^']+)'\)/g)].map(m=>m[1]);
const missing=[...new Set(ids)].filter(id=>!html.includes('id="'+id+'"'));
if(missing.length) throw new Error('Missing DOM ids: '+missing.join(', '));

const required=[
  'function render()','function createSessionCard','function updateTrackingStatus',
  'function dayTitle(ts)','function theme(payload)','function showSummaryArchive',
  'async function sendFeedback'
];
for(const token of required){
  if(!app.includes(token)) throw new Error('Missing runtime function: '+token);
}

if(!app.includes('const tr=(key,vars={})=>')) throw new Error('Translator tr() is missing');
if(/\bt\(/.test(app)) throw new Error('Legacy t() translation call remains and may collide with local time variables');
if(app.includes("$('settingsBtn')")) throw new Error('Legacy settingsBtn reference remains');
if(app.includes("$('pluginGrid')")||app.includes("$('installedCount')")) throw new Error('Removed last-per-plugin panel is still referenced');

console.log('runtime smoke OK: '+ids.length+' DOM references checked');

if(/\b(?:alert|prompt|confirm)\s*\(/.test(app)) throw new Error('Browser-native dialogs are forbidden; use Otzaria-style internal dialogs');
console.log('Browser-native dialogs: none');

const iconsSource=fs.readFileSync('official-fluent-icons.js','utf8');
const iconKeys=new Set([...iconsSource.matchAll(/"([a-z0-9_]+_(?:regular|filled))":/g)].map(m=>m[1]));
const usedIcons=new Set([
  ...[...html.matchAll(/data-icon(?:-active)?="([a-z0-9_]+_(?:regular|filled))"/g)].map(m=>m[1]),
  ...[...app.matchAll(/['"]([a-z0-9_]+_(?:regular|filled))['"]/g)].map(m=>m[1])
]);
const missingIcons=[...usedIcons].filter(x=>!iconKeys.has(x));
if(missingIcons.length) throw new Error('Missing bundled Fluent icons: '+missingIcons.join(', '));
if(/\b(?:miniCard|modalGrid)\b/.test(app)) throw new Error('Legacy web-card UI class remains in app.js');
console.log('Fluent icons verified: '+usedIcons.size);

for(const legacy of ['dashboardBtn','diagnosticsBtn','settingsFab','closeSettings']){
  if(app.includes("$('"+legacy+"')")||html.includes('id="'+legacy+'"')) throw new Error('Legacy UI control remains: '+legacy);
}
for(const legacyClass of ['miniCard','modalGrid']){
  if(app.includes(legacyClass)||html.includes(legacyClass)) throw new Error('Legacy web UI class remains: '+legacyClass);
}
for(const requiredClass of ['native-list','native-row','settingsTabBtn','timelineRail','contextMenu','searchBox']){
  if(!html.includes(requiredClass)) throw new Error('Required native Otzaria UI class missing: '+requiredClass);
}
console.log('Native Otzaria UI audit OK');

for(const required of [
  'function renderTrueDayRail',
  'function rebuildEventIndex',
  'function appendBatchedRows',
  'retentionDays',
  'eventIndex.byBook',
  'eventIndex.byPlugin',
  'eventIndex.bySession'
]){
  if(!app.includes(required)) throw new Error('Missing Timeline 0.15 capability: '+required);
}
const bg=background;
for(const required of ['function applyRetention','function archiveExpired','RETENTION_CHECK_GAP','50000']){
  if(!bg.includes(required)) throw new Error('Missing retention/performance capability: '+required);
}
console.log('Timeline 0.15 feature guards OK');

for(const required of [
  'function createTimelineEventNode',
  'timelineEventAnchor',
  'timelineEventConnectorV',
  'timelineEventConnectorH',
  'timelineEventCard'
]){
  if(!app.includes(required)&&!html.includes(required)) throw new Error('Missing exact event timeline capability: '+required);
}
if(app.includes('function createTimelineNode(')) throw new Error('Legacy session-only Timeline node renderer still present');
console.log('Exact per-event Timeline audit OK');

for(const required of ['function adaptiveGapPx','function buildAdaptiveTimelinePositions','adaptiveTimelineRail','adaptiveGapMarker']){
  if(!app.includes(required)&&!html.includes(required)) throw new Error('Missing adaptive Timeline capability: '+required);
}
if(app.includes('1440*pxPerMinute')) throw new Error('Fixed 24-hour Timeline height returned');
console.log('Adaptive content-driven Timeline audit OK');

for(const required of ['idleBreak','idleBreakLabel','35*60000','const base=34*zoom']){
  if(!app.includes(required)&&!html.includes(required)) throw new Error('Missing compact/idle-break Timeline capability: '+required);
}
console.log('Compact Timeline spacing and idle-break audit OK');

for(const required of ['const base=34*zoom','idleBreakGlyph','min-height:32px','z-index:8']){
  if(!app.includes(required)&&!html.includes(required)) throw new Error('Missing 0.15.5 compact/pause-label polish: '+required);
}
console.log('Timeline 0.15.5 compact spacing + pause label audit OK');


// Comprehensive UX structure audit
const htmlIds=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);
const duplicateIds=Object.entries(htmlIds.reduce((acc,id)=>(acc[id]=(acc[id]||0)+1,acc),{})).filter(([,n])=>n>1);
if(duplicateIds.length) throw new Error('Duplicate DOM ids: '+duplicateIds.map(([id])=>id).join(', '));

const screenNames=[...html.matchAll(/data-screen="([^"]+)"/g)].map(m=>m[1]);
const panelNames=[...html.matchAll(/data-screen-panel="([^"]+)"/g)].map(m=>m[1]);
for(const name of new Set(screenNames)) if(!panelNames.includes(name)) throw new Error('Navigation item without screen panel: '+name);
for(const name of new Set(panelNames)) if(!screenNames.includes(name)) throw new Error('Screen panel without navigation item: '+name);

const settingsTabs=[...html.matchAll(/data-settings-tab="([^"]+)"/g)].map(m=>m[1]);
const settingsPanes=[...html.matchAll(/data-settings-pane="([^"]+)"/g)].map(m=>m[1]);
for(const name of new Set(settingsTabs)) if(!settingsPanes.includes(name)) throw new Error('Settings tab without pane: '+name);
for(const name of new Set(settingsPanes)) if(!settingsTabs.includes(name)) throw new Error('Settings pane without tab: '+name);

if(html.includes('id="dialog"')) throw new Error('Legacy settings id="dialog" remains');
if(!html.includes('id="settingsScreen"')) throw new Error('Settings screen semantic id missing');
if(!html.includes('class="settingsSaveBar"')) throw new Error('Persistent settings save bar missing');
if(!app.includes("querySelectorAll('.timelineEventNode,[data-session-id].session')")) throw new Error('J/K keyboard navigation is not wired to per-event Timeline nodes');
if(!app.includes("box.setAttribute('role','dialog')")||!app.includes('ov.__requestClose')) throw new Error('Modal accessibility/close routing is incomplete');
if(!app.includes("menu.setAttribute('role','menu')")||!app.includes("setAttribute('role','menuitem')")) throw new Error('Context menu accessibility roles missing');
if(!html.includes('aria-controls="filtersPopover"')||!html.includes('aria-expanded="false"')) throw new Error('Filter popover accessibility state missing');
console.log('Comprehensive UX structure audit OK');


// Dead controls / obsolete CSS audit
const buttonIds=[...html.matchAll(/<button\b([^>]*)>/g)].map(m=>(m[1].match(/\bid="([^"]+)"/)||[])[1]).filter(Boolean);
const deadButtons=buttonIds.filter(id=>!app.includes("$('"+id+"')")&&!app.includes('"'+id+'"')&&!app.includes("'"+id+"'"));
if(deadButtons.length) throw new Error('Button ids with no runtime wiring: '+deadButtons.join(', '));

for(const obsolete of ['trueTimeNode','timelineAnchor','timelineConnector','timelineDuration','timelineNode','timelineDot','timelineStamp','timelineCard','snapshotMarks','snapshotMark','hourMarker','dayHourLine']){
  if(html.includes(obsolete)) throw new Error('Obsolete pre-event Timeline CSS remains: '+obsolete);
}
console.log('Dead-control and obsolete-CSS audit OK');


// Simplified settings UX audit
const simplifiedTabs=[...html.matchAll(/data-settings-tab="([^"]+)"/g)].map(m=>m[1]);
const simplifiedPanes=[...html.matchAll(/data-settings-pane="([^"]+)"/g)].map(m=>m[1]);
const expectedSettings=['general','tracking','advanced'];
if(JSON.stringify(simplifiedTabs)!==JSON.stringify(expectedSettings)) throw new Error('Settings must stay simplified to general/tracking/advanced');
if(JSON.stringify(simplifiedPanes)!==JSON.stringify(expectedSettings)) throw new Error('Settings panes must stay simplified to general/tracking/advanced');
for(const legacy of ['data-settings-tab="backup"','data-settings-tab="integrations"','data-settings-tab="maintenance"']){
  if(html.includes(legacy)) throw new Error('Legacy sparse settings tab returned: '+legacy);
}
if(html.includes('id="trackingStatus"')||html.includes('id="trackingDetail"')) throw new Error('Duplicated diagnostics tracking summary returned');
const feedbackStart=html.indexOf('<section class="settingsGroup feedbackCompact">');
const feedbackEnd=html.indexOf('</section>',feedbackStart);
if(feedbackStart<0||feedbackEnd<0) throw new Error('Feedback form section missing');
const feedbackMarkup=html.slice(feedbackStart,feedbackEnd);
const feedbackTypePos=feedbackMarkup.indexOf('id="feedbackType"');
const feedbackTextPos=feedbackMarkup.indexOf('id="feedbackText"');
const feedbackButtonPos=feedbackMarkup.indexOf('id="sendFeedbackBtn"');
if(!(feedbackTypePos>=0&&feedbackTextPos>feedbackTypePos&&feedbackButtonPos>feedbackTextPos)) {
  throw new Error('Feedback form order must be: report type, text area, submit button');
}
if(!feedbackMarkup.includes('class="feedbackSubmitRow"')) throw new Error('Dedicated feedback submit row missing');
if(!html.includes('#settingsScreen .feedbackCompact > .feedbackSubmitRow')) throw new Error('Feedback submit row layout rule missing');
if(!html.includes('feedbackCompact')||!html.includes('height:84px')) throw new Error('Compact feedback layout missing');
console.log('Feedback form DOM and visual order audit OK');
console.log('Simplified settings and secondary-screen UX audit OK');


// 0.15.8 settings navigation/polish audit
const settingsNavCount=(html.match(/data-screen="settings"/g)||[]).length;
if(settingsNavCount!==1) throw new Error('Settings navigation must exist exactly once');
if(!html.includes('class="nav-bottom"')) throw new Error('Settings must live in the bottom navigation area');
const mainNavStart=html.indexOf('<nav class="nav-group">');
const mainNavEnd=html.indexOf('</nav>',mainNavStart);
if(mainNavStart>=0&&mainNavEnd>mainNavStart&&html.slice(mainNavStart,mainNavEnd).includes('data-screen="settings"')) throw new Error('Settings returned to the primary nav group');
for(const required of ['#settingsScreen .dangerGroup .danger{','#settingsScreen .settingsSaveBar .btn{','border-radius:var(--radius-pill)']){
  if(!html.includes(required)) throw new Error('Settings polish missing: '+required);
}
if(!html.includes('0.16.0 canonical Otzaria UI')) throw new Error('Canonical settings/UI stylesheet missing');
for(const legacyCss of ['0.15.9 comprehensive UX pass','0.15.10 settings overlap hardening','0.15.18 compact inline toggle rows']){
  if(html.includes(legacyCss)) throw new Error('Legacy settings CSS returned: '+legacyCss);
}
console.log('Bottom settings navigation and settings polish audit OK');


// UX audit 2 guards
if(/document\.querySelector\('\.modalOverlay'\)\?\.remove\(\)/.test(app)) throw new Error('Direct modal removal bypasses lifecycle cleanup');
if(html.includes('data-i18n="quick_navigation"')) throw new Error('Duplicated overview quick-navigation panel returned');
if(/<button id="pauseBtn"[^>]*><\/button>/.test(html)) throw new Error('Tracking pause button must not start empty');
const bodyHtml=html.slice(html.indexOf('</style>')+8);
if(/\sstyle="[^"]+"/.test(bodyHtml)) throw new Error('Inline layout styles returned to HTML body');
if(!app.includes("document.querySelectorAll('.settingsGroup .checkRow')")) throw new Error('Simplified settings are not receiving native enhancement');
if(!app.includes('function closeFilterPopover')) throw new Error('Filter popover close helper missing');
if(!app.includes("switchScreen('timeline');render()")) throw new Error('Overview day selection must navigate to visible Timeline result');
for(const required of [
  'button:disabled',
  '@media(prefers-reduced-motion:reduce)',
  '.side-nav>.nav-bottom',
  '.filterQuickRow',
  '.empty.nativeEmpty'
]){
  if(!html.includes(required)) throw new Error('UX audit 2 capability missing: '+required);
}
console.log('UX audit 2 interaction/layout guards OK');


/* 0.16.0 chronological direction guard */
if(!app.includes("const eventsForDay=[...unique.values()].sort((a,b)=>b.time-a.time)")) throw new Error('Day timeline must render newest events first, matching day bucket order');
if(!app.includes("Math.abs(cur.time-prev.time)")) throw new Error('Adaptive timeline gaps must support descending chronological order');
console.log('Newest-first day timeline ordering audit OK');


















/* 0.16.7 centered timeline structural regression guard */
for(const required of [
  '.timelineEventNode{',
  'inset-inline:0;',
  '.timelineEventNode.right .timelineEventCard{',
  'inset-inline-start:calc(50% + 38px)',
  '.timelineEventNode.left .timelineEventCard{',
  'inset-inline-end:calc(50% + 38px)',
  '0.16.7 RTL-safe centered marker alignment',
  'html[dir="rtl"] .trueDayRail .timelineEventAnchor{',
  'transform:translate(50%,-50%)!important'
]){
  if(!html.includes(required)) throw new Error('Centered timeline structure missing: '+required);
}
if(html.includes('0.16.6 marker containing-block fix')) throw new Error('Broken physical/logical marker patch returned');
if(/\.trueDayRail \.timelineEventNode\{[\s\S]{0,260}inset-inline-start:auto!important/.test(html)) throw new Error('Do not mix physical and logical insets on timeline event nodes');
console.log('Centered timeline structure audit OK');

/* 0.16.6 extended optional tracking guard */
for(const id of ['trackFind','trackSearches','trackSettingsChanges']){
  if(!html.includes('id="'+id+'"')) throw new Error('Missing optional tracking control: '+id);
}
for(const required of [
  "Otzaria.on('settings.changed'",
  "history.listSearches",
  "record('search'",
  "record('find'"
]){
  if(!background.includes(required)) throw new Error('Extended background tracking missing: '+required);
}
if(!manifest.permissions.includes('events.subscribe:settings.changed')) throw new Error('settings.changed permission missing');
console.log('Extended optional tracking audit OK');


// Regression checks for the October UX revision.
for(const id of ['settingsCategorySelect','overviewUsageChart','closeSettingsDialog']){
  if(!html.includes('id="'+id+'"'))throw new Error('UX regression: missing '+id);
}
if(!app.includes('function buildOverviewCurve')||!app.includes("path.setAttribute('d',curve)"))throw new Error('Overview curve renderer missing');
if(!app.includes("if(name==='overview')renderOverviewUsageChart()"))throw new Error('Overview must refresh its usage chart');
if(!app.includes("activateSettingsTab($('settingsCategorySelect').value)"))throw new Error('Settings category selector is disconnected');
if(!html.includes('settingsCategoryPicker')||!html.includes('overviewCurveLine'))throw new Error('Settings or curve styling is missing');
if(!background.includes("record('find',normalized)"))throw new Error('Find monitoring listener missing');
console.log('October settings, curve and Find tracking regression guards OK');

// Translation regression audit.
const i18nBlock=app.slice(app.indexOf('const I18N={'),app.indexOf('const I18N_EXTENSION='));
const hePart=i18nBlock.split('he:{')[1].split('en:{')[0];
const enPart=i18nBlock.split('en:{')[1];
const keySet=section=>new Set([...section.matchAll(/(?:^|,|\n)\s*([a-z][a-z0-9_]*):\s*['\"]/g)].map(m=>m[1]));
const heKeys=keySet(hePart),enKeys=keySet(enPart);
for(const key of heKeys)if(!enKeys.has(key))throw new Error('Missing English translation: '+key);
for(const key of enKeys)if(!heKeys.has(key))throw new Error('Missing Hebrew translation: '+key);
const extension=app.slice(app.indexOf('const I18N_EXTENSION='),app.indexOf('for(const lang of',app.indexOf('const I18N_EXTENSION=')));
for(const key of [...html.matchAll(/data-i18n(?:-placeholder|-title|-aria-label)?="([a-z0-9_]+)"/g)].map(m=>m[1])){
 if(!heKeys.has(key)&&!extension.includes(key+':'))throw new Error('Undeclared UI translation: '+key);
}
if(!app.includes('data-i18n-aria-label'))throw new Error('ARIA labels must be localized');
if(!app.includes('function localizedEventLabel'))throw new Error('Background event labels must be localized at display time');
console.log('English/Hebrew translations and event labels audited');


// Settings layout regression: dropdowns must be constrained to the narrow side sheet.
const scopedSettings='#settingsScreen.settings-pane.screen.active.settingsDialogOpen';
for(const required of [
 scopedSettings+' .settingFieldRow>.appDropdown',
 scopedSettings+' .settingFieldRow>.appDropdown select',
 scopedSettings+' .settingsFieldsGrid',
 'grid-template-columns:minmax(0,1fr)',
 'max-width:100%'
]){
 if(!html.includes(required))throw new Error('Settings containment rule missing: '+required);
}
if(!html.includes('var(--radius-lg)')||!html.includes('var(--color-surface-container-low)'))throw new Error('Otzaria design tokens absent');
console.log('Narrow settings panel containment regression OK');

// v0.20.8 persistence and deletion regression guards
for(const token of [
  "const removed=await removeHistoryEvents(e=>e.sessionId===s.id)",
  "rebuildEventIndex();lastRenderSignature=''",
  "timeline.legacy_migration_completed.v1",
  "async function deleteSingleEvent(ev)",
  "async function deleteDateRange()",
  "reader.openSearchTab',{query,autoSearch:true}",
  "settings.timelinePaging==='pages'&&total<=size"
])if(!app.includes(token))throw new Error('Timeline regression: missing '+token);
if(!html.includes('id="deleteRangeBtn"'))throw new Error('Date range deletion control missing');
if(!background.includes("t.toolId!=='timeline-plugin'"))throw new Error('Self-tracking exclusion missing');
console.log('0.20.8 deletion, migration, search and pagination guards OK');

const heatImpl=app.match(/function heatClass\(n,min,max\)\{[^\n]+\}/)?.[0];
if(!heatImpl)throw new Error('20-level dynamic heatmap scaler missing');
const heat=require('vm').runInNewContext(heatImpl+';heatClass');
if(heat(0,1,5000)!==''||heat(1,1,5000)!=='h1'||heat(5000,1,5000)!=='h20'||heat(2500,1,5000)==='h1')throw new Error('Dynamic heatmap range incorrect');
if(heat(5000,5000,5000)!=='h20')throw new Error('Uniform high-activity heatmap should remain visible');
for(let i=1;i<=20;i++)if(!html.includes('.heat.h'+i+'{background:'))throw new Error('Missing theme-aware heatmap shade '+i);
if(!app.includes('heatClass(n,yearMin,yearMax)'))throw new Error('Year heatmap does not normalize with dynamic bounds');
console.log('Dynamic 20-level heatmaps OK');

if(!app.includes("if(e.type==='setting'){const r=await call('navigation.goTo',{target:'settings'})"))throw new Error('Setting event navigation missing');
console.log('Setting event navigation guard OK');


// Hebrew-calendar date-range parsing regression checks.
const hebrewHelpersStart=app.indexOf('function parseHebrewNumeral');
const hebrewHelpersEnd=app.indexOf('async function deleteDateRange',hebrewHelpersStart);
if(hebrewHelpersStart<0||hebrewHelpersEnd<0) throw new Error('Hebrew date parsing helpers are missing');
const hebrewHelpers=app.slice(hebrewHelpersStart,hebrewHelpersEnd);
const hebrewDateTools=require('vm').runInNewContext(hebrewHelpers+';({parseHebrewNumeral,parseHebrewDateTimestamp})',{Intl,Date,Number,String,NaN});
if(hebrewDateTools.parseHebrewNumeral('י״ד')!==14) throw new Error('Hebrew day numeral parsing failed');
if(hebrewDateTools.parseHebrewNumeral('תשפ״ז')!==787) throw new Error('Hebrew year numeral parsing failed');
const hebrewTimestamp=hebrewDateTools.parseHebrewDateTimestamp('י״ד חשוון תשפ״ז','12:30');
if(!Number.isFinite(hebrewTimestamp)) throw new Error('Valid Hebrew date should convert to a timestamp');
if(Number.isFinite(hebrewDateTools.parseHebrewDateTimestamp('ל״א חשוון תשפ״ז','12:30'))) throw new Error('Invalid Hebrew date must be rejected');
console.log('Hebrew-calendar date-range parsing OK');
