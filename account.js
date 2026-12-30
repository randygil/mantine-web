// Signing in, and the computers of the account. The account lists them, but the
// keys come from the computers: the first with a code, and that one introduces
// the others over the encrypted channel.
import { parseLink } from './net.js';
import { RELAY } from './relay.js';

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};

async function call(path, body) {
  const more = body && { method: 'POST', body: JSON.stringify(body), headers: { 'x-mantine': '1' } };
  const r = await fetch(RELAY + path, { credentials: 'include', ...more });
  const v = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(v.error ?? 'El relay no responde'), { status: r.status });
  return v;
}

const NOTES = {
  'sin-cuenta': 'Esa cuenta de GitHub no está invitada a este relay. Pide a quien lo administra que la agregue.',
  ocupada: 'Esa cuenta de GitHub ya es de otro usuario.',
  cancelado: 'No se completó la entrada con GitHub.',
  fallo: 'No se pudo entrar con GitHub. Inténtalo de nuevo.',
};

/**
 * `app` lends what this needs of the rest of the page:
 *   creds(), save(creds), away(computers), show(), toast(text), ago(time),
 *   online(host), call(host, op, args)
 */
export function setUp(app) {
  let me = null;
  /** Computer that waits to be approved: { id, name, code, signup }. */
  let asking = null;
  let creating = false;

  /** Updates the computers from the account. Says whether there is one. */
  async function sync() {
    const { user } = await call('/api/me');
    me = user;
    $('#open-account').hidden = !me;
    let creds = app.creds();
    const list = me ? await call('/api/computers') : [];
    const kept = creds.filter((c) => !c.member || list.some((x) => x.host === c.host));
    if (kept.length !== creds.length) app.save((creds = kept));
    const listed = (host) => list.some((x) => x.online && x.host === host);
    await Promise.all(creds.filter((c) => !c.member && listed(c.host) && app.online(c.host)).map(bind));
    const peers = creds.filter((c) => listed(c.host) && app.online(c.host));
    const fresh = list.filter((x) => x.online && !creds.some((c) => c.host === x.host));
    const met = await Promise.all(fresh.map((x) => meet(x, peers)));
    // What is there now, in case a key changed meanwhile.
    if (met.some((m) => m.cred)) app.save([...app.creds(), ...met.flatMap((m) => m.cred ?? [])]);
    app.away(list.map((x) => ({ ...x, why: met[fresh.indexOf(x)]?.why })));
    return { me, list };
  }

  /** Has the computer forget this browser when its session ends. */
  async function bind({ host, device }) {
    try {
      await call('/api/devices', { host, device });
      await app.call(host, 'bind');
      app.save(app.creds().map((c) => (c.device === device ? { ...c, member: true } : c)));
    } catch { /* It went away; the next time will do. */ }
  }

  /** Asks the computers this browser controls to introduce it to another. */
  async function meet({ host, name }, peers) {
    let why;
    for (const peer of peers) {
      try {
        const cred = parseLink(await app.call(peer.host, 'introduce', { host, browser: true }) ?? '');
        if (cred?.host === host && cred.origin === RELAY) return { cred: { ...cred, name } };
      } catch (e) {
        why = e.message;
      }
    }
    return { why };
  }

  let syncing = null;
  let again = false;
  /** What changes while it is working calls for another round. */
  function refresh() {
    again = true;
    return (syncing ??= (async () => {
      let r;
      while (again) {
        again = false;
        r = await sync();
      }
      return r;
    })().finally(() => { syncing = null; }));
  }

  // Way in -----------------------------------------------------------------

  function screen(name) {
    $('#welcome').hidden = !name;
    if (name) $('#app').hidden = true;
    for (const s of ['enter', 'link-form', 'approve-form', 'waiting']) $(`#${s}`).hidden = s !== name;
  }

  /** Shows what to do when there are no computers, or one waits for approval. */
  async function welcome(note = '') {
    let info;
    try {
      info = await call('/api/me');
    } catch (e) {
      // The relay inside each computer has no accounts, only codes.
      $('#back-to-enter').hidden = true;
      return screen(e.status === 404 ? 'link-form' : (note ||= 'El relay no responde', 'enter'));
    }
    me = info.user;
    if (me && asking) {
      $('#approve-title').textContent = `¿Conectar «${asking.name}» a tu cuenta?`;
      $('#approve-code').textContent = asking.code;
      return screen('approve-form');
    }
    $('#my-account').hidden = !me;
    if (me) {
      if (!typing()) screen('waiting');
      return refresh().then(({ list }) => {
        if (typing()) return;
        if (app.creds().length) app.show();
        else if (list.length) enterCode();
      }, () => {});
    }
    creating = false;
    $('#github').hidden = $('#or').hidden = !info.github;
    $('#github').href = `${RELAY}/auth/github${asking ? `?connect=${asking.id}` : ''}`;
    $('#enter-note').textContent = note || (asking ? `Para conectar «${asking.name}».` : 'Tus computadoras aparecerán aquí.');
    $('#toggle-signup').hidden = !asking?.signup;
    form();
    screen('enter');
  }

  function form() {
    $('#enter-title').textContent = creating ? 'Crea tu cuenta' : 'Entra en Mantine';
    $('#login').textContent = creating ? 'Crear cuenta' : 'Entrar';
    $('#toggle-signup').textContent = creating ? 'Ya tengo cuenta' : 'Crear una cuenta con contraseña';
    $('#password').autocomplete = creating ? 'new-password' : 'current-password';
    $('#login-error').textContent = '';
  }
  $('#toggle-signup').onclick = () => { creating = !creating; form(); };
  function enterCode() {
    const back = $('#back-to-enter');
    back.hidden = !!me && !app.creds().length;
    back.textContent = app.creds().length ? 'Volver' : 'Entrar con mi cuenta';
    $('#my-account').hidden = !me;
    screen('link-form');
  }
  /** Whoever is entering a code must not be taken elsewhere. */
  const typing = () => !$('#welcome').hidden && !$('#link-form').hidden;
  $('#use-code').onclick = $('#other-code').onclick = enterCode;
  $('#back-to-enter').onclick = () => {
    screen('waiting');
    if (app.creds().length) app.show();
    else welcome();
  };
  $('#leave').onclick = () => logout();

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#login').disabled = true;
    try {
      const body = { user: $('#user').value.trim(), password: $('#password').value, connect: asking?.id };
      await call(creating ? '/api/signup' : '/api/login', body);
      $('#password').value = '';
      await welcome();
    } catch (err) {
      $('#login-error').textContent = err.message;
    } finally {
      $('#login').disabled = false;
    }
  });

  $('#approve-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const yes = e.submitter?.value === 'yes';
    try {
      if (yes) await call('/api/connect/approve', { id: asking.id });
      app.toast(yes ? `«${asking.name}» ya está en tu cuenta` : 'No se conectó');
      asking = null;
      if (app.creds().length) app.show();
      else await welcome();
      // It takes a moment to come back for its answer and connect.
      if (yes) for (const s of [3, 6, 12]) setTimeout(check, s * 1000);
    } catch (err) {
      $('#approve-error').textContent = err.message;
    }
  });

  /** Looks for computers that were off or are new. */
  async function check() {
    if (document.hidden || asking) return;
    try {
      await refresh();
      if (typing()) return;
      if (app.creds().length) app.show();
      else await welcome();
    } catch { /* Without the relay there is nothing to update. */ }
  }

  // Dialog -----------------------------------------------------------------

  async function logout() {
    try {
      await call('/api/logout', {});
    } catch (e) {
      if (e.status !== 401) return app.toast(e.message);
    }
    app.save(app.creds().filter((c) => !c.member));
    location.reload();
  }

  /** A button that asks to be pressed again before acting. */
  function careful(text, act) {
    return el('button', {
      type: 'button',
      className: 'danger',
      textContent: text,
      onclick: async ({ target }) => {
        if (!target.dataset.sure) {
          target.dataset.sure = 1;
          target.textContent = 'Confirmar';
          return;
        }
        try {
          await act();
          await fill();
        } catch (e) {
          $('#account-error').textContent = e.message;
        }
      },
    });
  }

  async function fill() {
    const { me: user, list } = await refresh();
    if (!user) return location.reload();
    const sessions = await call('/api/sessions');
    const info = await call('/api/me');
    $('#account-name').textContent = user.name;
    $('#account-github').textContent = user.github ? `GitHub: ${user.github}` : '';
    $('#add-github').hidden = !!user.github || !info.github;
    $('#add-github').href = `${RELAY}/auth/github?add=1`;
    $('#new-user').value = user.name;
    $('#current-password').hidden = !user.password;
    $('#set-password summary').textContent = user.password ? 'Cambiar usuario o contraseña' : 'Entrar también con contraseña';
    const row = (name, detail, ...more) => el('div', {}, el('span', {}, name, el('small', { textContent: detail })), ...more);
    $('#account-computers').replaceChildren(...list.map((c) => row(c.name, c.online ? 'conectada' : `sin conexión · ${app.ago(c.seen)}`,
      careful('Quitar', () => call('/api/computers/remove', { host: c.host })))));
    $('#account-sessions').replaceChildren(...sessions.filter((s) => !s.computer).map((s) => row(s.name, s.current ? 'este navegador' : app.ago(s.seen),
      ...(s.current ? [] : [careful('Cerrar', () => call('/api/sessions/remove', { id: s.id }))]))));
  }

  $('#open-account').onclick = $('#my-account').onclick = () => {
    $('#account-error').textContent = '';
    $('#set-password').open = false;
    $('#account-dialog').showModal();
    fill().catch((e) => { $('#account-error').textContent = e.message; });
  };
  $('#logout').onclick = logout;
  $('#password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const body = { user: $('#new-user').value.trim(), password: $('#new-password').value, current: $('#current-password').value };
      await call('/api/password', body);
      $('#new-password').value = $('#current-password').value = '';
      $('#set-password').open = false;
      app.toast('Guardado');
      await fill();
    } catch (err) {
      $('#account-error').textContent = err.message;
    }
  });

  return {
    check,
    enterCode,
    /** Starts from the address: back from GitHub or sent by a computer. */
    async start() {
      const at = new URLSearchParams(location.hash.slice(1));
      const [id, note] = [at.get('connect'), NOTES[at.get('github')] ?? ''];
      if (id || at.has('github')) history.replaceState(null, '', '/');
      let problem = '';
      if (id) {
        try {
          asking = { id, ...await call(`/api/connect/${encodeURIComponent(id)}`) };
        } catch (e) {
          problem = e.message;
        }
      }
      setInterval(check, 60_000);
      document.addEventListener('visibilitychange', check);
      if (asking || !app.creds().length) return welcome(note || problem);
      if (note || problem) app.toast(note || problem);
      app.show();
      check();
    },
  };
}
