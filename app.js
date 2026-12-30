import { Terminal } from './xterm.mjs';
import { FitAddon } from './addon-fit.mjs';
import { WebglAddon } from './addon-webgl.mjs';
import { Unicode11Addon } from './addon-unicode11.mjs';
import { WebLinksAddon } from './addon-web-links.mjs';
import { setUp } from './account.js';
import { findMenu } from './menu.js';
import { Host, fetchCode, parseLink } from './net.js';
import { RELAY } from './relay.js';

// Inside the page of another, its owner could guide the clicks.
if (window.top !== window) {
  document.body.replaceChildren();
  throw new Error('Mantine no se abre dentro de otra página');
}

const $ = (s) => document.querySelector(s);
const body = document.body;
const touch = matchMedia('(pointer: coarse)').matches;
const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform);
body.classList.toggle('touch', touch);
/** The list and the terminal take turns on screen. */
const narrow = matchMedia('(max-width: 720px)');

const store = {
  get: (k, d) => JSON.parse(localStorage.getItem(`mantine.${k}`) ?? 'null') ?? d,
  set: (k, v) => localStorage.setItem(`mantine.${k}`, JSON.stringify(v)),
};

// Accounts used to hand out keys through the relay; those no longer work.
let creds = store.get('hosts', []).filter((c) => !c.account);
/** Every computer in sight, each with its own connection. */
let computers = [];
/** Those of the account; the ones not reached from here are listed apart. */
let away = [];
/** The session on screen: its computer and its number there. */
let active = null;
let current = null;
let fontSize = store.get('font', touch ? 12 : 13);
const views = new Map();

function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('on'), 2600);
}

function el(tag, props = {}, ...children) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

const short = (p, home) => (home && (p === home || /^[\\/]/.test(p.slice(home.length))) && p.startsWith(home) ? `~${p.slice(home.length)}` : p);
const device = /iPhone|iPad|Android/.exec(navigator.userAgent)?.[0] ?? 'Navegador';
const LABEL = { working: 'trabajando', waiting: 'te espera', done: 'listo', exited: 'detenida', idle: '' };

function ago(t) {
  const s = Date.now() / 1000 - t;
  if (s < 60) return 'ahora';
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86400)} d`;
}

// Hosts ---------------------------------------------------------------------

function saveCred(c) {
  creds = [...creds.filter((x) => x.host !== c.host), c];
  store.set('hosts', creds);
}

/** Follows the list of keys: connects to the new ones and drops the rest. */
function start() {
  $('#welcome').hidden = creds.length > 0;
  $('#app').hidden = creds.length === 0;
  const before = computers;
  computers = creds.map((cred) => {
    const c = before.find((x) => x.key === cred.host);
    if (c?.cred.device !== cred.device) return connect(cred);
    c.name = cred.name;
    return c;
  });
  for (const c of before) if (!computers.includes(c)) drop(c);
  render();
}

function connect(cred) {
  const c = { key: cred.host, name: cred.name, cred, state: 'connecting', latency: null, home: '', sessions: [] };
  c.host = new Host({ ...cred }, {
    name: device,
    status: (state) => status(c, state),
    event: (m) => event(c, m),
    latency: (ms) => { c.latency = Math.max(1, Math.round(ms)); render(); },
    rotate: (secret) => { c.cred = { ...c.cred, secret }; saveCred(c.cred); },
    output: (sid, end, bytes, snap) => views.get(id(c, sid))?.output(end, bytes, snap),
    size: (sid, cols, rows) => views.get(id(c, sid))?.sized(cols, rows),
  });
  return c;
}

function drop(c) {
  if (active === c) leave();
  c.host.close();
  c.sessions = [];
  prune(c);
}

const id = (c, sid) => `${c.key}/${sid}`;
const session = (c = active, sid = current) => c?.sessions.find((s) => s.sid === sid);

/** Closes the terminals of sessions that no longer exist. */
function prune(c) {
  for (const [key, v] of views) {
    if (v.c !== c || session(c, v.sid)) continue;
    if (v === view()) leave();
    v.dispose();
    views.delete(key);
  }
}

const renewed = new Set();
function status(c, state) {
  c.state = state;
  if (state !== 'online') c.latency = null;
  render();
  if (state === 'online' && c === active) attach(view());
  // From now on it can introduce this browser to the others.
  if (state === 'online') account.check();
  // Another one can introduce this browser again.
  if (state === 'denied' && c.cred.member && !renewed.has(c.key)) {
    renewed.add(c.key);
    creds = creds.filter((x) => x.host !== c.key);
    store.set('hosts', creds);
    account.check();
  }
}

function event(c, m) {
  if (m.ev === 'hello') {
    c.home = m.home;
    render();
  } else if (m.ev === 'sessions') {
    announce(c, m.list);
    c.sessions = m.list.sort((a, b) => (a.state === 'exited') - (b.state === 'exited') || a.created - b.created || a.sid - b.sid);
    prune(c);
    render();
    comeBack(c);
  } else if (m.ev === 'error') toast(m.message);
}

// Phones throw away pages in the background: it opens again where it was.
const place = touch ? localStorage : sessionStorage;
let pending = JSON.parse(place.getItem('mantine.open') ?? 'null');
function comeBack(c) {
  if (pending?.key !== c.key) return;
  const { sid } = pending;
  pending = null;
  if (!active && session(c, sid)) open(c, sid);
}

// Notices for a computer with the tab in the background.
function announce(c, list) {
  if (!document.hidden || !store.get('notify', false) || !('Notification' in window)) return;
  for (const s of list) {
    const before = session(c, s.sid)?.state;
    if (!before || before === s.state) continue;
    const text = { waiting: 'Claude necesita tu respuesta', done: 'Claude terminó' }[s.state];
    if (!text) continue;
    try {
      const n = new Notification(`${s.name} · ${c.name}`, { body: text, tag: id(c, s.sid) });
      n.onclick = () => { window.focus(); open(c, s.sid); n.close(); };
    } catch { /* Mobile browsers only allow this from a service worker. */ }
  }
}

// List ----------------------------------------------------------------------

const where = (c, s) => (s.wsl ? `${s.wsl}: ${s.cwd}` : short(s.cwd, c.home));
const PROBLEM = {
  denied: 'Este dispositivo ya no está autorizado. Vincúlalo de nuevo.',
  unsupported: 'Este navegador no es compatible: actualízalo.',
  refused: 'No admite navegadores ni teléfonos. Se activa en Ajustes, en esa computadora.',
  unlinked: 'Pulsa su nombre para vincularla con un código.',
};
const DETAIL = { connecting: 'conectando…', offline: 'sin conexión', denied: 'sin autorización', unsupported: '', refused: '', unlinked: 'sin vincular' };

/** Puts the children in place, touching nothing if they already are: moving a
 *  button while it is pressed would lose the click. */
function arrange(parent, nodes) {
  if (parent.children.length !== nodes.length || nodes.some((n, i) => parent.children[i] !== n)) parent.replaceChildren(...nodes);
}

const groups = new Map();
function group(c) {
  let g = groups.get(c.key);
  if (!g) {
    g = el('section');
    g.label = el('button', { className: 'name', title: 'Dispositivos vinculados', onclick: () => (g.c.state === 'unlinked' ? account.enterCode() : devicesOf(g.c)) });
    g.detail = el('small');
    g.add = el('button', { className: 'icon add', title: 'Nueva sesión aquí', onclick: () => newSession(g.c) });
    g.add.setAttribute('aria-label', 'Nueva sesión aquí');
    g.add.innerHTML = '<svg viewBox="0 0 20 20"><path d="M10 4.5v11M4.5 10h11"/></svg>';
    g.head = el('header', {}, el('i'), g.label, g.detail, g.add);
    g.note = el('p');
    g.rows = new Map();
    groups.set(c.key, g);
  }
  g.c = c;
  g.dataset.state = c.state;
  g.label.textContent = c.name;
  g.add.disabled = c.state !== 'online';
  g.label.disabled = g.add.disabled && c.state !== 'unlinked';
  g.detail.textContent = c.latency ? `${c.latency} ms` : DETAIL[c.state] ?? '';
  const empty = c.state === 'online' && !c.sessions.length ? 'Sin sesiones' : '';
  g.note.textContent = PROBLEM[c.state] ?? empty;
  const rows = c.sessions.map((s) => {
    const b = g.rows.get(s.sid) ?? el('button', { className: 'session', onclick: () => open(g.c, s.sid) },
      el('i'), el('strong'), el('small'), el('span'));
    b.at = [c, s.sid];
    b.dataset.state = s.state;
    b.setAttribute('aria-current', c === active && s.sid === current);
    const [, name, state, detail] = b.children;
    name.textContent = s.name;
    state.textContent = LABEL[s.state];
    // Shells only repeat user and folder in their title.
    const titled = s.kind !== 'shell' && s.state !== 'exited' && s.title && s.title !== 'Claude Code';
    detail.textContent = titled ? `${s.wsl ? `${s.wsl} · ` : ''}${s.title}` : where(c, s);
    return [s.sid, b];
  });
  g.rows = new Map(rows);
  arrange(g, [g.head, ...(g.note.textContent ? [g.note] : []), ...g.rows.values()]);
  return g;
}

function render() {
  const off = away.filter((x) => !computers.some((c) => c.key === x.host));
  // What an introduction that failed said is the only sign of the reason.
  const all = [...computers, ...off.map((x) => ({ key: x.host, name: x.name, state: !x.online ? 'offline' : /navegadores/.test(x.why) ? 'refused' : 'unlinked', sessions: [] }))];
  for (const key of groups.keys()) if (!all.some((c) => c.key === key)) groups.delete(key);
  arrange($('#sessions'), all.map(group));
  $('#open-new').disabled = !computers.some((c) => c.state === 'online');

  const waiting = computers.flatMap((c) => c.sessions).filter((s) => s.state === 'waiting').length;
  document.title = waiting ? `(${waiting}) Mantine` : 'Mantine';
  const s = session();
  body.classList.toggle('attached', !!s && s.state !== 'exited');
  body.classList.toggle('claude', s?.kind === 'claude');
  const others = waiting - (s?.state === 'waiting');
  $('#back b').textContent = others || '';
  showKeys();
  showSend();
  $('#empty').hidden = !!s;
  $('#open-menu').hidden = !s;
  $('#heading strong').textContent = s?.name ?? '';
  const link = active?.state === 'online' ? '' : `${DETAIL[active?.state] ?? ''} · `;
  $('#heading span').textContent = s ? `${link}${active.name} · ${where(active, s)}` : '';
  $('#stopped').hidden = s?.state !== 'exited';
  if (s) {
    $('#stopped p').textContent = s.code ? `La sesión terminó con código ${s.code}.` : 'La sesión está detenida.';
    $('#restart').textContent = s.kind === 'claude' ? 'Retomar conversación' : 'Abrir de nuevo';
    const talk = s.kind === 'claude';
    message.placeholder = talk ? 'Escribe a Claude' : 'Escribe un comando';
    // Correcting a command breaks it.
    message.autocapitalize = talk ? 'sentences' : 'off';
    message.spellcheck = talk;
    message.setAttribute('autocorrect', talk ? 'on' : 'off');
    message.enterKeyHint = talk ? 'enter' : 'send';
  }
}

// Terminal ------------------------------------------------------------------

const theme = {
  background: '#0f1217', foreground: '#dde2ea', cursor: '#dde2ea', cursorAccent: '#0f1217',
  selectionBackground: '#33415c',
  black: '#1b1f27', red: '#f2777a', green: '#8fd18b', yellow: '#f0c674',
  blue: '#7aa8f0', magenta: '#c99ae8', cyan: '#6fcfd0', white: '#c9cfd9',
  brightBlack: '#5b6474', brightRed: '#ff9a9c', brightGreen: '#b0e8ac', brightYellow: '#ffdb94',
  brightBlue: '#a3c5ff', brightMagenta: '#dfb9f7', brightCyan: '#98e6e6', brightWhite: '#f4f6fa',
};

class View {
  constructor(c, sid) {
    this.c = c;
    this.sid = sid;
    this.end = null;
    this.up = 0;
    this.copied = null;
    this.gone = new AbortController();
    this.el = el('div', { className: 'view' });
    $('#stage').append(this.el);
    const term = (this.term = new Terminal({
      theme, fontSize, allowProposedApi: true, scrollback: 5000, macOptionIsMeta: false,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono'),
      cursorBlink: false, smoothScrollDuration: 0,
      macOptionClickForcesSelection: true, rightClickSelectsWord: true,
      // Room for two more columns: fingers do not use the bar.
      ...(touch && { overviewRuler: { width: 1 } }),
    }));
    this.fit = new FitAddon();
    term.loadAddon(this.fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    term.loadAddon(new WebLinksAddon((_, uri) => window.open(uri, '_blank', 'noopener')));
    this.muteReplies();
    term.open(this.el);
    if (touch) {
      term.textarea.inputMode = 'none';
      // Without a keyboard there is nothing to type here, and iOS shows its bar.
      term.textarea.addEventListener('focus', () => { if (!direct) term.textarea.blur(); });
      this.gestures();
    } else this.mouse();
    term.attachCustomKeyEventHandler((e) => this.key(e));
    term.onData((d) => this.type(d));
    term.onBinary((d) => c.host.input(sid, Uint8Array.from(d, (c) => c.charCodeAt(0))));
    term.onScroll(() => this.scrolled());
  }

  /** The host answers terminal queries; a second answer would be typed. */
  muteReplies() {
    const p = this.term.parser;
    const yes = () => true;
    for (const id of [
      { final: 'c' }, { prefix: '>', final: 'c' }, { prefix: '=', final: 'c' },
      { final: 'n' }, { prefix: '?', final: 'n' }, { prefix: '>', final: 'q' }, { prefix: '?', final: 'u' },
      { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' },
    ]) p.registerCsiHandler(id, yes);
    p.registerCsiHandler({ final: 't' }, yes);
    p.registerDcsHandler({ intermediates: '$', final: 'q' }, yes);
    for (const n of [4, 10, 11, 12]) p.registerOscHandler(n, (d) => d.includes('?'));
    p.registerOscHandler(52, (d) => {
      const data = d.slice(d.indexOf(';') + 1);
      if (data !== '?' && this === view()) {
        const text = new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
        this.copied = text;
        this.copy(text);
      }
      return true;
    });
  }

  /** Some browsers only copy right after a click or a key. */
  copy(text) {
    const later = () => { if (!touch) toast(`Presiona ${mac ? '⌘C' : 'Ctrl+C'} para copiar lo seleccionado`); };
    if (!navigator.clipboard) return later();
    navigator.clipboard.writeText(text).then(() => toast('Copiado'), later);
  }

  /** What is selected here, or by the program itself, as Claude does. */
  selected() {
    return this.term.getSelection() || this.copied || '';
  }

  async paste() {
    try {
      this.term.paste(await navigator.clipboard.readText());
    } catch {
      toast(`El navegador no dio permiso: usa ${mac ? '⌘V' : 'Ctrl+V'}`);
    }
    this.term.focus();
  }

  /** Selecting is enough to copy, and the right button opens a menu. */
  mouse() {
    let selecting = false;
    this.el.addEventListener('mousedown', (e) => {
      if (e.button === 0) selecting = true;
      // It is for the menu, not for the program.
      if (e.button === 2) e.stopPropagation();
    }, true);
    window.addEventListener('mouseup', (e) => {
      if (e.button !== 0 || !selecting) return;
      selecting = false;
      const text = this === view() && this.term.getSelection();
      if (text) this.copy(text);
    }, { signal: this.gone.signal });
    // Before the terminal, which selects the word under the pointer.
    this.el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (this.copied) e.stopPropagation();
      setTimeout(() => openEdit(e));
    }, true);
  }

  key(e) {
    if (e.type !== 'keydown') return !(e.key === 'Enter' && e.shiftKey);
    const letter = e.altKey || !(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey) ? '' : e.key.toLowerCase();
    if (letter === 'c') {
      const text = this.selected();
      if (text) {
        this.copy(text);
        // Once: the next Ctrl+C is for the program.
        if (!mac) {
          this.term.clearSelection();
          this.copied = null;
        }
      }
      if (!text && !e.shiftKey) return true;
      e.preventDefault();
      return false;
    }
    // The browser pastes in the terminal by itself.
    if (letter === 'v') return false;
    if (letter === 'a' && (mac || e.shiftKey)) {
      this.term.selectAll();
      e.preventDefault();
      return false;
    }
    if (e.key === 'Enter' && e.shiftKey) {
      this.type('\x1b\r');
      e.preventDefault();
      return false;
    }
    if (e.ctrlKey && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      step(e.key === 'ArrowUp' ? -1 : 1);
      e.preventDefault();
      return false;
    }
    return true;
  }

  type(data) {
    // Moving the pointer over the terminal is not using it.
    const moving = /^\x1b\[<(3[2-9]|[45]\d);/.test(data);
    if (!moving && !/^\x1b\[(<0;\d+;\d+m|[IO])$/.test(data)) this.copied = null;
    if (!moving) this.claimSize();
    if (!this.c.host.input(this.sid, data)) toast('Sin conexión: no se envió');
  }

  /** The device in use sets the size; the others just follow. */
  claimSize() {
    const d = this.fit.proposeDimensions();
    if (!d || !(d.cols > 1)) return;
    if (d.cols !== this.cols || d.rows !== this.rows) {
      this.cols = d.cols;
      this.rows = d.rows;
      this.c.host.resize(this.sid, d.cols, d.rows);
    }
  }

  dims() {
    const d = this.fit.proposeDimensions();
    return d && d.cols > 1 ? d : { cols: 80, rows: 24 };
  }

  sized(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    // Goes through the write queue to stay in order with the output.
    this.term.write('', () => {
      this.term.resize(cols, rows);
      this.checkFit();
      this.settle();
    });
  }

  checkFit() {
    const d = this.dims();
    const foreign = d.cols !== this.cols || d.rows !== this.rows;
    this.el.classList.toggle('foreign', foreign);
    clearTimeout(this.offering);
    if (!foreign && this === view()) $('#fit').hidden = true;
    // A phone takes its size back when touched, without a button. Elsewhere it
    // waits: while the window changes, the sizes differ for a moment.
    if (foreign && !touch) this.offering = setTimeout(() => { if (this === view()) $('#fit').hidden = false; }, 400);
  }

  output(end, bytes, snap) {
    this.end = end;
    if (snap) this.term.write('\x1bc');
    this.term.write(bytes, () => {
      this.done = end;
      // Grouping keeps confirmations from outnumbering the output.
      this.acking ??= setTimeout(() => {
        this.acking = null;
        this.c.host.ack(this.sid, this.done);
      }, 16);
      if (snap) this.scrolled();
      this.settle();
    });
  }

  /** After the screen changes: what it asks and which part is in sight. */
  settle() {
    if (!touch) return;
    this.shift();
    this.settling ??= setTimeout(() => {
      this.settling = null;
      if (this !== view()) return;
      // Programs erase before drawing again: only what is still there at a
      // second look counts, or the buttons would come and go.
      const now = `${this.busy()} ${signature(this.menu())}`;
      if (now === this.seen) {
        ask();
        showSend();
      } else {
        this.seen = now;
        this.settle();
      }
    }, 90);
  }

  /** The terminal keeps its size when the keyboard or the answers cover part
   *  of it, so the program does not redraw: it only moves up. It goes back
   *  down later, because programs erase the end before drawing it again. */
  shift(now = false) {
    if (!touch || !base) return;
    this.el.style.height = `${base}px`;
    const { rows, buffer: { active: b } } = this.term;
    const cell = this.cell();
    let last = rows - 1;
    while (last > b.cursorY && !b.getLine(b.baseY + last)?.translateToString(true)) last--;
    const hidden = Math.min(base, (last + 2) * cell) - $('#stage').clientHeight + 6;
    // Going back through the output, the first lines have to be reachable.
    const back = b.type === 'normal' && b.viewportY < b.baseY;
    const up = Math.round(Math.max(0, Math.min(hidden, back ? b.viewportY * cell : Infinity)));
    if (now || back || up >= this.up) {
      clearTimeout(this.lowering);
      this.lowering = null;
      this.lift(up);
      return;
    }
    if (this.lowering) {
      this.peak = Math.max(this.peak, up);
      return;
    }
    // A couple of empty lines bother less than moving everything.
    const worth = (to) => this.up - to >= 3 * cell;
    if (!worth(up)) return;
    this.peak = up;
    this.lowering = setTimeout(() => {
      this.lowering = null;
      if (worth(this.peak)) this.lift(this.peak);
    }, 500);
  }

  lift(up) {
    if (up === this.up) return;
    this.up = up;
    this.el.style.transform = `translateY(${-up}px)`;
  }

  cell() {
    return this.el.querySelector('.xterm-screen').clientHeight / this.term.rows || 16;
  }

  /** Claude does not tell when it stops because of a rejection; its screen does. */
  busy() {
    const b = this.term.buffer.active;
    for (let i = 0; i < this.term.rows; i++) {
      if (b.getLine(b.baseY + i)?.translateToString(true).includes('esc to interrupt')) return true;
    }
    return false;
  }

  menu() {
    const b = this.term.buffer.active;
    return findMenu(Array.from({ length: this.term.rows }, (_, i) => {
      const line = b.getLine(b.baseY + i);
      const text = line?.translateToString(true) ?? '';
      const cell = line?.getCell(/[^\s\d.❯›│]/.exec(text)?.index ?? 0);
      return { text, color: cell && `${cell.getFgColor()} ${cell.isDim()}` };
    }));
  }

  /** The output as text, without the cuts of the lines that did not fit. */
  text() {
    const b = this.term.buffer.active;
    const lines = [];
    for (let i = Math.max(0, b.length - 3000); i < b.length; i++) {
      const line = b.getLine(i);
      if (line.isWrapped && lines.length) lines[lines.length - 1] += line.translateToString(true);
      else lines.push(line.translateToString(true));
    }
    return lines.join('\n').trimEnd();
  }

  show() {
    this.el.classList.add('active');
    this.draw();
    this.scrolled();
    if (!touch) this.term.focus();
  }

  /** Without graphics letters have another width, so losing them would change
   *  the size of the session: they are asked for again. */
  draw() {
    if (this.gl && ![...this.el.querySelectorAll('canvas')].some((c) => c.getContext('webgl2')?.isContextLost())) return;
    this.gl?.dispose();
    this.gl = null;
    try {
      const gl = (this.gl = new WebglAddon());
      gl.onContextLoss(() => {
        if (this.gl !== gl) return;
        gl.dispose();
        this.gl = null;
        if (this === view() && !document.hidden) this.draw();
      });
      this.term.loadAddon(gl);
    } catch {
      this.gl = null;
    }
  }

  hide() {
    this.el.classList.remove('active');
    // Browsers allow few graphics contexts at once.
    this.gl?.dispose();
    this.gl = null;
  }

  scrolled() {
    if (this !== view()) return;
    this.shift();
    const b = this.term.buffer.active;
    $('#to-end').hidden = b.viewportY >= b.baseY;
  }

  /** Drag to scroll, pinch for the size of the text, hold to copy. */
  gestures() {
    let last = null;
    let rest = 0;
    let speed = 0;
    let glide = 0;
    let hold = 0;
    let pinch = null;
    const spread = ([a, b]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    const move = (px, at) => {
      rest += px;
      const { modes, buffer } = this.term;
      // Lines that programs move for each step of the wheel: this way what is
      // on screen goes along with the finger.
      const wheels = modes.mouseTrackingMode !== 'none';
      const unit = this.cell() * (!wheels ? 1 : session(this.c, this.sid)?.kind === 'claude' ? 2 : 3);
      const lines = Math.trunc(rest / unit);
      if (!lines) return;
      rest -= lines * unit;
      const times = Math.min(Math.abs(lines), 10);
      if (wheels) {
        const wheel = `\x1b[<${lines > 0 ? 65 : 64};${at.col};${at.row}M`;
        this.c.host.input(this.sid, wheel.repeat(times));
      } else if (buffer.active.type === 'alternate') {
        this.c.host.input(this.sid, (lines > 0 ? '\x1b[B' : '\x1b[A').repeat(times));
      } else this.term.scrollLines(lines);
      this.scrolled();
    };
    /** Programs scroll the part under the finger. */
    const under = (t) => {
      const box = this.el.querySelector('.xterm-screen').getBoundingClientRect();
      const part = (x, size, n) => Math.min(n, Math.max(1, Math.ceil((x / size) * n)));
      return { col: part(t.clientX - box.left, box.width, this.term.cols), row: part(t.clientY - box.top, box.height, this.term.rows) };
    };
    this.el.addEventListener('touchstart', (e) => {
      cancelAnimationFrame(glide);
      clearTimeout(hold);
      this.claimSize();
      if (e.touches.length === 2) {
        last = null;
        pinch = { from: spread(e.touches), size: fontSize };
        return;
      }
      const t = e.touches[0];
      last = { x: t.clientX, y: t.clientY, t: e.timeStamp, at: under(t), still: true };
      speed = rest = 0;
      hold = setTimeout(() => {
        last = null;
        showText();
      }, 550);
    }, { passive: true });
    this.el.addEventListener('touchmove', (e) => {
      if (pinch && e.touches.length === 2) {
        setFont(Math.round(pinch.size * (spread(e.touches) / pinch.from)));
        e.preventDefault();
        return;
      }
      const t = e.touches[0];
      if (!last || e.touches.length > 1) return;
      const dy = last.y - t.clientY;
      if (last.still && Math.hypot(last.x - t.clientX, dy) < 8) return;
      clearTimeout(hold);
      speed = speed * 0.6 + (dy / Math.max(1, e.timeStamp - last.t)) * 0.4;
      last = { ...last, x: t.clientX, y: t.clientY, t: e.timeStamp, still: false };
      move(dy, last.at);
      e.preventDefault();
    }, { passive: false });
    const end = (e) => {
      clearTimeout(hold);
      if (pinch) {
        if (!e.touches.length) {
          pinch = null;
          this.claimSize();
        }
        return;
      }
      if (!last) {
        // The finger was only holding: no click.
        e.preventDefault();
        return;
      }
      const { at, t, still } = last;
      last = null;
      if (still) {
        document.activeElement?.blur();
        return;
      }
      // A finger that stopped before leaving does not throw anything.
      if (e.timeStamp - t > 60) return;
      let before = performance.now();
      const tick = (now) => {
        move(speed * (now - before), at);
        speed *= 0.95 ** ((now - before) / 16);
        before = now;
        if (Math.abs(speed) > 0.03) glide = requestAnimationFrame(tick);
      };
      if (Math.abs(speed) > 0.2) glide = requestAnimationFrame(tick);
    };
    this.el.addEventListener('touchend', end, { passive: false });
    this.el.addEventListener('touchcancel', () => { clearTimeout(hold); last = pinch = null; });
  }

  dispose() {
    clearTimeout(this.acking);
    clearTimeout(this.settling);
    clearTimeout(this.lowering);
    clearTimeout(this.offering);
    this.gone.abort();
    this.gl?.dispose();
    this.term.dispose();
    this.el.remove();
  }
}

function attach(v) {
  if (!v || !v.c.host.ready || session(v.c, v.sid)?.state === 'exited') return;
  const { cols, rows } = v.dims();
  v.c.host.call('attach', { sid: v.sid, cols, rows, from: v.end, full: true }).catch((e) => {
    if (v.c.host.ready) toast(e.message);
  });
}

/** Stops following the session on screen, which stays ready to come back. */
function detach() {
  const v = view();
  if (!v) return;
  v.hide();
  if (v.c.host.ready) v.c.host.call('detach', { sid: v.sid }).catch(() => {});
}

function open(c, sid) {
  // The back gesture returns to the list instead of leaving the page.
  if (narrow.matches && body.dataset.view === 'list') history.pushState({ term: true }, '');
  body.dataset.view = 'term';
  if (active === c && current === sid) return;
  detach();
  setDirect(false);
  active = c;
  current = sid;
  store.set('last', c.key);
  place.setItem('mantine.open', JSON.stringify({ key: c.key, sid }));
  const key = id(c, sid);
  const v = views.get(key) ?? new View(c, sid);
  // The most recent go last.
  views.delete(key);
  views.set(key, v);
  for (const [old, w] of views) {
    if (views.size <= 6) break;
    w.dispose();
    views.delete(old);
  }
  $('#fit').hidden = true;
  $('#message').value = v.draft ?? '';
  ask(null);
  // Shows the input row first: the terminal is measured without it otherwise.
  render();
  grow();
  if (!editing()) base = 0;
  measure();
  v.show();
  attach(v);
}

function leave() {
  body.dataset.view = 'list';
  if (history.state?.term) history.back();
  place.removeItem('mantine.open');
  detach();
  setDirect(false);
  active = current = null;
  $('#fit').hidden = $('#to-end').hidden = true;
  render();
}

function step(by) {
  const all = computers.flatMap((c) => c.sessions.map((s) => [c, s.sid]));
  const at = all.findIndex(([c, sid]) => c === active && sid === current);
  if (all.length) open(...all[(at + by + all.length) % all.length]);
}

const view = () => (active ? views.get(id(active, current)) : undefined);
let resizing;
let stageHeight = 0;
new ResizeObserver(() => {
  clearTimeout(resizing);
  const before = stageHeight;
  stageHeight = $('#stage').clientHeight;
  view()?.shift(stageHeight > before);
  resizing = setTimeout(() => {
    measure();
    view()?.shift();
    if (view()?.c.host.ready) view().claimSize();
  }, touch ? 400 : 80);
}).observe($('#stage'));
document.addEventListener('visibilitychange', () => {
  const v = view();
  if (document.hidden || !v) return;
  v.draw();
  if (touch && v.c.host.ready) v.claimSize();
});

$('#fit').onclick = () => { view()?.claimSize(); view()?.term.focus(); };
$('#to-end').onclick = () => { view()?.term.scrollToBottom(); view()?.scrolled(); };
$('#back').onclick = leave;
history.replaceState(null, '');
window.addEventListener('popstate', () => { if (body.dataset.view === 'term' && !history.state?.term) leave(); });
$('#restart').onclick = async () => {
  const v = view();
  try {
    await v.c.host.call('restart', { sid: v.sid, ...v.dims() });
    v.end = null;
    attach(v);
  } catch (e) {
    toast(e.message);
  }
};

// Touch input ---------------------------------------------------------------

/** Height of the terminal with nothing over it. */
let base = 0;
let baseWidth = 0;
function measure() {
  if (!touch || !active || editing()) return;
  const resting = $('#choices').hidden && !more && !message.value.includes('\n');
  const height = $('#stage').clientHeight - 4;
  if (base && baseWidth === innerWidth) {
    // Neither with something open nor with the keyboard still on its way out.
    if (!resting || innerHeight - (vv?.height ?? innerHeight) > 120) return;
    // The bars of the browser come and go, and each change of size makes the
    // program draw everything again: the smallest one is good for both.
    if (height > base && height - base < 120) return;
  }
  base = height;
  baseWidth = innerWidth;
}

const icon = (path) => `<svg viewBox="0 0 20 20"><path d="${path}"/></svg>`;
const KEYS = {
  esc: { text: 'Esc', send: '\x1b' },
  tab: { text: 'Tab', send: '\t' },
  mode: { text: 'Modo', label: 'Cambiar de modo', send: '\x1b[Z' },
  up: { html: icon('M10 15.5v-11M5.5 9L10 4.5 14.5 9'), label: 'Arriba', arrow: 'A' },
  down: { html: icon('M10 4.5v11M5.5 11l4.5 4.5 4.5-4.5'), label: 'Abajo', arrow: 'B' },
  left: { html: icon('M15.5 10h-11M9 5.5L4.5 10 9 14.5'), label: 'Izquierda', arrow: 'D' },
  right: { html: icon('M4.5 10h11M11 5.5l4.5 4.5-4.5 4.5'), label: 'Derecha', arrow: 'C' },
  erase: { html: icon('M7.5 5h9v10h-9L3 10zM10 8l4 4M14 8l-4 4'), label: 'Borrar', send: '\x7f', repeat: true },
  ctrlc: { text: '^C', label: 'Control C', send: '\x03' },
  ctrlo: { text: '^O', label: 'Control O: ver el detalle', send: '\x0f' },
  ctrlr: { text: '^R', label: 'Control R: buscar', send: '\x12' },
  ctrld: { text: '^D', label: 'Control D', send: '\x04' },
  keyboard: { html: icon('M2.5 5.5h15v9h-15zM5.5 8.5h.01M8.5 8.5h.01M11.5 8.5h.01M14.5 8.5h.01M7 11.5h6'), label: 'Escribir directo en la terminal' },
  more: { html: icon('M4.5 10h.01M10 10h.01M15.5 10h.01'), label: 'Más teclas' },
};
const ROWS = {
  claude: ['esc mode tab up down more', 'left right erase ctrlc ctrlo keyboard'],
  shell: ['esc tab ctrlc up down more', 'left right erase ctrlr ctrld keyboard'],
};
/** Commands of Claude at hand; they are only written, not sent. */
const SLASH = ['/compact', '/clear', '/model', '/resume', '/usage'];
let more = false;
/** The keyboard types in the terminal and not in the message. */
let direct = false;

let drawn = '';
function showKeys() {
  if (!touch) return;
  const kind = session()?.kind === 'claude' ? 'claude' : 'shell';
  const now = `${kind} ${more} ${direct}`;
  if (now === drawn) return;
  drawn = now;
  const rows = ROWS[kind].slice(0, more ? 2 : 1).map((row) => el('div', {}, ...row.split(' ').map((name) => {
    const { text = '', html, label } = KEYS[name];
    const b = el('button', { type: 'button', innerHTML: html ?? text });
    b.dataset.key = name;
    if (label) b.setAttribute('aria-label', label);
    if (name === 'more') b.setAttribute('aria-pressed', more);
    if (name === 'keyboard') b.setAttribute('aria-pressed', direct);
    return b;
  })));
  const slash = more && kind === 'claude' ? [el('div', { className: 'slash' }, ...SLASH.map((text) => el('button', { type: 'button', textContent: text, onclick: () => {
    message.value = `${text} `;
    message.dispatchEvent(new Event('input'));
    message.focus();
  } })))] : [];
  $('#keys').replaceChildren(...rows, ...slash);
}

function setMore(on) {
  more = on;
  showKeys();
}

function setDirect(on) {
  if (direct === on) return;
  direct = on;
  body.classList.toggle('direct', on);
  showKeys();
  const input = view()?.term.textarea;
  if (!input) return;
  input.inputMode = on ? 'text' : 'none';
  input.blur();
  if (on) input.focus();
}

function press(name) {
  const v = view();
  if (!v) return;
  if (name === 'more') return setMore(!more);
  if (name === 'keyboard') return setDirect(!direct);
  const { send, arrow } = KEYS[name];
  v.type(send ?? (v.term.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + arrow);
}

// Keys answer when the finger lands, and those that make sense repeat.
let repeating;
const release = () => clearTimeout(repeating);
$('#keys').addEventListener('pointerdown', (e) => {
  const name = e.target.closest('[data-key]')?.dataset.key;
  release();
  // iOS only opens the keyboard at the end of the touch.
  if (!name || name === 'keyboard') return;
  press(name);
  if (!KEYS[name].arrow && !KEYS[name].repeat) return;
  const again = () => {
    press(name);
    repeating = setTimeout(again, 70);
  };
  repeating = setTimeout(again, 380);
});
for (const type of ['pointerup', 'pointercancel', 'pointerleave']) $('#keys').addEventListener(type, release);
$('#keys').addEventListener('click', (e) => {
  const name = e.target.closest('[data-key]')?.dataset.key;
  // Without a pointer: a screen reader or a real keyboard.
  if (name === 'keyboard' || (name && e.detail === 0)) press(name);
});
// Keeps the focus, and with it the on-screen keyboard, where it was.
for (const type of ['pointerdown', 'mousedown']) {
  $('#dock').addEventListener(type, (e) => { if (e.target !== message) e.preventDefault(); });
}
// Without someone listening, iOS never shows a button as pressed.
document.addEventListener('touchstart', () => {}, { passive: true });

// Answers -------------------------------------------------------------------

/** Question in sight, by its options, and the one left for the keyboard. */
let asked = '';
let skipped = '';
const signature = (menu) => (menu ? menu.options.map((o) => o.label).join('\n') : '');

function ask(menu = session()?.state === 'exited' ? null : view()?.menu()) {
  if (!touch) return;
  const now = signature(menu);
  if (!now) skipped = '';
  const shown = now === skipped ? '' : now;
  if (shown === asked) return;
  asked = shown;
  const box = $('#choices');
  box.hidden = !shown;
  body.classList.toggle('asking', !!shown);
  if (shown) {
    box.replaceChildren(
      ...menu.options.map((o, i) => {
        const b = el('button', { type: 'button', onclick: () => answer(b, i) }, el('i', { textContent: o.number ?? '' }), el('span', {}, o.label));
        if (o.detail) b.lastChild.append(el('small', { textContent: o.detail }));
        return b;
      }),
      el('footer', {},
        el('button', { type: 'button', textContent: 'Cancelar', onclick: () => press('esc') }),
        el('button', { type: 'button', textContent: 'Usar el teclado', onclick: () => { skipped = asked; ask(); } })),
    );
    box.scrollTop = 0;
    // What appears under a finger that was going elsewhere is not an answer.
    box.inert = true;
    setTimeout(() => { box.inert = false; }, 350);
  }
  view()?.shift();
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function answer(button, index) {
  const v = view();
  const question = asked;
  const look = () => {
    const menu = v === view() ? v.menu() : null;
    return signature(menu) === question ? menu : null;
  };
  const box = $('#choices');
  let menu = look();
  if (!menu) return ask();
  box.inert = true;
  button.classList.add('chosen');
  const { number } = menu.options[index];
  if (number < 10) v.type(String(number));
  else {
    // Confirms only after seeing the pointer on the chosen one.
    for (let tries = 0; menu && menu.current !== index && tries < 20; tries++) {
      const from = menu.current;
      press(from < index ? 'down' : 'up');
      for (let i = 0; i < 40 && menu?.current === from; i++) {
        await pause(50);
        menu = look();
      }
      if (menu?.current === from) break;
    }
    if (menu?.current === index) v.type('\r');
    else if (menu) toast('No se pudo elegir: usa las flechas');
  }
  // If the question is still there, for example to mark several, it can go on.
  await pause(900);
  button.classList.remove('chosen');
  box.inert = false;
}

// Text to copy --------------------------------------------------------------

function showText() {
  const v = view();
  if (!v) return;
  $('#text').textContent = v.text() || ' ';
  $('#text-dialog').showModal();
  $('#text').scrollTop = $('#text').scrollHeight;
}
$('#copy-text').onclick = () => {
  const some = String(getSelection());
  navigator.clipboard.writeText(some || $('#text').textContent).then(() => {
    $('#text-dialog').close();
    toast('Copiado');
  }, () => toast('No se pudo copiar'));
};

// Message -------------------------------------------------------------------

const message = $('#message');
function grow() {
  message.style.height = 'auto';
  message.style.height = `${message.scrollHeight + 2}px`;
}

/** With nothing written the button is Enter, or stops Claude if it is working. */
const sendAction = () => (message.value ? 'send' : session()?.kind === 'claude' && view()?.busy() ? 'stop' : 'enter');
const SEND = { send: ['Enviar', 'M10 16V4.5M5 9.5l5-5 5 5'], enter: ['Enter', 'M16 5v5.5H4.5M8 7l-3.5 3.5L8 14'], stop: ['Detener a Claude', 'M6 6h8v8H6z'] };
function showSend() {
  const button = $('#composer button');
  const action = sendAction();
  if (button.dataset.action === action) return;
  button.dataset.action = action;
  button.setAttribute('aria-label', SEND[action][0]);
  button.innerHTML = icon(SEND[action][1]);
}
message.addEventListener('input', () => {
  grow();
  showSend();
  if (view()) view().draft = message.value;
});
message.addEventListener('keydown', (e) => {
  // On a phone, Enter makes a new line for Claude and sends to a terminal.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (!touch || session()?.kind !== 'claude')) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});
$('#composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = view();
  if (!v) return;
  if (!v.c.host.ready) return toast('Sin conexión: no se envió');
  if (sendAction() === 'stop') return v.type('\x1b');
  const text = message.value.replaceAll('\x1b', '');
  const paste = text.includes('\n') && v.term.modes.bracketedPasteMode;
  if (text) v.type(paste ? `\x1b[200~${text}\x1b[201~` : text.replaceAll('\n', '\r'));
  // Claude takes an Enter glued to the text as part of a paste.
  setTimeout(() => v.type('\r'), text ? 60 : 0);
  message.value = v.draft = '';
  grow();
  showSend();
  v.term.scrollToBottom();
});
// iOS does not shrink the page when the keyboard appears: it covers it, and
// sometimes moves it. While something is being written, the page follows the
// part in sight; the rest of the time it takes the whole screen, because iOS 26
// keeps reporting the old measures after hiding the keyboard.
const vv = window.visualViewport;
let tall = innerHeight;
let followed = null;
function editing() {
  const e = document.activeElement;
  return !!e?.matches('textarea, input:not([type=radio], [type=checkbox])') && e.inputMode !== 'none';
}
function follow() {
  const css = document.documentElement.style;
  const on = editing();
  if (!on) {
    tall = innerHeight;
    for (const name of ['--height', '--top', '--below']) css.removeProperty(name);
    window.scrollTo(0, 0);
  } else {
    css.setProperty('--height', `${Math.round(vv.height)}px`);
    css.setProperty('--top', `${Math.round(vv.offsetTop)}px`);
    css.setProperty('--below', `${Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop))}px`);
  }
  body.classList.toggle('typing', on && tall - vv.height > 120);
  const field = document.activeElement;
  // In a panel, the field being written stays in sight.
  if (on && field !== followed && field.closest('dialog')) requestAnimationFrame(() => field.scrollIntoView({ block: 'center' }));
  if (body.classList.contains('typing') || !on) followed = on ? field : null;
}
if (touch && vv) {
  vv.addEventListener('resize', follow);
  vv.addEventListener('scroll', follow);
  window.addEventListener('resize', follow);
  document.addEventListener('focusin', follow);
  document.addEventListener('focusout', () => setTimeout(() => {
    if (direct && !editing()) setDirect(false);
    follow();
  }, 30));
}

// Sideways over the title: next or previous session.
let swipe = null;
$('#heading').addEventListener('touchstart', (e) => { swipe = e.touches[0]; }, { passive: true });
$('#heading').addEventListener('touchend', (e) => {
  const t = e.changedTouches[0];
  const dx = t.clientX - swipe.clientX;
  if (Math.abs(dx) > 45 && Math.abs(dx) > 2 * Math.abs(t.clientY - swipe.clientY)) step(dx < 0 ? 1 : -1);
}, { passive: true });

// Dialogs -------------------------------------------------------------------

for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();
for (const d of document.querySelectorAll('dialog')) {
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
}

/** Computer where the new session will be. */
let target = null;
let recents = [];
const cwd = $('#cwd');
/** Its commands; the form picks one by position. */
let commands = [];
const command = () => commands[$('#new-form').kind?.value];
const wsl = () => $('#place').value || null;

$('#open-new').onclick = () => newSession();

function newSession(c) {
  const up = computers.filter((x) => x.state === 'online');
  c ??= [active, computers.find((x) => x.key === store.get('last')), up[0]].find((x) => up.includes(x));
  if (!c) return toast('No hay ninguna computadora conectada');
  $('#prompt').value = '';
  $('#computers').replaceChildren(...up.map((x) => el('label', {},
    el('input', { type: 'radio', name: 'computer', value: x.key, checked: x === c, onchange: () => aim(x) }), el('span', { textContent: x.name }))));
  $('#computer-row').hidden = up.length < 2;
  aim(c);
  $('#new-dialog').showModal();
}

/** Points the form at a computer and asks it for what it offers. */
async function aim(c) {
  target = c;
  $('#new-error').textContent = '';
  // Starts from the session in sight, or from the last one created.
  const start = c === active ? session()?.cwd : store.get('last') === c.key && store.get('cwd');
  cwd.value = short(start || '~', c.home);
  $('#place').replaceChildren();
  $('#place-row').hidden = true;
  showCommands([]);
  loadPlace();
  c.host.call('commands').then((all) => c === target && showCommands(all), (e) => { $('#new-error').textContent = e.message; });
  try {
    const distros = await c.host.call('places');
    if (c !== target) return;
    $('#place').replaceChildren(el('option', { value: '', textContent: 'Windows' }),
      ...distros.map((d) => el('option', { value: d, textContent: `WSL: ${d}` })));
    $('#place-row').hidden = !distros.length;
  } catch { /* Older hosts only have one place. */ }
}

function showCommands(all) {
  commands = all;
  const option = (value, text, title = '') => el('label', { title },
    el('input', { type: 'radio', name: 'kind', value, checked: value === (all.length ? 0 : 'shell') }), el('span', { textContent: text }));
  $('#programs').replaceChildren(...all.map((c, i) => option(i, c.name, c.line)), option('shell', 'Terminal'));
  $('#edit-commands').hidden = !all.length;
  programChanged();
}

function programChanged() {
  $('.claude-only').hidden = !command()?.claude;
  loadConversations();
}

function commandRow(c = { name: '', line: '', claude: false }) {
  const text = (value, placeholder, more) => el('input', { value, placeholder, autocomplete: 'off', autocapitalize: 'off', spellcheck: false, ...more });
  const claude = el('input', { type: 'checkbox', checked: c.claude });
  const line = text(c.line, 'programa y argumentos', { className: 'line', oninput: () => { claude.checked = /^\s*claude/.test(line.value); } });
  const row = el('div', {},
    text(c.name, 'Nombre', { className: 'name' }),
    el('button', { type: 'button', textContent: '↑', title: 'Subir', onclick: () => row.previousElementSibling?.before(row) }),
    el('button', { type: 'button', textContent: '✕', title: 'Quitar', onclick: () => row.remove() }),
    line,
    el('label', { className: 'check' }, claude, 'Es Claude'));
  return row;
}

$('#edit-commands').onclick = () => {
  $('#commands-error').textContent = '';
  $('#commands').replaceChildren(...commands.map(commandRow));
  $('#commands-dialog').showModal();
};
$('#add-command').onclick = () => {
  const row = commandRow();
  $('#commands').append(row);
  row.querySelector('.name').focus();
};
$('#commands-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const rows = [...$('#commands').children].map((r) => ({
    name: r.querySelector('.name').value.trim(),
    line: r.querySelector('.line').value.trim(),
    claude: r.querySelector('[type=checkbox]').checked,
  }));
  try {
    showCommands(await target.host.call('set_commands', { commands: rows.filter((r) => r.name || r.line) }));
    $('#commands-dialog').close();
  } catch (err) {
    $('#commands-error').textContent = err.message;
  }
});

async function loadPlace() {
  recents = [];
  showRecents();
  loadConversations();
  try {
    const [c, at] = [target, wsl()];
    const list = await c.host.call('projects', { wsl: at });
    if (c !== target || at !== wsl()) return;
    recents = list;
    showRecents();
  } catch (e) {
    $('#new-error').textContent = e.message;
  }
}
$('#place').onchange = () => { cwd.value = '~'; loadPlace(); };

function choose(path, keepOpen) {
  cwd.value = wsl() ? path : short(path, target.home);
  loadConversations();
  if (keepOpen) browse(path);
}

function folder(name, detail, action) {
  return el('button', { type: 'button', onclick: action }, el('b', { textContent: name }), el('small', { textContent: detail }));
}

function showRecents() {
  $('#folders').replaceChildren(
    ...recents.slice(0, 12).map((p) => {
      const [, parent, name] = /^(.*)[\\/](.*)$/.exec(p.cwd) ?? ['', '', p.cwd];
      return folder(name || p.cwd, `\u200e${short(parent, target.home)}`, () => choose(p.cwd));
    }),
    folder('Explorar carpetas…', '', () => browse(cwd.value || '~')),
  );
}

async function browse(path) {
  try {
    const c = target;
    const d = await c.host.call('dirs', { path, wsl: wsl() });
    if (c !== target) return;
    cwd.value = wsl() ? d.path : short(d.path, c.home);
    const at = d.path.endsWith(d.sep) ? d.path : d.path + d.sep;
    $('#folders').replaceChildren(
      folder('← Recientes', '', showRecents),
      ...(d.parent ? [folder('..', '', () => choose(d.parent, true))] : []),
      ...d.dirs.map((x) => folder(x.name, x.git ? 'git' : '', () => choose(at + x.name, true))),
    );
    $('#folders').scrollTop = 0;
  } catch (e) {
    $('#new-error').textContent = e.message;
  }
}

async function loadConversations() {
  const select = $('#conversation');
  const [c, path] = [target, cwd.value];
  select.replaceChildren(el('option', { value: '', textContent: 'Nueva' }));
  const { claude, line } = command() ?? {};
  if (!claude) return;
  try {
    const list = await c.host.call('conversations', { cwd: path, wsl: wsl(), line });
    if (c !== target || path !== cwd.value || line !== command()?.line) return;
    select.append(...list.map((c) => el('option', { value: c.id, textContent: `${c.title} · ${ago(c.at)}` })));
  } catch { /* A new conversation is always possible. */ }
}

let typing;
cwd.addEventListener('input', () => {
  clearTimeout(typing);
  typing = setTimeout(loadConversations, 300);
});
$('#programs').addEventListener('change', programChanged);
$('#new-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = $('#create');
  button.disabled = true;
  $('#new-error').textContent = '';
  const claude = command()?.claude;
  const c = target;
  try {
    const { sid } = await c.host.call('new', {
      cwd: cwd.value.trim(),
      kind: command() ? 'launch' : 'shell',
      launcher: command()?.name,
      wsl: wsl(),
      resume: (claude && $('#conversation').value) || null,
      prompt: (claude && $('#prompt').value.trim()) || null,
      worktree: !!claude && $('#worktree').checked,
      ...(view()?.dims() ?? guess()),
    });
    store.set('cwd', cwd.value.trim());
    $('#new-dialog').close();
    open(c, sid);
  } catch (err) {
    $('#new-error').textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

/** Size before any terminal exists; attaching corrects it. */
function guess() {
  const w = innerWidth > 720 ? innerWidth - 290 : innerWidth - 8;
  return { cols: Math.max(20, Math.floor(w / (fontSize * 0.602))), rows: Math.max(10, Math.floor((innerHeight - 60) / (fontSize * 1.2))) };
}

/** Session the menu is about: the open one, or the one held in the list. */
let chosen = [];
function openMenu(c, sid, at) {
  chosen = [c, sid];
  const s = session(c, sid);
  if (!s) return;
  $('#menu p').textContent = s.name;
  const shown = c === active && sid === current;
  for (const name of ['smaller', 'bigger', 'text']) $(`[data-do=${name}]`).hidden = !shown;
  $('[data-do=kill]').hidden = s.state === 'exited';
  $('[data-do=notify]').hidden = touch || !shown || !('Notification' in window);
  $('[data-do=notify]').textContent = store.get('notify', false) ? 'Dejar de avisarme aquí' : 'Avisarme en este navegador';
  for (const b of $('#menu').children) delete b.dataset.sure;
  $('[data-do=kill]').textContent = 'Terminar programa';
  $('[data-do=remove]').textContent = 'Quitar sesión';
  const menu = $('#menu');
  menu.showPopover();
  menu.style.inset = at ? `${Math.min(at.clientY, innerHeight - menu.offsetHeight - 8)}px auto auto ${at.clientX}px` : '';
}
/** Menu of the right button over the terminal. */
function openEdit(at) {
  const menu = $('#edit-menu');
  $('[data-edit=copy]').disabled = !view()?.selected();
  menu.showPopover();
  menu.style.inset = `${Math.min(at.clientY, innerHeight - menu.offsetHeight - 8)}px auto auto ${Math.min(at.clientX, innerWidth - menu.offsetWidth - 8)}px`;
}
// The selection and the keyboard stay in the terminal.
$('#edit-menu').addEventListener('mousedown', (e) => e.preventDefault());
$('#edit-menu').addEventListener('click', (e) => {
  const act = e.target.closest('button')?.dataset.edit;
  const v = view();
  if (!act) return;
  $('#edit-menu').hidePopover();
  if (!v) return;
  if (act === 'copy') v.copy(v.selected());
  else if (act === 'paste') v.paste();
  else v.term.selectAll();
  v.term.focus();
});
for (const b of document.querySelectorAll('#edit-menu kbd')) b.textContent = b.dataset[mac ? 'mac' : 'other'];

$('#open-menu').onclick = () => openMenu(active, current);

// Holding a session, or the right button, opens its menu.
let holding;
let held = false;
$('#sessions').addEventListener('touchstart', (e) => {
  const row = e.target.closest('.session');
  held = false;
  clearTimeout(holding);
  if (row) holding = setTimeout(() => { held = true; openMenu(...row.at); }, 500);
}, { passive: true });
for (const type of ['touchmove', 'touchcancel']) $('#sessions').addEventListener(type, () => clearTimeout(holding), { passive: true });
$('#sessions').addEventListener('touchend', (e) => {
  clearTimeout(holding);
  if (held) e.preventDefault();
});
$('#sessions').addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.session');
  if (!row) return;
  e.preventDefault();
  if (!touch) openMenu(...row.at, e);
});

function setFont(size) {
  size = Math.min(24, Math.max(7, size));
  if (size === fontSize) return;
  fontSize = size;
  store.set('font', fontSize);
  for (const v of views.values()) v.term.options.fontSize = fontSize;
  view()?.shift();
}

$('#menu').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  const [c, sid] = chosen;
  const s = session(c, sid);
  if (!b || !s) return;
  const act = b.dataset.do;
  if (act === 'smaller' || act === 'bigger') {
    setFont(fontSize + (act === 'bigger' ? 1 : -1));
    view().claimSize();
    return;
  }
  if ((act === 'kill' || (act === 'remove' && s.state !== 'exited')) && !b.dataset.sure) {
    b.dataset.sure = 1;
    b.textContent = 'Toca otra vez para confirmar';
    return;
  }
  $('#menu').hidePopover();
  try {
    if (act === 'text') showText();
    else if (act === 'rename') {
      $('#new-name').value = s.name;
      $('#rename-dialog').showModal();
      $('#new-name').select();
    } else if (act === 'notify') {
      const on = !store.get('notify', false) && (await Notification.requestPermission()) === 'granted';
      store.set('notify', on);
      toast(on ? 'Te avisaré cuando esta pestaña esté en segundo plano' : 'Avisos desactivados');
    } else await c.host.call(act, { sid });
  } catch (err) {
    toast(err.message);
  }
});
$('#rename-form').addEventListener('submit', () => {
  chosen[0].host.call('rename', { sid: chosen[1], name: $('#new-name').value }).catch((e) => toast(e.message));
});

/** Computer whose devices are listed. */
let listed = null;
async function showDevices() {
  const list = await listed.host.call('devices');
  $('#devices').replaceChildren(...list.map((d) => {
    const seen = d.pending ? 'Enlace sin usar' : d.current ? 'Este dispositivo' : d.last_seen ? `Visto ${ago(d.last_seen)}` : '';
    const revoke = el('button', { type: 'button', className: 'danger', textContent: 'Revocar', onclick: async () => {
      if (!revoke.dataset.sure) {
        revoke.dataset.sure = 1;
        revoke.textContent = 'Confirmar';
        return;
      }
      await listed.host.call('unpair', { device: d.id }).then(showDevices, (e) => toast(e.message));
    } });
    return el('div', {}, el('span', {}, d.name, el('small', { textContent: seen })), ...(d.current ? [] : [revoke]));
  }));
}

function devicesOf(c) {
  listed = c;
  $('#devices-title').textContent = c.name;
  // Those of the account are removed from there, or they would come back.
  $('#forget').hidden = !!c.cred.member;
  $('#pairing').hidden = true;
  $('#devices').replaceChildren();
  $('#devices-error').textContent = '';
  delete $('#forget').dataset.sure;
  $('#forget').textContent = 'Olvidar esta computadora';
  $('#devices-dialog').showModal();
  showDevices().catch((e) => { $('#devices-error').textContent = e.message; });
}
$('#pair').onclick = async () => {
  try {
    const p = await listed.host.call('pair');
    $('#pairing img').src = `data:image/svg+xml,${encodeURIComponent(p.svg)}`;
    $('#pair-code').textContent = p.code;
    $('#copy-link').onclick = () => navigator.clipboard.writeText(p.link).then(() => toast('Enlace copiado'));
    $('#pairing').hidden = false;
    showDevices();
  } catch (e) {
    $('#devices-error').textContent = e.message;
  }
};
$('#forget').onclick = (e) => {
  if (!e.target.dataset.sure) {
    e.target.dataset.sure = 1;
    e.target.textContent = 'Confirmar: olvidar';
    return;
  }
  creds = creds.filter((c) => c.host !== listed.key);
  store.set('hosts', creds);
  location.reload();
};
$('#link-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fail = (text) => { $('#link-error').textContent = text; };
  let text = $('#link-text').value.trim();
  try {
    if (!text.includes('/#')) text = await fetchCode(RELAY, text);
  } catch (err) {
    return fail(err.message);
  }
  const c = parseLink(text);
  if (!c) return fail('Ese enlace no es de vinculación. Copia el enlace completo.');
  if (c.origin !== RELAY) return fail(`Ese enlace es de otro relay: ${c.origin}`);
  saveCred(c);
  store.set('last', c.host);
  start();
});

const wake = () => { if (!document.hidden) for (const c of computers) c.host.wake(); };
document.addEventListener('visibilitychange', wake);
window.addEventListener('online', wake);
window.addEventListener('pageshow', wake);

const linked = parseLink(location.href);
if (linked) {
  // The secret must not stay in the address bar or the history.
  history.replaceState(null, '', '/');
  // Links of a relay that sent the browser here do not name it.
  if (linked.origin === location.origin) linked.origin = RELAY;
  if (linked.origin === RELAY) {
    saveCred(linked);
    store.set('last', linked.host);
  } else toast(`Ese enlace es de otro relay: ${linked.origin}`);
}
// A link opened over the page that is already here.
window.addEventListener('hashchange', () => { if (location.hash) location.reload(); });
const account = setUp({
  creds: () => creds,
  away: (list) => { away = list; render(); },
  save: (all) => {
    creds = all;
    store.set('hosts', all);
    for (const c of computers) c.cred = all.find((x) => x.device === c.cred.device) ?? c.cred;
  },
  online: (host) => computers.some((c) => c.key === host && c.state === 'online'),
  call: (host, op, args) => computers.find((c) => c.key === host).host.call(op, args),
  show: start,
  toast,
  ago,
});
account.start();
