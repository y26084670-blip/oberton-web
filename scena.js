// The LabVIEW file is big-endian. A scenario stores positions in a catalogue.
const commandBytes = 23;
const traceBytes = 38;
export const systemEvents = [
  {path: '@voice', label: 'Голосовое сообщение'},
  {path: '@gain', label: 'Изменить громкость'},
  {path: '@mute', label: 'Переключить звук'},
  {path: '@system', label: 'Команда системы'}
];
const systemKeys = systemEvents.map(event => event.path);

export function readScena(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 9) throw new Error('В заголовке SCENA недостаточно данных.');
  const count = view.getUint32(0);
  const tail = 4 + count * commandBytes;
  if (tail + 5 > view.byteLength) throw new Error('Массив команд SCENA обрезан.');
  const countTraces = view.getUint32(tail + 1);
  if (tail + 5 + countTraces * traceBytes !== view.byteLength) {
    throw new Error('Размер блока траекторий не соответствует этой версии SCENA.');
  }
  const rows = [];
  for (let i = 0, pos = 4; i < count; i++, pos += commandBytes) {
    const value = view.getFloat64(pos + 2);
    if (!Number.isFinite(value)) throw new Error('В SCENA обнаружено нечисловое значение команды.');
    rows.push({index: view.getUint16(pos), value, delay: view.getUint32(pos + 10),
      marked: Boolean(view.getUint8(pos + 14)), ink: view.getUint32(pos + 15),
      fill: view.getUint32(pos + 19)});
  }
  const traces = [];
  for (let i = 0, pos = tail + 5; i < countTraces; i++, pos += traceBytes) {
    const values = Array.from({length: 4}, (_, j) => view.getFloat64(pos + 6 + 8 * j));
    const type = view.getUint16(pos + 4);
    if (type > 1 || !values.every(Number.isFinite)) throw new Error('Неизвестный тип или координаты траектории.');
    traces.push({index: view.getInt32(pos), type, values});
  }
  return {rows, traces, moving: Boolean(view.getUint8(tail)), bindings: {}};
}

export function catalogPath(project, index, profile) {
  if (profile === 'pending') return null;
  const legacy = profile === 'legacy' && project.demoNames.length > 0;
  const size = legacy ? project.demoNames.length : project.events.length;
  if (index >= size) return systemKeys[index - size] ?? null;
  return (legacy ? project.demoNames[index] : project.events[index]?.path) ?? null;
}

export function resolveEvent(row, scenario, project) {
  const path = row.path ?? scenario.bindings[row.index] ?? catalogPath(project, row.index, scenario.profile);
  if (!path) return null;
  if (systemKeys.includes(path)) return systemEvents.find(event => event.path === path);
  return project.byPath.get(path) || null;
}

export function effectiveTimes(rows) {
  let time = 0;
  return rows.map(row => (time += row.delay));
}

export function writeScena(scene, project) {
  const paths = [...project.events.map(e => e.path), ...systemKeys];
  const indexFor = row => {
    const event = resolveEvent(row, scene, project);
    const index = paths.indexOf(event?.path);
    if (index < 0) throw new Error('Для экспорта SCENA назначьте события всем используемым командам и траекториям.');
    return index;
  };
  const result = new ArrayBuffer(9 + scene.rows.length * commandBytes + scene.traces.length * traceBytes);
  const v = new DataView(result);
  v.setUint32(0, scene.rows.length);
  let pos = 4;
  for (const row of scene.rows) {
    if (!Number.isInteger(row.delay) || row.delay < 0 || row.delay > 0xffffffff) throw new Error('Формат LabVIEW хранит интервал в целых секундах. Сохраните дробные интервалы в JSON.');
    v.setUint16(pos,indexFor(row)); v.setFloat64(pos+2,row.value); v.setUint32(pos+10,row.delay);
    v.setUint8(pos+14,row.marked ? 1 : 0); v.setUint32(pos+15,row.ink || 0); v.setUint32(pos+19,row.fill || 0);
    pos += commandBytes;
  }
  v.setUint8(pos,scene.moving ? 1 : 0); v.setUint32(pos+1,scene.traces.length); pos += 5;
  for (const trace of scene.traces) {
    v.setInt32(pos,scene.moving ? indexFor(trace) : (trace.index ?? 0)); v.setUint16(pos+4,trace.type);
    trace.values.forEach((value,i) => v.setFloat64(pos+6+8*i,value));
    pos += traceBytes;
  }
  return result;
}

export function actionFor(event, value) {
  if (!event) return 'Нет привязки';
  if (event.path === '@voice') return 'Речь';
  if (event.path === '@gain') return 'Громкость';
  if (event.path === '@mute') return 'Звук вкл/выкл';
  if (event.path === '@system') return ({13:'Остановить все', 42:'Завершить сеанс'})[value] || 'Метка';
  if (event.param === 'RPM') return 'RPM';
  return value > 0 ? 'Пуск' : value < 0 ? 'Стоп' : 'Метка';
}

export function tracePosition(trace, fraction) {
  const [a0, a1, b0, b1] = trace.values;
  const a = a0 + fraction * (a1 - a0);
  const b = b0 + fraction * (b1 - b0);
  if (trace.type === 1) return {x:a, y:b, z:0};
  const angle = b * Math.PI / 180;
  return {x:a * Math.cos(angle), y:a * Math.sin(angle), z:0};
}

export function makeScenario(project, empty = false) {
  let rows = [];
  let name = 'Новый сценарий';
  if (!empty && project.key === 'audio') {
    name = 'Проверка аудиоканалов';
    const [one, two] = project.events;
    rows = [[one.path, 0, 1], [one.path, 3, -1], [two.path, 1, 1], [two.path, 3, -1]]
      .map(([path, delay, value]) => ({path, delay, value, marked:false}));
  } else if (!empty && project.key === 'vehicles') {
    name = 'Изменение оборотов двигателя';
    const path = 'Vehicles/Car Engine';
    rows = [[0,18], [2,35], [3,75], [2,45], [2,0]]
      .map(([delay,value]) => ({path,delay,value,marked:false}));
  }
  return {name, project:project.key, profile:'current', rows, traces:[], moving:false, bindings:{}};
}

export function readScenarioJSON(text, projects) {
  const data = JSON.parse(text);
  if (data.format !== 'oberton-web/1' || !projects.some(p => p.key === data.project)) throw new Error('Неизвестный формат или проект сценария.');
  const targetIsValid = row => typeof row.path === 'string' || Number.isInteger(row.index);
  if (!Array.isArray(data.rows) || !data.rows.every(row => row && targetIsValid(row) &&
      Number.isFinite(row.value) && Number.isFinite(row.delay) && row.delay >= 0)) throw new Error('Некорректная строка сценария.');
  if (!Array.isArray(data.traces) || !data.traces.every(t => t && targetIsValid(t) && [0,1].includes(t.type) &&
      Array.isArray(t.values) && t.values.length === 4 && t.values.every(Number.isFinite))) throw new Error('Некорректная траектория.');
  const bindings = data.bindings || {};
  if (typeof bindings !== 'object' || Array.isArray(bindings) ||
      !Object.entries(bindings).every(([k,v]) => /^\d+$/.test(k) && typeof v === 'string')) throw new Error('Некорректные привязки сценария.');
  if (!['current','legacy','pending'].includes(data.profile)) throw new Error('Неизвестный каталог.');
  return {name:String(data.name || 'Сценарий'), project:data.project, profile:data.profile,
    rows:data.rows, traces:data.traces, moving:Boolean(data.moving), bindings:{...bindings}};
}

export function clock(seconds, decimal = false) {
  const t = Math.max(0, Math.round(seconds * 100));
  const minutes = Math.floor(t / 6000).toString().padStart(2, '0');
  const whole = (Math.floor(t / 100) % 60).toString().padStart(2, '0');
  return minutes + ':' + whole + (decimal ? '.' + (t % 100).toString().padStart(2,'0') : '');
}
