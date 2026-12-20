// The reading pane: a document, an agent session or a chat.
import { t } from './strings.js';
import { contains, highlight } from './highlight.js';

const SESSION_STEP = 20;
const LONG = 2500;

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== ''));
  return node;
}

export function when(ms) {
  if (!ms) return '';
  const date = new Date(ms);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
  }
  const year = date.getFullYear() === now.getFullYear() ? undefined : '2-digit';
  return date.toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year });
}

function whenFull(ms) {
  return ms ? new Date(ms).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' }) : '';
}

// Isolates each part, so Hebrew and Latin names do not scramble each other's order.
export function trail(parts, separator = ' · ') {
  const line = el('span', { className: 'trail' });
  parts.filter(Boolean).forEach((part, i) => {
    if (i) line.append(separator);
    line.append(el('bdi', {}, part));
  });
  return line;
}

// Hebrew text reads right to left even when it opens with code or a Latin name,
// so the first letter does not decide; an English text that quotes a word stays left to right.
export function direction(text) {
  const hebrew = text.match(/[א-ת]/g)?.length ?? 0;
  const latin = text.match(/[a-z]/gi)?.length ?? 0;
  return hebrew * 3 >= latin ? 'rtl' : 'ltr';
}

let md;
function markdown(text) {
  if (!md) {
    md = window.markdownit({ html: false, linkify: true });
    // Pictures in documents are not served; show their description.
    md.renderer.rules.image = (tokens, i) => md.utils.escapeHtml(tokens[i].content);
  }
  const source = text
    .replace(/\[\[([^\]|\n]+?)(?:\\?\|([^\]\n]+))?\]\]/g, (_, target, label) =>
      `[${label ?? target.split('/').pop()}](<wikilink:${encodeURIComponent(target)}>)`)
    .replace(/^(\s*[-*+]\s+)\[( |x|X)\]\s/gm, (_, lead, mark) => `${lead}${mark === ' ' ? '☐' : '☑'} `);
  const body = el('div', { className: 'md' });
  body.innerHTML = md.render(source);
  for (const table of body.querySelectorAll('table')) {
    const scroll = el('div', { className: 'scroll' });
    table.replaceWith(scroll);
    scroll.append(table);
  }
  for (const node of body.querySelectorAll('p,ul,ol,h1,h2,h3,h4,h5,h6,table,blockquote')) node.dir = direction(node.textContent);
  for (const link of body.querySelectorAll('a[href]')) {
    if (/^https?:/i.test(link.getAttribute('href'))) Object.assign(link, { target: '_blank', rel: 'noreferrer' });
  }
  return body;
}

function plain(text) {
  const body = el('div', { className: 'plain', dir: direction(text) });
  let end = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]]/g)) {
    body.append(text.slice(end, m.index), el('a', { href: m[0], target: '_blank', rel: 'noreferrer', dir: 'ltr' }, m[0]));
    end = m.index + m[0].length;
  }
  body.append(text.slice(end));
  return body;
}

function heading(title, meta, ...actions) {
  return el('header', {},
    el('h2', { dir: direction(title) }, title),
    el('div', { className: 'meta' }, meta),
    actions.length ? el('div', { className: 'actions' }, ...actions) : null);
}

function toFirstMark(pane) {
  pane.querySelector('mark')?.scrollIntoView({ block: 'center' });
}

function anchoredSource(doc) {
  const { start_line: start, end_line: end } = doc.source_anchor;
  const lines = doc.text.split('\n');
  const before = lines.slice(0, start - 1).join('\n');
  const selected = lines.slice(start - 1, end).join('\n');
  const after = lines.slice(end).join('\n');
  const anchor = el('mark', { className: 'source-anchor' }, selected);
  const source = el('pre', { className: 'source', dir: direction(doc.text) },
    start > 1 ? before + '\n' : '', anchor, end < lines.length ? '\n' + after : '');
  return { anchor, source };
}

export function showDoc(pane, doc, regex, { onDoc, onSearch }) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(doc.text);
  const name = front && /^title:\s*["']?(.+?)["']?\s*$/m.exec(front[1])?.[1];
  const text = front ? doc.text.slice(front[0].length) : doc.text;
  let body;
  if (doc.kind === 'markdown') body = markdown(text.replace(/^\s*# .*\r?\n/, ''));
  else if (doc.kind === 'text') body = el('pre', { className: 'source', dir: direction(doc.text) }, doc.text);
  else body = el('p', {}, t.binary);
  const firstHeading = /^\s*# (.*)$/m.exec(text.slice(0, 500))?.[1];
  pane.append(
    heading((doc.kind === 'markdown' && (firstHeading || name)) || doc.name, el('bdi', { className: 'path' }, doc.path),
      ...(doc.obsidian ? [el('a', { className: 'button', href: doc.obsidian }, t.obsidian)] : [])),
    doc.cut ? el('p', { className: 'hint' }, t.cut) : '');
  let anchor;
  if (doc.source_anchor) {
    const source = anchoredSource(doc);
    anchor = source.anchor;
    pane.append(el('p', { className: 'hint' }, `עוגן מאומת בשורה ${doc.source_anchor.start_line}`),
      doc.kind === 'markdown' ? el('details', {}, el('summary', {}, 'תצוגת מסמך מעוצבת'), body) : '',
      source.source);
  } else {
    pane.append(body);
  }
  body.addEventListener('click', (event) => {
    const href = event.target.closest('a[href]')?.getAttribute('href');
    if (!href || /^https?:|^mailto:|^obsidian:/i.test(href)) return;
    event.preventDefault();
    if (href.startsWith('wikilink:')) {
      onSearch(decodeURIComponent(href.slice(9)).split('#')[0].split('/').pop());
    } else if (!href.startsWith('#') && !/^[a-z][\w+.-]*:/i.test(href)) {
      onDoc(decodeURIComponent(new URL(href, `http://x${encodeURI(doc.path)}`).pathname));
    }
  });
  highlight(body, regex);
  if (anchor) anchor.scrollIntoView({ block: 'center' });
  else toFirstMark(body);
  return body;
}

export function showSession(pane, session, regex) {
  const { messages } = session;
  const matches = messages.flatMap((m, i) => (contains(regex, m.text) ? [i] : []));
  const start = matches[0] ?? 0;
  let from = Math.max(0, start - 4);
  let to = Math.min(messages.length, start + SESSION_STEP);
  let current = 0;

  const counter = el('span', { className: 'hint' });
  const next = el('button', { className: 'button', onclick: () => jump((current + 1) % matches.length) }, t.nextMatch);
  const earlier = el('button', { className: 'button wide', onclick: () => grow(-1) }, t.earlier);
  const later = el('button', { className: 'button wide', onclick: () => grow(1) }, t.later);
  const turns = el('div');
  pane.append(
    heading(session.title || t.untitled(session.project),
      trail([t.clis[session.cli] ?? session.cli, session.project, whenFull(session.ts)]),
      ...(matches.length > 1 ? [next, counter] : [])),
    messages.length ? '' : el('p', {}, t.noMessages), earlier, turns, later);

  function turn(message, index) {
    const isMe = message.role === 'user';
    const body = isMe ? plain(message.text) : markdown(message.text);
    const node = el('section', { className: `turn ${isMe ? 'mine' : ''}` },
      el('div', { className: 'who' }, isMe ? t.me : t.agent, el('time', {}, whenFull(message.ts))), body);
    node.dataset.index = index;
    if (message.text.length > LONG && !matches.includes(index)) {
      body.classList.add('clipped');
      const button = el('button', { className: 'link', onclick: () => { body.classList.remove('clipped'); button.remove(); } }, t.expand);
      node.append(button);
    }
    highlight(body, regex);
    return node;
  }
  function update() {
    earlier.hidden = from === 0;
    later.hidden = to >= messages.length;
    counter.textContent = t.match(current + 1, matches.length);
  }
  function grow(direction) {
    if (direction < 0) {
      const anchor = turns.firstChild;
      const top = anchor.getBoundingClientRect().top;
      const until = from;
      from = Math.max(0, from - SESSION_STEP);
      turns.prepend(...messages.slice(from, until).map((m, i) => turn(m, from + i)));
      const scroller = pane.scrollHeight > pane.clientHeight + 1 ? pane : document.scrollingElement;
      scroller.scrollTop += anchor.getBoundingClientRect().top - top;
    } else {
      const since = to;
      to = Math.min(messages.length, to + SESSION_STEP);
      turns.append(...messages.slice(since, to).map((m, i) => turn(m, since + i)));
    }
    update();
  }
  function jump(n) {
    current = n;
    while (matches[n] < from) grow(-1);
    while (matches[n] >= to) grow(1);
    const node = turns.querySelector(`[data-index="${matches[n]}"]`);
    (node.querySelector('mark') ?? node).scrollIntoView({ block: 'center' });
    update();
  }
  turns.append(...messages.slice(from, to).map((m, i) => turn(m, from + i)));
  update();
  toFirstMark(turns);
}

export function showChat(pane, chat, regex, { onMore }) {
  const { conversation, messages } = chat;
  pane.append(heading(conversation.name || conversation.id, t.channels[conversation.channel] ?? conversation.channel));
  if (onMore) pane.append(el('button', { className: 'button wide', onclick: onMore }, t.moreMessages));
  const thread = el('div', { className: 'chat' });
  let day = '';
  for (const message of messages) {
    const date = new Date(message.ts * 1000);
    const thisDay = date.toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'numeric', year: 'numeric' });
    if (thisDay !== day) thread.append(el('div', { className: 'day' }, (day = thisDay)));
    const body = plain(message.text ?? '');
    if (message.match) highlight(body, regex);
    const named = !message.from_me && message.sender && message.sender !== conversation.name;
    thread.append(el('div', { className: `bubble ${message.from_me ? 'mine' : ''} ${message.match ? 'match' : ''}` },
      named ? el('b', { dir: 'auto' }, message.sender) : '', body,
      el('time', {}, date.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }))));
  }
  pane.append(thread);
  if (onMore) pane.append(el('button', { className: 'button wide', onclick: onMore }, t.moreMessages));
  thread.querySelector('.match')?.scrollIntoView({ block: 'center' });
}
