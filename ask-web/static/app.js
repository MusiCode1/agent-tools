// State lives in the address (#q=…&src=…&open=…), so Back, reload and new tabs all work.
import { t } from './strings.js';
import { highlight, matcher } from './highlight.js';
import { direction, el, showChat, showDoc, showSession, trail, when } from './readers.js';

const $ = (id) => document.getElementById(id);
const SOURCES = ['comms', 'diary', 'docs', 'sessions'];
const FEW = 4;
let searchAbort, openAbort;
let shown = {};

class ApiError extends Error {}

async function api(name, params, signal) {
  let response;
  try {
    response = await fetch(`/api/${name}?${new URLSearchParams(params)}`, { signal, redirect: 'manual' });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new ApiError('offline');
  }
  if (response.type === 'opaqueredirect') {
    // The Cloudflare sign-in has expired; loading the page again leads to it.
    location.reload();
    throw new DOMException('', 'AbortError');
  }
  if (response.status === 401) {
    notice(t.unpaired.title, t.unpaired.text);
    throw new DOMException('', 'AbortError');
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(body.error);
  return body;
}

const sentence = (error) => t.errors[error instanceof ApiError ? error.message : 'failed'] ?? t.errors.failed;

function state() {
  const params = new URLSearchParams(location.hash.slice(1));
  const src = params.get('src');
  const since = params.get('since');
  return {
    q: params.get('q') ?? '',
    src: SOURCES.includes(src) ? src : 'all',
    since: since in t.since ? since : '',
    open: params.get('open') ?? '',
  };
}

function address(patch) {
  const next = { ...state(), ...patch };
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(next)) if (value && !(key === 'src' && value === 'all')) params.set(key, value);
  return `#${params}`;
}

const go = (patch) => { location.hash = address(patch); };

function notice(title, text, ...more) {
  $('top').hidden = $('main').hidden = true;
  $('notice').hidden = false;
  $('notice').replaceChildren(el('h1', {}, title), el('p', {}, text), ...more);
}

// Results -----------------------------------------------------------------------

function hit(source, h) {
  let open, title, meta, date, text;
  if (source === 'comms') {
    const who = h.from_me ? t.me : h.sender;
    open = `comms:${h.ref}`;
    title = h.conv || h.sender;
    meta = [t.channels[h.channel] ?? h.channel, who !== title ? who : ''];
    date = when(h.ts * 1000);
    text = h.text;
  } else if (source === 'sessions') {
    open = `session:${h.id}`;
    title = h.title || t.untitled(h.project);
    meta = [t.clis[h.cli] ?? h.cli, h.project];
    date = when(h.ts);
    text = h.text;
  } else {
    open = `doc:${h.path}`;
    title = h.title || h.name;
    meta = h.where;
    text = h.text;
  }
  const node = el('a', { className: 'hit', href: address({ open }) },
    el('span', { className: 'row' }, el('bdi', { className: 'name' }, title), el('time', {}, date ?? '')),
    el('span', { className: 'sub' }, trail(meta, source === 'docs' || source === 'diary' ? ' ‹ ' : ' · ')),
    el('span', { className: 'snippet', dir: direction(text) }, text));
  node.dataset.open = open;
  return node;
}

async function fill(group, source, s, regex, signal) {
  const body = group.querySelector('.body');
  try {
    const params = { src: source, q: s.q, n: s.src === 'all' ? FEW + 1 : 50 };
    if (s.since) {
      const from = new Date(Date.now() - s.since * 864e5);
      params.since = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`;
    }
    const { hits, stale } = await api('search', params, signal);
    const few = s.src === 'all' ? hits.slice(0, FEW) : hits;
    body.replaceChildren(...few.map((h) => hit(source, h)));
    for (const snippet of body.querySelectorAll('.snippet, .name')) highlight(snippet, regex);
    if (!few.length) body.append(el('p', { className: 'hint' }, t.empty));
    if (few.length < hits.length) body.append(el('a', { className: 'more', href: address({ src: source, open: '' }) }, t.more));
    if (stale) body.append(el('p', { className: 'hint' }, t.stale));
    select(state().open);
  } catch (error) {
    if (error.name === 'AbortError') return;
    body.replaceChildren(el('p', { className: 'hint error' }, sentence(error)));
  }
}

function search(s) {
  searchAbort?.abort();
  searchAbort = new AbortController();
  const list = $('list');
  list.scrollTop = 0;
  document.title = s.q ? `${s.q} · ${t.title}` : t.title;
  if (!s.q) return list.replaceChildren();
  const regex = matcher(s.q);
  const sources = s.src === 'all' ? SOURCES : [s.src];
  list.replaceChildren(...sources.map((source) => {
    const group = el('section', { className: 'group' },
      s.src === 'all' ? el('h2', {}, t.sources[source]) : '',
      el('div', { className: 'body' }, el('p', { className: 'hint' }, t.searching)));
    fill(group, source, s, regex, searchAbort.signal);
    return group;
  }));
}

function select(open) {
  for (const node of document.querySelectorAll('.hit')) {
    node.toggleAttribute('aria-current', Boolean(open) && node.dataset.open === open);
  }
}

// Reading -----------------------------------------------------------------------

async function read(s, around = 10) {
  openAbort?.abort();
  openAbort = new AbortController();
  const { signal } = openAbort;
  const pane = $('reader');
  document.body.classList.toggle('reading', Boolean(s.open));
  select(s.open);
  if (!s.open) return pane.replaceChildren();
  const back = el('a', { className: 'back', href: address({ open: '' }) }, t.back);
  pane.replaceChildren(back, el('p', { className: 'hint' }, t.loading));
  pane.scrollTop = 0;
  if (around === 10) document.scrollingElement.scrollTop = 0;
  const kind = s.open.slice(0, s.open.indexOf(':'));
  const id = s.open.slice(kind.length + 1);
  const regex = matcher(s.q);
  try {
    if (kind === 'doc') {
      const doc = await api('doc', { path: id }, signal);
      pane.replaceChildren(back);
      showDoc(pane, doc, regex, {
        onDoc: (path) => go({ open: `doc:${path}` }),
        onSearch: (q) => go({ q, src: 'docs', open: '' }),
      });
    } else if (kind === 'session') {
      const session = await api('session', { id }, signal);
      pane.replaceChildren(back);
      showSession(pane, session, regex);
    } else {
      const chat = await api('message', { ref: id, around }, signal);
      pane.replaceChildren(back);
      const more = around < 300 && chat.messages.length > around;
      showChat(pane, chat, regex, { onMore: more ? () => read(s, Math.min(300, around * 4)) : null });
    }
  } catch (error) {
    if (error.name === 'AbortError') return;
    pane.replaceChildren(back, el('p', { className: 'hint error' }, sentence(error)));
  }
}

// Page --------------------------------------------------------------------------

function apply() {
  const s = state();
  if (document.activeElement !== $('q') || $('q').value.trim() === '') $('q').value = s.q;
  $('since').value = s.since;
  for (const chip of $('sources').children) {
    chip.href = address({ src: chip.dataset.source, open: '' });
    chip.toggleAttribute('aria-current', chip.dataset.source === s.src);
  }
  const searchChanged = ['q', 'src', 'since'].some((key) => shown[key] !== s[key]);
  const openChanged = shown.open !== s.open;
  shown = s;
  if (searchChanged) search(s);
  else for (const node of document.querySelectorAll('.hit')) node.href = address({ open: node.dataset.open });
  if (openChanged || searchChanged) read(s);
}

function start() {
  $('top').hidden = $('main').hidden = false;
  document.title = t.title;
  Object.assign($('q'), { placeholder: t.placeholder, ariaLabel: t.placeholder });
  $('since').ariaLabel = t.sinceLabel;
  // Object keys that look like numbers come first, so the empty choice is added explicitly.
  for (const value of ['', '7', '30', '365']) $('since').append(el('option', { value }, t.since[value]));
  for (const source of ['all', ...SOURCES]) {
    const chip = el('a', { className: 'chip' }, t.sources[source]);
    chip.dataset.source = source;
    $('sources').append(chip);
  }
  $('form').addEventListener('submit', (event) => {
    event.preventDefault();
    const q = $('q').value.trim();
    if (matchMedia('(pointer: coarse)').matches) $('q').blur();
    if (q === state().q && !state().open) { shown = {}; apply(); } else go({ q, open: '' });
  });
  $('since').addEventListener('change', () => go({ since: $('since').value, open: '' }));
  addEventListener('hashchange', apply);
  addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const typing = event.target.matches('input, select');
    if (event.key === '/' && !typing) {
      event.preventDefault();
      $('q').select();
    } else if (event.key === 'Escape' && !typing && state().open) {
      go({ open: '' });
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.target.matches('select') && !$('reader').contains(event.target)) {
      const hits = [...document.querySelectorAll('.hit')];
      const at = hits.indexOf(document.activeElement);
      const next = hits[event.key === 'ArrowDown' ? at + 1 : at - 1];
      if (!next && at !== 0) return;
      event.preventDefault();
      (next ?? $('q')).focus();
    }
  });
  apply();
  if (!state().q) $('q').focus();
}

function pair() {
  const code = location.hash.slice(1);
  const button = el('button', { className: 'button primary' }, t.pair.button);
  button.addEventListener('click', async () => {
    button.disabled = true;
    const response = await fetch('/pair', { method: 'POST', body: JSON.stringify({ code }) }).catch(() => null);
    if (response?.ok) return location.replace('/');
    notice(t.pair.title, response ? t.pair.expired : t.errors.offline);
  });
  notice(t.pair.title, t.pair.text, button);
}

if (location.pathname === '/pair') pair();
else start();
