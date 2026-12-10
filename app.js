import {readScena, writeScena, readScenarioJSON, makeScenario, effectiveTimes, catalogPath, resolveEvent, actionFor, tracePosition, systemEvents, clock} from './scena.js';
import {makeRuntime, FmodPlayer} from './fmod-player.js';

const $ = id => document.getElementById(id);
let projects, project, scene, selectedEvent, selectedRow = -1, editingTrace = -1, addingRow = false;
let times = [], duration = 0, elapsed = 0, lastRow = -1, playing = false, startedAt = 0;
let runtime, player, updateFlight, busy = false, currentAudioVersion = '', viewOnly = false;
let fileState = '', importedBinary = false, rpmCurves = new Map(), activeCurves = new Set();
const localBanks = new Map();

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function say(text, warn = false) {
  $('message').textContent = text;
  $('message').classList.toggle('warn', warn);
}
function errorText(e) { return e?.message || String(e); }
function option(value, text) { return new Option(text, value); }
function eventName(e) { return e?.label || e?.path || ''; }
const leaf = path => path.split('/').pop();
function resolve(row) { return resolveEvent(row, scene, project); }
function originalName(row) {
  return row.path || catalogPath(project, row.index, scene.profile) || 'Исходный № ' + row.index;
}
function invalidRow(row, sound = false) {
  const e = resolve(row);
  if (!e) return 'нужно выбрать событие';
  if (e.param === 'RPM' && (row.value < 0 || row.value > 100)) return 'RPM вне диапазона 0…100';
  if (!e.path.startsWith('@') && e.param !== 'RPM' && ![-1,0,1].includes(row.value)) return 'для директивы требуется −1, 0 или +1';
  if (sound && e.path === '@voice') return 'речь Lington не подключена в этом прототипе';
  return '';
}
function preflight(sound) {
  if (!scene.rows.length) return 'Добавьте команду в сценарий.';
  if (scene.profile === 'pending') return 'Выберите каталог исходного сценария.';
  const i = scene.rows.findIndex(row => invalidRow(row,sound));
  if (i >= 0) return 'Строка ' + (i+1) + ' — ' + invalidRow(scene.rows[i],sound) + '.';
  if (scene.moving && scene.traces.some(t => !resolve(t) || resolve(t).path.startsWith('@'))) return 'Выберите звуковое событие для каждой включённой траектории.';
  return '';
}

function renderCatalogue() {
  const filter = $('eventSearch').value.toLocaleLowerCase().trim();
  const list = $('events');
  list.replaceChildren();
  let prevGroup, visible = 0;
  for (const e of [...project.events,...systemEvents]) {
    const name = eventName(e);
    if (filter && !name.toLocaleLowerCase().includes(filter)) continue;
    const i = name.lastIndexOf('/');
    const group = e.path.startsWith('@') ? 'Системные' : (i >= 0 ? name.slice(0,i) : 'События банка');
    if (group !== prevGroup) { list.append(node('p',group.replaceAll('_',' '),'group-name')); prevGroup = group; }
    const button = node('button',leaf(name).replaceAll('_',' '),'event-item');
    button.title = name;
    button.classList.toggle('selected', selectedEvent === e.path);
    button.classList.toggle('rpm',e.param === 'RPM');
    if (e.param) button.append(node('small',e.param));
    button.disabled = busy || playing;
    button.addEventListener('click',() => {
      selectedEvent = e.path;
      list.querySelector('.selected')?.classList.remove('selected'); button.classList.add('selected');
      renderControls();
    });
    list.append(button); visible++;
  }
  if (!visible) list.append(node('p','Совпадений нет','empty'));
  $('eventCount').textContent = project.events.length;
}

function renderRows() {
  const tbody = $('rows'); tbody.replaceChildren();
  if (!scene.rows.length) {
    const tr = node('tr'), cell = node('td','Выберите событие в каталоге и нажмите «Добавить в сценарий».','empty');
    cell.colSpan = 6; tr.append(cell); tbody.append(tr);
  }
  scene.rows.forEach((row,i) => {
    const e = resolve(row), warn = invalidRow(row), tr = node('tr');
    tr.tabIndex = 0;
    tr.classList.toggle('selected', i === selectedRow);
    tr.classList.toggle('current', i === lastRow);
    const label = e ? eventName(e) : originalName(row);
    const values = [(row.marked ? '• ' : '') + (i+1), clock(times[i],times[i]%1!==0), row.delay, leaf(label).replaceAll('_',' '), actionFor(e,row.value), row.value];
    values.forEach((value,k) => {
      const td = node('td',value);
      if (k === 3) { td.title = label; if (warn) td.classList.add('warn'); }
      if (k === 4 && e?.param === 'RPM') td.classList.add('warn');
      tr.append(td);
    });
    if (warn) tr.title = warn;
    const select = () => {
      if (playing || busy) return;
      selectedRow=i; tbody.querySelector('.selected')?.classList.remove('selected'); tr.classList.add('selected'); renderControls();
    };
    tr.addEventListener('click',select);
    tr.addEventListener('dblclick',() => { select(); openEdit(); });
    tr.addEventListener('keydown',e => { if (e.key === 'Enter') { select(); openEdit(); } });
    tbody.append(tr);
  });
  $('rowCount').textContent = scene.rows.length;
}

function renderTraces() {
  $('traceBox').hidden = !scene.traces.length;
  $('traceTitle').textContent = 'Траектории · ' + (scene.moving ? scene.traces.length : 'выключены');
  const list = $('traceList'); list.replaceChildren();
  scene.traces.forEach((t,i) => {
    const e = resolve(t);
    const [a,b,c,d] = t.values;
    const desc = t.type === 0 ? ('R ' + a + ' → ' + b + ' м, угол ' + c + ' → ' + d + '°') : ('X ' + a + ' → ' + b + ' м, Y ' + c + ' → ' + d + ' м');
    const line = node('p',(e ? eventName(e) : originalName(t)) + ' · ' + desc);
    if (scene.moving) {
      const btn = node('button','Привязка'); btn.disabled=playing||busy; btn.onclick=() => openEdit(i); line.append(btn);
    }
    list.append(line);
  });
}

function renderControls() {
  const lock=busy||playing;
  for (const id of ['project','newScenario','openScenario','saveScenario','loadBanks','audioSettings','profile','interpolation']) $(id).disabled=lock;
  $('play').disabled=lock || !scene.rows.length;
  $('stop').disabled=!playing;
  $('addRow').disabled=lock || !selectedEvent;
  $('editRow').disabled=$('removeRow').disabled=lock || selectedRow<0;
  $('upRow').disabled=lock || selectedRow<=0;
  $('downRow').disabled=lock || selectedRow<0 || selectedRow>=scene.rows.length-1;
  $('audioStatus').textContent=player ? 'FMOD '+currentAudioVersion : viewOnly ? 'Без звука' : 'Включить звук';
  $('led').classList.toggle('ready',Boolean(player));
  $('bankStatus').textContent=localBanks.has(project.key) ? 'Выбран комплект · '+project.files.length+' файла' : project.bundled ? 'Тестовые банки в комплекте' : 'Выберите комплект .bank для звука';
  $('turnOff').disabled=busy;
  for (const id of ['dialogBanks','connect']) $(id).disabled=busy;
}

function render() {
  times = effectiveTimes(scene.rows); duration=times.at(-1)||0;
  $('scenarioName').textContent=scene.name; $('scenarioSource').textContent=project.title+(fileState ? ' · '+fileState : '');
  $('project').value=project.key; $('duration').textContent=clock(duration,duration%1!==0); $('time').textContent=clock(elapsed,true);
  $('profileBox').hidden=!importedBinary && !scene.rows.some(r => r.index !== undefined);
  $('profile').value=scene.profile;
  const missing=scene.rows.filter(row => !resolve(row)).length;
  $('bindingStatus').textContent=scene.profile==='pending' ? 'Порядок событий зависит от редакции.' : missing ? 'Без привязки: '+missing : 'Все строки привязаны';
  renderControls(); renderRows(); renderTraces(); renderCatalogue(); draw();
}

function draw() {
  if (!scene) return;
  const canvas=$('timeline'), area=canvas.getBoundingClientRect();
  if (!area.width) return;
  const dpr=window.devicePixelRatio || 1, W=area.width, H=area.height;
  if (canvas.width!==Math.round(W*dpr) || canvas.height!==Math.round(H*dpr)) { canvas.width=Math.round(W*dpr); canvas.height=Math.round(H*dpr); }
  const ctx=canvas.getContext('2d'); ctx.setTransform(dpr,0,0,dpr,0,0); ctx.clearRect(0,0,W,H);
  const left=65,right=W-15,top=12,bottom=H-24,max=Math.max(1,duration);
  const x=t => left+(right-left)*t/max;
  ctx.font='11px Consolas, monospace'; ctx.lineWidth=1;
  const seg=W<430 ? 3 : 6;
  for (let n=0;n<=seg;n++){
    const s=max*n/seg, px=x(s);
    ctx.strokeStyle='#344349';ctx.beginPath();ctx.moveTo(px,top);ctx.lineTo(px,bottom);ctx.stroke();
    ctx.fillStyle='#a5b6b5'; ctx.textAlign=n===seg?'right':'center';ctx.fillText((+s.toFixed(1))+' с',px,H-6);
  }
  ctx.textAlign='left';
  for (const [label, y] of [['События',38],['RPM',83],['Система',113]]) {
    ctx.fillStyle='#a5b6b5';ctx.fillText(label,2,y+4);ctx.strokeStyle='#2e3a40';ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(right,y);ctx.stroke();
  }
  const curves=new Map();
  scene.rows.forEach((row,i)=>{
    const e=resolve(row);
    if (e?.param!=='RPM') return;
    if (!curves.has(e.path)) curves.set(e.path,[]);
    curves.get(e.path).push([x(times[i]),83-24*Math.max(0,Math.min(100,row.value))/100]);
  });
  ctx.strokeStyle='#b88d55';ctx.lineWidth=1.5;
  for (const points of curves.values()) {
    ctx.beginPath();
    points.forEach(([px,py],i)=>{
      if (!i) { ctx.moveTo(px,py);return; }
      if ($('interpolation').value==='step') ctx.lineTo(px,points[i-1][1]);
      ctx.lineTo(px,py);
    });
    ctx.stroke();
  }
  scene.rows.forEach((r,i) => {
    const e=resolve(r), px=x(times[i]), rpm=e?.param==='RPM',sys=e?.path.startsWith('@');
    const y=sys?113:rpm?83:38, y2=rpm ? y-24*Math.min(100,Math.max(0,r.value))/100 : y+(r.value<0?10:-12);
    ctx.strokeStyle=!e?'#d79e9e':rpm?'#f6c074':sys?'#aab5dc':'#8bdecd';ctx.fillStyle=ctx.strokeStyle;
    ctx.lineWidth=i===selectedRow?3:2;ctx.beginPath();ctx.moveTo(px,y);ctx.lineTo(px,y2);ctx.stroke();ctx.fillRect(px-2,y2-2,4,4);
  });
  const px=x(Math.min(max,elapsed));
  ctx.strokeStyle='#f0eee3';ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(px,top);ctx.lineTo(px,bottom);ctx.stroke();
  ctx.fillStyle='#f0eee3';ctx.beginPath();ctx.moveTo(px-4,top);ctx.lineTo(px+4,top);ctx.lineTo(px,top+6);ctx.fill();
}

function chooseProject(p) {
  project=p; selectedEvent=p.events[0]?.path; selectedRow=-1; lastRow=-1; elapsed=0;
  $('eventSearch').value='';
  $('profile').replaceChildren(option('pending','Выбрать каталог…'),option('current','Банк / банки.xlsx · '+p.events.length));
  if (p.demoNames.length) $('profile').append(option('legacy','Демопрограмма · '+p.demoNames.length));
}

function openEdit(traceIndex = -1) {
  if (busy || playing || (traceIndex<0 && selectedRow<0)) return;
  editingTrace=traceIndex;
  const trace=traceIndex>=0, row=trace ? scene.traces[traceIndex] : scene.rows[selectedRow];
  const e=resolve(row);
  $('editTitle').textContent=trace ? 'Привязка траектории' : 'Команда '+(selectedRow+1);
  const select=$('editTarget');
  select.replaceChildren(option('','Выберите событие…'));
  for (const e of [...project.events,...(trace ? [] : systemEvents)]) select.append(option(e.path,eventName(e)));
  select.value=e?.path || '';
  $('editDelay').parentElement.parentElement.hidden=trace;
  $('editMark').parentElement.hidden=trace;
  $('editDelay').disabled=$('editValue').disabled=trace;
  if (!trace) { $('editDelay').value=row.delay; $('editValue').value=row.value; $('editMark').checked=row.marked; }
  const origin=row.index===undefined ? '' : 'Исходный № '+row.index+' · '+originalName(row)+'. Выбор события применится ко всем строкам и траекториям с этим номером. ';
  function hint() {
    const target=project.byPath.get(select.value);
    $('editHint').textContent=origin+(trace?'':target?.param==='RPM' ? 'RPM в процентах от диапазона параметра банка. Ноль останавливает событие.' :
      select.value==='@system' ? '13 — остановить все события, 42 — завершить сеанс, 0 — метка.' :
      select.value.startsWith('@') ? 'Системная команда.' : '+1 — запустить заново, −1 — остановить, 0 — метка.');
  }
  select.onchange=hint; hint(); $('editDialog').showModal();
}

function applyEdit(ev) {
  ev.preventDefault();
  const trace=editingTrace>=0, row=trace ? scene.traces[editingTrace] : scene.rows[selectedRow];
  const path=$('editTarget').value, e=project.byPath.get(path);
  const val=Number($('editValue').value);
  if (!trace && e && (e.param==='RPM' ? val<0 || val>100 : ![-1,0,1].includes(val))) {
    $('editHint').textContent=e.param==='RPM' ? 'Введите RPM в диапазоне 0…100.' : 'Для директивы введите −1, 0 или +1.';return;
  }
  if (row.index !== undefined && !Object.hasOwn(row,'path')) scene.bindings[row.index]=path;
  else row.path=path;
  if (!trace) { row.value=val; row.delay=Number($('editDelay').value); row.marked=$('editMark').checked; }
  addingRow=false; $('editDialog').close(); render(); say('Изменения внесены в сценарий.');
}

async function digest(blob) {
  if (!globalThis.crypto?.subtle) return null;
  const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()));
  return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
}

async function closePlayer() {
  if (updateFlight) await updateFlight;
  const previous=player;player=null;currentAudioVersion='';
  if (previous) await previous.close();
}

async function withBusy(work) {
  if (busy || playing) return;
  busy=true;renderControls();
  try { await work(); }
  catch(e) { say(errorText(e),true); if ($('audioDialog').open) $('audioInfo').textContent=errorText(e); }
  finally { busy=false;renderControls();renderCatalogue(); }
}

async function switchProject(next) {
  await closePlayer(); chooseProject(next); scene=makeScenario(next); importedBinary=false;fileState=next.bundled?'пример':'';
  $('interpolation').value='linear'; $('playStatus').textContent='Готов к просмотру'; render();
}

async function openFile(file) {
  const isJson=/\.json$/i.test(file.name);
  let next, content, curve='linear';
  if (isJson) {
    const text=await file.text();content=readScenarioJSON(text,projects);
    next=projects.find(p=>p.key===content.project);curve=JSON.parse(text).interpolation==='step'?'step':'linear';
    if (content.profile==='legacy' && !next.demoNames.length) content.profile='current';
  } else {
    const data=readScena(await file.arrayBuffer()); const hash=await digest(file);
    const matched=projects.find(p=>p.scenarioHashes.includes(hash));
    next=matched||project;
    if (!matched && !confirm('В SCENA нет имени банка. Использовать текущий проект «'+project.title+'»?')) return;
    content={...data,name:file.name.replace(/\.scena$/i,''),project:next.key,profile:next.demoNames.length?'pending':'current'};
  }
  if (next!==project) { remember(); await closePlayer(); }
  chooseProject(next); scene=content; selectedRow=scene.rows.length?0:-1; importedBinary=!isJson;
  $('interpolation').value=curve;fileState=isJson?'JSON':'LabVIEW SCENA';$('playStatus').textContent='Готов к просмотру';render();
  say(scene.profile==='pending'?'У этой модели различается нумерация редакций. Выберите каталог над таблицей.':'Сценарий открыт.');
}

async function acceptBanks(files) {
  const digestByFile=new Map();
  for (const file of files) digestByFile.set(file.name,await digest(file));
  const next=projects.find(p=>p.files.length===files.length && p.files.every(meta=>{
    const match=files.find(f=>f.name===meta.name && f.size===meta.size);
    return match && (!digestByFile.get(match.name) || digestByFile.get(match.name)===meta.sha256);
  }));
  if (!next) throw new Error('Выберите полный комплект одной папки проекта: мастер-банк, strings и банк данных. Файлы должны относиться к одной редакции из архива.');
  if (next!==project) await selectProject(next);
  else await closePlayer();
  localBanks.set(next.key,files);
  render();$('audioInfo').textContent='Комплект '+next.title+' выбран. Нажмите «Включить FMOD».';
  say('Загружен комплект банков «'+next.title+'».');
}

async function getBanks() {
  if (localBanks.has(project.key)) return localBanks.get(project.key);
  if (!project.bundled) throw new Error('Сначала выберите все файлы .bank из папки «'+project.title+'».');
  const files=[];
  for (const meta of project.files) {
    const res=await fetch('./'+project.bundled+encodeURIComponent(meta.name));
    if (!res.ok) throw new Error('Не удалось открыть '+meta.name+'. Выберите банки вручную.');
    const file=new File([await res.arrayBuffer()],meta.name);
    if (file.size!==meta.size || ((await digest(file))||meta.sha256)!==meta.sha256) throw new Error('Файл банка не соответствует каталогу: '+meta.name);
    files.push(file);
  }
  localBanks.set(project.key,files);return files;
}

async function connect() {
  $('audioInfo').textContent='Инициализация FMOD и загрузка банков…';
  const files=await getBanks();
  await closePlayer();
  if (!runtime) runtime=await makeRuntime();
  const engine=new FmodPlayer(runtime);
  engine.baseVolume=Number($('volume').value)/100;
  await engine.open(files);
  player=engine;currentAudioVersion=engine.version;viewOnly=false;
  $('audioDialog').close();$('playStatus').textContent='Готов к воспроизведению';
  say('FMOD '+engine.version+' подключён. Банки загружены.');
}

function save(json) {
  try {
    const name=$('saveName').value.trim()||'Сценарий';
    const data=json?JSON.stringify({...scene,name,format:'oberton-web/1',interpolation:$('interpolation').value},null,2):writeScena(scene,project);
    const url=URL.createObjectURL(new Blob([data],{type:json?'application/json':'application/octet-stream'}));
    const link=document.createElement('a');link.href=url;link.download=name.replace(/[\\/:*?"<>|]/g,'-')+(json?'.json':'.SCENA');
    document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);
    scene.name=name;$('saveDialog').close();render();say('Сценарий сохранён в '+(json?'JSON.':'формате SCENA текущего каталога.'));
  } catch(e) { $('saveDialog').close(); say(errorText(e),true); }
}

function start() {
  const issue=preflight(Boolean(player));if (issue) { say(issue,true); return; }
  try { player?.reset(); }
  catch(e) { say(errorText(e),true); return; }
  rpmCurves=new Map(); activeCurves.clear();
  scene.rows.forEach((row,i)=>{
    const e=resolve(row);if (e.param!=='RPM') return;
    if (!rpmCurves.has(e.path)) rpmCurves.set(e.path,[]);
    rpmCurves.get(e.path).push({i,time:times[i],value:row.value});
  });
  elapsed=0;lastRow=-1;startedAt=performance.now();playing=true;
  $('playStatus').textContent=player?'Воспроизведение':'Просмотр таймлайна без звука';
  say(''); render(); tick();
}

function halt(atEnd = false) {
  playing=false;
  if (player) player.stopAll();
  if (!atEnd) { elapsed=0; lastRow=-1; }
  $('playStatus').textContent=atEnd?'Сценарий завершён':player?'Готов к воспроизведению':'Готов к просмотру';
  render();
}

function tick() {
  if (!playing) return;
  try {
    elapsed=Math.min(duration,(performance.now()-startedAt)/1000);
    const before=lastRow;
    while (lastRow+1<scene.rows.length && times[lastRow+1]<=elapsed) {
      const row=scene.rows[++lastRow], event=resolve(row);
      if (event.param==='RPM') activeCurves.add(event.path);
      if (event.path==='@system' && [13,42].includes(row.value)) activeCurves.clear();
      player?.command(event,row.value);
      if (event.path==='@system' && row.value===42) {halt(true); return;}
    }
    if (player && $('interpolation').value==='linear') {
      for (const path of activeCurves) {
        const curve=rpmCurves.get(path), j=curve.findIndex(n=>n.time>elapsed);
        if (j<=0) continue;
        const a=curve[j-1],b=curve[j];
        const v=a.value+(b.value-a.value)*(elapsed-a.time)/(b.time-a.time);
        player.setRPM(path,v);
      }
    }
    if (player && scene.moving) {
      for (const trace of scene.traces) player.position(resolve(trace).path,tracePosition(trace,duration?elapsed/duration:0));
    }
    if (before!==lastRow) {
      $('rows').children[before]?.classList.remove('current');
      $('rows').children[lastRow]?.classList.add('current');
    }
    $('time').textContent=clock(elapsed,true);draw();
    if (lastRow===scene.rows.length-1 && elapsed>=duration) {
      const repeat=$('repeat').checked && duration>0;
      halt(true); if (repeat) start();
    }
  } catch(e) { playing=false;try { halt(); } catch { render(); } say('Ошибка исполнения: '+errorText(e),true); }
}

function updateAudio() {
  if (!player || busy || updateFlight) return;
  const active=player;
  updateFlight=Promise.resolve().then(()=>active.update()).catch(e=>{
    playing=false;player=null;currentAudioVersion='';try { active.stopAll(); } catch {}
    return active.close().catch(()=>{}).finally(()=>{render();say('Ошибка обновления FMOD: '+errorText(e),true);});
  }).finally(()=>{updateFlight=null;});
}

const sessions = new Map();
function remember() {
  sessions.set(project.key,{scene, importedBinary, fileState, curve:$('interpolation').value});
}
async function selectProject(p) {
  if (p===project) return;
  remember();
  await switchProject(p);
  const saved=sessions.get(p.key);
  if (saved) {
    scene=saved.scene; importedBinary=saved.importedBinary; fileState=saved.fileState;
    $('interpolation').value=saved.curve; selectedRow=scene.rows.length?0:-1; render();
  }
  say('');
}

function bindUI() {
  $('project').onchange=()=>withBusy(()=>selectProject(projects.find(p=>p.key===$('project').value)));
  $('eventSearch').oninput=renderCatalogue;
  $('interpolation').onchange=draw;
  $('profile').onchange=()=>{
    scene.profile=$('profile').value;render();
    say('Выбран исходный каталог. Проверьте строки с пометкой «Нет привязки».');
  };
  $('newScenario').onclick=()=>{
    if (scene.rows.length && !confirm('Создать пустой сценарий вместо открытого?')) return;
    scene=makeScenario(project,true); selectedRow=-1; lastRow=-1; elapsed=0; fileState=''; importedBinary=false;
    render();say('Новый сценарий.');
  };
  $('openScenario').onclick=()=>$('scenaFile').click();
  $('scenaFile').onchange=()=>{ const file=$('scenaFile').files[0]; $('scenaFile').value=''; if (file) withBusy(()=>openFile(file)); };
  $('loadBanks').onclick=$('dialogBanks').onclick=()=>$('bankFiles').click();
  $('bankFiles').onchange=()=>{ const files=[...$('bankFiles').files]; $('bankFiles').value=''; if (files.length) withBusy(()=>acceptBanks(files)); };
  $('saveScenario').onclick=()=>{ $('saveName').value=scene.name;$('saveDialog').showModal(); };
  $('saveBinary').onclick=()=>save(false);$('saveJson').onclick=()=>save(true);
  $('audioSettings').onclick=()=>{
    $('audioInfo').textContent=player?'Подключён FMOD '+currentAudioVersion+'.':$('bankStatus').textContent+'.';
    $('audioDialog').showModal();
  };
  $('connect').onclick=()=>withBusy(connect);
  $('turnOff').onclick=()=>withBusy(async()=>{ await closePlayer();viewOnly=true;$('audioDialog').close();$('playStatus').textContent='Готов к просмотру';say('Включён режим просмотра без звука.'); });
  $('volume').oninput=()=>{ const value=Number($('volume').value);$('volumeLabel').textContent=value+'%';player?.setVolume(value/100); };
  $('play').onclick=async()=>{
    const issue=preflight(!viewOnly); if (issue) {say(issue,true);return;}
    if (!player && !viewOnly) {
      if (!project.bundled && !localBanks.has(project.key)) { $('audioSettings').click();return; }
      await withBusy(connect);if (!player) return;
    }
    start();
  };
  $('stop').onclick=()=>halt();
  $('addRow').onclick=()=>{
    const e=project.byPath.get(selectedEvent);
    scene.rows.push({path:selectedEvent, delay:scene.rows.length?1:0, value:e?.param==='RPM'?50:1, marked:false});
    selectedRow=scene.rows.length-1;addingRow=true;render();openEdit();
  };
  $('editRow').onclick=()=>openEdit();$('editForm').onsubmit=applyEdit;$('cancelEdit').onclick=()=>$('editDialog').close();
  $('editDialog').addEventListener('close',()=>{
    if (!addingRow) return;
    addingRow=false;scene.rows.splice(selectedRow,1);selectedRow=scene.rows.length-1;render();
  });
  $('removeRow').onclick=()=>{ scene.rows.splice(selectedRow,1);selectedRow=Math.min(selectedRow,scene.rows.length-1);render(); };
  function move(delta) {
    const dest=selectedRow+delta;if (dest<0 || dest>=scene.rows.length) return;
    [scene.rows[selectedRow],scene.rows[dest]]=[scene.rows[dest],scene.rows[selectedRow]];selectedRow=dest;render();
  }
  $('upRow').onclick=()=>move(-1);$('downRow').onclick=()=>move(1);
  window.addEventListener('keydown',e=>{ if (e.key==='Escape' && playing) { e.preventDefault();halt(); } });
  new ResizeObserver(draw).observe($('timeline'));
  window.setInterval(()=>{tick();updateAudio();},20);
}

async function initialise() {
  const res=await fetch('./catalogs.json');
  if (!res.ok) throw new Error('Не удалось открыть каталоги событий.');
  ({projects}=await res.json());
  projects.forEach(p=>{ p.byPath=new Map(p.events.map(e=>[e.path,e]));$('project').append(option(p.key,p.title)); });
  chooseProject(projects[0]);scene=makeScenario(project);fileState='пример';selectedRow=0;
  bindUI();render();
}
initialise().catch(e=>say('Ошибка загрузки студии: '+errorText(e),true));
