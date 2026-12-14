'use strict';
/*
 * Pulso — versión 1 (solo web, sin guardar datos)
 *
 * Idea central: el motor del teléfono solo sabe "encendido/apagado".
 *  - INTENSIDAD = qué fracción de cada ranura de 50 ms está encendido (como un dimmer).
 *  - VELOCIDAD  = qué tan rápido se recorre el ciclo del patrón.
 *  - El motor arma bloques de 1,5 s y los encadena; así puede cambiar el nivel en vivo.
 * Nada se guarda: ni localStorage, ni cookies, ni servidor. Todo vive en estas variables.
 */

// ---------- Ajustes finos (calibrar en el teléfono real) ----------
const SLOT_MS = 50;     // tamaño de cada ranura de "dimmer"
const MIN_ON_MS = 12;   // pulsos más cortos casi no se sienten
const CHUNK_MS = 1500;  // cada cuánto se arma un bloque nuevo (≤ 99 tramos, ≤ 10 s)
const HOLD_MS = 3000;   // tiempo presionando la esquina para mostrar el teclado
const IDLE_MS = 20000;  // teclado/controles se ocultan solos tras este tiempo sin uso

// ---------- Patrones: nivel(fase 0..1, nº de ciclo) → 0..1 ----------
const rand = (n) => { const x = Math.sin(n * 12.9898) * 43758.5453; return 0.25 + 0.75 * (x - Math.floor(x)); };

const PATTERNS = [
  { id: 'constante', name: 'Constante', cycle: 1000, level: () => 1 },
  { id: 'pulso',     name: 'Pulso',     cycle: 900,  level: (p) => (p < 0.5 ? 1 : 0) },
  { id: 'ola',       name: 'Ola',       cycle: 4000, level: (p) => 0.15 + 0.85 * (0.5 - 0.5 * Math.cos(2 * Math.PI * p)) },
  { id: 'latido',    name: 'Latido',    cycle: 1300, level: (p) => ((p < 0.1 || (p >= 0.18 && p < 0.3)) ? 1 : 0) },
  { id: 'escalera',  name: 'Escalera',  cycle: 6000, level: (p) => (Math.floor(p * 4) + 1) / 4 },
  { id: 'aleatorio', name: 'Aleatorio', cycle: 450,  level: (p, n) => rand(n) },
  { id: 'tease',     name: 'Tease',     cycle: 9000, level: (p) => (p < 0.55 ? p / 0.55 : p < 0.7 ? 1 : 0) },
];

// velocidad 1..5 → multiplicador 0,5× .. 2× (3 = normal)
const speedFactor = (s) => 2 ** ((s - 3) / 2);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, f) => a + (b - a) * f;
const $ = (id) => document.getElementById(id);

// ---------- Estado (solo en memoria) ----------
const ui = { pattern: 'ola' };
let sess = null;        // sesión activa
let pin = null;         // código: existe solo mientras dura la sesión
let testTimer = null;

// ---------- Motor de vibración ----------
/** Nivel (intensidad %, velocidad) en el momento rampT de la rampa. */
function levelAt(s, rampT) {
  let i = s.i0, v = s.s0;
  if (s.prog) {
    const f = clamp(rampT / s.rampMs, 0, 1);
    i = lerp(s.i0, s.i1, f);
    v = lerp(s.s0, s.s1, f);
  }
  return { intensity: clamp(i + s.iOff, 10, 100), speed: clamp(v + s.sOff, 1, 5) };
}

/** Construye un bloque [on, off, on, off...] de CHUNK_MS a partir del momento actual. */
function buildChunk(s) {
  const out = [];
  const push = (on, ms) => {
    if (ms <= 0) return;
    if (!out.length) { if (!on) out.push(0); out.push(ms); return; }
    const lastIsOn = out.length % 2 === 1;
    if (lastIsOn === on) out[out.length - 1] += ms; else out.push(ms);
  };
  const pat = PATTERNS.find((p) => p.id === s.pattern);

  for (let k = 0; k < CHUNK_MS; k += SLOT_MS) {
    const { intensity, speed } = levelAt(s, s.rampT + (s.held ? 0 : k));
    const cyc = pat.cycle / speedFactor(speed);
    const t = s.patT + k;
    const lvl = pat.level((t % cyc) / cyc, Math.floor(t / cyc));
    // Si el patrón pide vibrar, nunca bajar de un mínimo perceptible
    const a = lvl <= 0.02 ? 0 : Math.max(0.12, lvl * (intensity / 100));

    if (a >= 0.95) push(true, SLOT_MS);
    else if (a === 0) push(false, SLOT_MS);
    else {
      const on = clamp(Math.round(SLOT_MS * a), MIN_ON_MS, SLOT_MS - 8);
      push(true, on);
      push(false, SLOT_MS - on);
    }
  }
  return out;
}

function tick() {
  if (!sess || !sess.running || document.hidden) return;
  navigator.vibrate?.(buildChunk(sess));
  sess.patT += CHUNK_MS;
  sess.activeMs += CHUNK_MS;
  if (!sess.held) sess.rampT += CHUNK_MS;

  if (sess.activeMs >= sess.durationMs) { finish(); return; }

  sess.nextAt += CHUNK_MS;
  sess.timer = setTimeout(tick, Math.max(0, sess.nextAt - performance.now()));
}

function runEngine() {
  clearTimeout(sess.timer);
  sess.running = true;
  sess.nextAt = performance.now();
  tick();
}

function stopEngine() {
  if (sess) { clearTimeout(sess.timer); sess.running = false; }
  navigator.vibrate?.(0);
}

// ---------- Lectura de la configuración ----------
function readSettings() {
  return {
    pattern: ui.pattern,
    i0: +$('intensity').value,
    s0: +$('speed').value,
    prog: $('progOn').checked,
    i1: +$('intensityEnd').value,
    s1: +$('speedEnd').value,
    rampMs: +$('ramp').value * 60000,
    durationMs: +$('duration').value * 60000,
    iOff: 0, sOff: 0,
    patT: 0, rampT: 0, activeMs: 0,
    held: false, running: false, paused: false, finished: false,
    timer: null, nextAt: 0, wake: null,
  };
}

// ---------- Pantalla de configuración ----------
function renderPatterns() {
  const box = $('patterns');
  box.innerHTML = '';
  for (const p of PATTERNS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = p.name;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(p.id === ui.pattern));
    b.addEventListener('click', () => { ui.pattern = p.id; renderPatterns(); });
    box.append(b);
  }
}

function bindOutputs() {
  const pairs = [
    ['intensity', 'intOut', (v) => `${v} %`],
    ['speed', 'spdOut', (v) => v],
    ['intensityEnd', 'intEndOut', (v) => `${v} %`],
    ['speedEnd', 'spdEndOut', (v) => v],
    ['ramp', 'rampOut', (v) => `${v} min`],
    ['duration', 'durOut', (v) => `${v} min`],
  ];
  for (const [inp, out, fmt] of pairs) {
    const update = () => { $(out).textContent = fmt($(inp).value); };
    $(inp).addEventListener('input', update);
    update();
  }
  $('progOn').addEventListener('change', () => { $('progBox').hidden = !$('progOn').checked; });
}

function testVibration() {
  if (testTimer) return;
  sess = readSettings();
  sess.prog = false;
  sess.durationMs = 5000;
  sess.isTest = true;
  $('testBtn').disabled = true;
  runEngine();
  testTimer = setTimeout(() => { stopEngine(); sess = null; testTimer = null; $('testBtn').disabled = false; }, 5000);
}

// ---------- Inicio y fin de sesión ----------
async function startSession() {
  const value = $('pin').value;
  if (!/^\d{4}$/.test(value)) { $('pinError').hidden = false; $('pin').focus(); return; }
  $('pinError').hidden = true;

  if (testTimer) { clearTimeout(testTimer); testTimer = null; stopEngine(); $('testBtn').disabled = false; }

  pin = value;
  $('pin').value = '';          // borrar del formulario
  sess = readSettings();

  $('setup').hidden = true;
  $('lock').hidden = false;
  showOnly(null);

  try { await document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }); } catch { /* opcional */ }
  await keepAwake();
  history.pushState({ locked: true }, '');
  runEngine();
}

function finish() {
  stopEngine();
  sess.finished = true;
  releaseWake();                 // ya puede apagarse la pantalla
  updateStatus();
}

function endSession() {
  stopEngine();
  releaseWake();
  sess = null;
  pin = null;
  clearTimeout(idleTimer);
  $('lock').hidden = true;
  $('setup').hidden = false;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

// ---------- Pantalla encendida (Wake Lock) ----------
async function keepAwake() {
  if (!sess || sess.wake || sess.finished || !('wakeLock' in navigator)) return;
  try {
    sess.wake = await navigator.wakeLock.request('screen');
    sess.wake.addEventListener('release', () => { if (sess) sess.wake = null; });
  } catch { /* p. ej. batería baja: el sistema lo niega */ }
}

function releaseWake() {
  if (sess?.wake) { sess.wake.release().catch(() => {}); sess.wake = null; }
}

document.addEventListener('visibilitychange', () => {
  if (!sess || sess.isTest) return;
  if (document.hidden) {
    clearTimeout(sess.timer);     // el navegador corta la vibración en segundo plano
    navigator.vibrate?.(0);
  } else {
    keepAwake();
    if (sess.running) runEngine();
  }
});

// ---------- Bloqueo: esquina, teclado y controles ----------
let holdTimer = null;
let idleTimer = null;
let typed = '';

/** Muestra solo uno: null (negro), 'pinPad' o 'controls'. */
function showOnly(which) {
  $('pinPad').hidden = which !== 'pinPad';
  $('controls').hidden = which !== 'controls';
  $('holdZone').hidden = which !== null;
  typed = '';
  renderDots();
  clearTimeout(idleTimer);
  if (which) idleTimer = setTimeout(() => showOnly(null), IDLE_MS);
  if (which === 'controls') updateStatus();
}

function bumpIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => showOnly(null), IDLE_MS);
}

const zone = $('holdZone');
zone.addEventListener('pointerdown', (e) => {
  try { zone.setPointerCapture(e.pointerId); } catch { /* sin captura: igual funciona */ }
  zone.classList.add('holding');
  holdTimer = setTimeout(() => { zone.classList.remove('holding'); showOnly('pinPad'); }, HOLD_MS);
});
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  zone.addEventListener(ev, () => { clearTimeout(holdTimer); zone.classList.remove('holding'); });
}

function renderDots() {
  [...$('pinDots').children].forEach((d, i) => d.classList.toggle('on', i < typed.length));
}

$('pinPad').querySelector('.keys').addEventListener('click', (e) => {
  const k = e.target.closest('button')?.dataset.k;
  if (!k) return;
  bumpIdle();
  if (k === 'close') { showOnly(null); return; }
  if (k === 'back') { typed = typed.slice(0, -1); renderDots(); return; }
  if (typed.length >= 4) return;
  typed += k;
  renderDots();
  if (typed.length === 4) {
    if (typed === pin) { showOnly('controls'); }
    else {
      const dots = $('pinDots');
      dots.classList.remove('shake'); void dots.offsetWidth; dots.classList.add('shake');
      setTimeout(() => { typed = ''; renderDots(); }, 300);
    }
  }
});

$('panicBtn').addEventListener('click', () => {
  if (!sess) return;
  stopEngine();
  sess.paused = true;
  showOnly(null);
});

// Controles
function updateStatus() {
  if (!sess) return;
  const left = Math.max(0, sess.durationMs - sess.activeMs);
  const mm = String(Math.floor(left / 60000)).padStart(2, '0');
  const ss = String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
  const state = sess.finished ? 'Sesión terminada' : sess.paused ? 'En pausa' : 'Vibrando';
  $('status').textContent = `${state} · ${mm}:${ss} restantes`;

  const { intensity, speed } = levelAt(sess, sess.rampT);
  const pat = PATTERNS.find((p) => p.id === sess.pattern).name;
  $('levelInfo').textContent = `${pat} · ${Math.round(intensity)} % · velocidad ${speed.toFixed(1)}`;

  $('pauseBtn').textContent = sess.paused ? 'Reanudar' : 'Pausar';
  $('pauseBtn').disabled = sess.finished;
  $('holdBtn').disabled = !sess.prog || sess.finished;
  $('holdBtn').classList.toggle('active', sess.held);
  $('holdBtn').textContent = sess.held ? 'Nivel fijo ✓' : 'Mantener nivel';
}
setInterval(() => { if (!$('controls').hidden) updateStatus(); }, 1000);

$('pauseBtn').addEventListener('click', () => {
  bumpIdle();
  if (sess.paused) { sess.paused = false; keepAwake(); runEngine(); }
  else { sess.paused = true; stopEngine(); }
  updateStatus();
});
$('holdBtn').addEventListener('click', () => { bumpIdle(); sess.held = !sess.held; updateStatus(); });
$('stepUpBtn').addEventListener('click', () => { bumpIdle(); sess.iOff += 10; sess.sOff += 0.5; updateStatus(); });
$('stepDownBtn').addEventListener('click', () => { bumpIdle(); sess.iOff -= 10; sess.sOff -= 0.5; updateStatus(); });
$('relockBtn').addEventListener('click', () => showOnly(null));
$('endBtn').addEventListener('click', endSession);

// Bloqueo de gestos: menú contextual, botón atrás, y volver a pantalla completa al tocar
$('lock').addEventListener('contextmenu', (e) => e.preventDefault());
$('lock').addEventListener('pointerdown', () => {
  if (!document.fullscreenElement) document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
});
window.addEventListener('popstate', () => {
  if (sess && !sess.isTest) history.pushState({ locked: true }, '');
});

// ---------- Arranque ----------
if (!('vibrate' in navigator)) $('noVibrate').hidden = false;
renderPatterns();
bindOutputs();
$('testBtn').addEventListener('click', testVibration);
$('startBtn').addEventListener('click', startSession);
