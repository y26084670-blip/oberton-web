// FMOD Engine 2.04.01, browser pthreads Studio ES module.
// The files selected by the operator are read locally.
const origin = {x:0, y:0, z:0};
const forward = {x:0, y:0, z:1};
const up = {x:0, y:1, z:0};
const attributes = position => ({position, velocity:origin, forward, up});

export async function makeRuntime() {
  if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    throw new Error('Для звука откройте приложение через локальный сервер с заголовками COOP: same-origin и COEP: require-corp (либо через HTTPS с этими заголовками).');
  }
  const {default:createFMOD} = await import('./vendor/fmod/fmodstudioP.js');
  return createFMOD({window, INITIAL_MEMORY:64 * 1024 * 1024});
}

export class FmodPlayer {
  constructor(fmod) {
    this.fmod = fmod;
    this.instances = new Map();
    this.running = new Set();
    this.spatial = new Set();
    this.rpmRanges = new Map();
    this.banks = [];
    this.baseVolume = 0.35;
    this.offsetDb = 0;
    this.muted = false;
  }

  async open(files) {
    const f = this.fmod;
    this.studio = f.Studio_System_Create();
    try {
      this.core = this.studio.getCoreSystem();
      const {version:v} = this.core.getVersion();
      if ((v >>> 16) !== 2 || ((v >>> 8) & 255) < 4) throw new Error('Требуется FMOD Engine версии 2.04 или новее с этим API.');
      this.version = [v >>> 16, (v >>> 8) & 255, v & 255].map((n,i) => n.toString(16).padStart(i ? 2 : 1,'0')).join('.');
      const {systemrate} = this.core.getDriverInfo(0);
      if (systemrate > 0) this.core.setSoftwareFormat(systemrate, f.SPEAKERMODE_DEFAULT, 0);
      await this.studio.initialize(128, f.STUDIO_INIT_SYNCHRONOUS_UPDATE, f.INIT_NORMAL, null);
      const output = this.core.getOutput();
      if ([f.OUTPUTTYPE_NOSOUND, f.OUTPUTTYPE_NOSOUND_NRT].includes(output)) {
        throw new Error('FMOD выбрал NoSound. Проверьте драйвер браузера и изоляцию страницы.');
      }
      this.studio.setListenerAttributes(0, attributes(origin));
      const priority = name => /\.strings\.bank$/i.test(name) ? 1 : /^master.*\.bank$/i.test(name) ? 0 : 2;
      const ordered = [...files].sort((a,b) => priority(a.name) - priority(b.name));
      for (const file of ordered) {
        const buffer = await file.arrayBuffer();
        const bank = this.studio.loadBankMemory(buffer, buffer.byteLength, f.STUDIO_LOAD_MEMORY, f.STUDIO_LOAD_BANK_NORMAL);
        this.banks.push(bank);
      }
      for (const bank of this.banks) await bank.loadSampleData();
      await this.studio.flushSampleLoading();
      this.bus = this.studio.getBus('bus:/');
      this.setVolume(this.baseVolume);
      await this.studio.update();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  update() { return this.studio?.update(); }

  instance(path) {
    if (!this.instances.has(path)) {
      const desc = this.studio.getEvent('event:/' + path);
      const instance = desc.createInstance();
      try {
        if (desc.is3D()) {
          instance.set3DAttributes(attributes(origin));
          this.spatial.add(path);
        }
      }
      catch (error) { instance.release(); throw error; }
      this.instances.set(path, instance);
    }
    return this.instances.get(path);
  }

  command(event, value) {
    if (event.path === '@gain') { this.offsetDb += value / 100; this.setVolume(this.baseVolume); return; }
    if (event.path === '@mute') { this.muted = !this.muted; this.bus.setMute(this.muted); return; }
    if (event.path === '@system') { if (value === 13 || value === 42) this.stopAll(); return; }
    if (event.path === '@voice') throw new Error('Голосовая команда требует модуля речевого синтеза.');
    if (event.param === 'RPM') { this.setRPM(event.path, value); return; }
    if (value > 0) {
      this.instance(event.path).start();
      this.running.add(event.path);
    }
    else if (value < 0) this.stop(event.path);
  }

  setRPM(path, value) {
    if (value <= 0) { this.stop(path); return; }
    const instance = this.instance(path);
    if (!this.rpmRanges.has(path)) {
      const description = this.studio.getEvent('event:/' + path).getParameterDescriptionByName('RPM');
      this.rpmRanges.set(path, description);
    }
    const {minimum, maximum} = this.rpmRanges.get(path);
    instance.setParameterByName('RPM', minimum + (maximum - minimum) * value / 100, false);
    if (!this.running.has(path) || instance.getPlaybackState() === this.fmod.STUDIO_PLAYBACK_STOPPED) {
      instance.start();
      this.running.add(path);
    }
  }

  position(path, point) {
    const instance = this.instances.get(path);
    if (instance && this.spatial.has(path)) instance.set3DAttributes(attributes({x:-point.y, y:point.z, z:point.x}));
  }

  stop(path) {
    if (!this.running.delete(path)) return;
    this.instances.get(path).stop(this.fmod.STUDIO_STOP_ALLOWFADEOUT);
  }

  stopAll() {
    const immediate = this.fmod.STUDIO_STOP_IMMEDIATE;
    this.bus?.stopAllEvents(immediate);
    for (const instance of this.instances.values()) {
      try { instance.stop(immediate); }
      finally { instance.release(); }
    }
    this.instances.clear();
    this.running.clear();
    this.spatial.clear();
  }

  setVolume(value) {
    this.baseVolume = value;
    this.bus?.setVolume(Math.min(4, value * Math.pow(10,this.offsetDb / 20)));
  }

  reset() {
    this.stopAll();
    this.offsetDb = 0;
    this.muted = false;
    this.bus?.setMute(false);
    this.setVolume(this.baseVolume);
  }

  async close() {
    if (!this.studio) return;
    try {
      this.stopAll();
      for (const bank of this.banks.slice().reverse()) bank.unload();
    } finally {
      try { await this.studio.release(); }
      finally { this.studio = null; this.bus = null; this.banks.length = 0; }
    }
  }
}
