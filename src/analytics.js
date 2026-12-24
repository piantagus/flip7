// Registro de uso anónimo. Nunca guarda nombres, mails ni puntajes: solo qué botón o pantalla.
// Si algo falla (sin wifi, base pausada) se descarta en silencio: jamás interrumpe la partida.

const PROD_HOST = 'flip7-piantapp.vercel.app';
const VISIT_GAP_MS = 30 * 60 * 1000;
const FLUSH_MS = 5000;
const MAX_QUEUE = 200;

/**
 * Todos los botones que se miden, en orden de pantalla. La lista existe para poder mostrar los que
 * NADIE toca (un botón sin clics no genera eventos). Al sumar un botón: `data-track="id"` (o la prop
 * `track` en Btn/OptionRow/HeaderBar), agregarlo acá y sumar `trk_<id>` en LEX (es y en).
 */
export const TRACKED = [
  'home.new_game', 'home.rankings', 'home.history', 'home.players', 'home.rules', 'home.language', 'home.account',
  'setup.start', 'setup.repeat_last', 'setup.repeat_locked', 'setup.add_name', 'setup.pick_saved', 'setup.selected_list',
  'target.preset', 'target.custom', 'target.confirm', 'target.cancel',
  'game.close_round', 'game.score_cell', 'game.bust', 'game.keypad_digits', 'game.keypad_cards', 'game.round_header', 'game.options',
  'options.target', 'options.edit_round', 'options.add_player', 'options.reset', 'options.rules', 'options.leave',
  'gameover.replay', 'gameover.home', 'gameover.same_players', 'gameover.edit_players',
  'rankings.tab', 'rankings.filter',
  'history.filter', 'history.delete', 'history.delete_locked',
  'players.actions', 'players.rename', 'players.delete',
  'nav.back',
];

const memory = {};
function store(area, key, value) {
  try {
    if (value === undefined) return window[area].getItem(key);
    window[area].setItem(key, value);
  } catch {
    if (value === undefined) return memory[key] ?? null;
    memory[key] = value;
  }
  return value;
}

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // randomUUID no existe en http:// (ej. probando desde el celu por la red local)
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const ANALYTICS_ENV = window.location.hostname === PROD_HOST ? 'production'
  : window.location.hostname.endsWith('.vercel.app') ? 'preview' : 'dev';

let config = null;
let queue = [];
let timer = null;
let lastScreen = null;

function deviceId() {
  return store('localStorage', 'flip7_device_id') || store('localStorage', 'flip7_device_id', uuid());
}

function flush() {
  clearTimeout(timer); timer = null;
  if (!config || queue.length === 0) return;
  const rows = queue; queue = [];
  fetch(`${config.url}/rest/v1/analytics_events`, {
    method: 'POST',
    keepalive: true, // termina de enviarse aunque se cierre la app
    headers: { apikey: config.key, Authorization: `Bearer ${config.key}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(rows),
  }).catch(() => {});
}

function push(kind, name) {
  if (!config) return;
  const now = Date.now();
  let visit = store('sessionStorage', 'flip7_visit_id');
  const last = Number(store('sessionStorage', 'flip7_visit_last')) || 0;
  const isNew = !visit || now - last > VISIT_GAP_MS;
  if (isNew) visit = store('sessionStorage', 'flip7_visit_id', uuid());
  store('sessionStorage', 'flip7_visit_last', String(now));

  const row = (k, n) => ({
    occurred_at: new Date(now).toISOString(), kind: k, name: n,
    visit_id: visit, device_id: deviceId(), lang: config.lang, env: ANALYTICS_ENV,
  });
  if (isNew) {
    queue.push(row('open', 'app'));
    // Volvió después de un rato sin cambiar de pantalla: la visita nueva arranca donde estaba.
    if (kind !== 'screen' && lastScreen) queue.push(row('screen', lastScreen));
  }
  queue.push(row(kind, name));
  if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
  if (!timer) timer = setTimeout(flush, FLUSH_MS);
}

/** Arranca el registro. Devuelve la función que lo apaga (para el cleanup del useEffect). */
export function startAnalytics({ url, key }) {
  config = { url, key, lang: config?.lang ?? 'es' };
  const onClick = (e) => {
    const id = e.target.closest?.('[data-track]')?.dataset.track;
    if (id) push('click', id);
  };
  const onHide = () => { if (document.visibilityState === 'hidden') flush(); };
  document.addEventListener('click', onClick, true);
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', flush);
  return () => {
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', flush);
  };
}

export function setAnalyticsLang(lang) { if (config) config.lang = lang; }

export function trackScreen(name) {
  if (name === lastScreen) return;
  lastScreen = name;
  push('screen', name);
}

/** 'start' | 'finish' | 'abandon' */
export function trackGame(name) { push('game', name); }
