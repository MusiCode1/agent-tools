// State lives in the address, so Back, reload and new tabs all work.
import { t } from './strings.js';
import { highlight, matcher } from './highlight.js';
import { direction, el, showChat, showDoc, showSession, trail, when } from './readers.js';

const $ = (id) => document.getElementById(id);
const SOURCES = ['comms', 'diary', 'docs', 'sessions'];
const FEW = 4;
let searchAbort, openAbort;
let shown = {};
let documentTerms = [];
let documentBody;
let querySuggestion;
const redraws = new Map();
const classifications = new Map();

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
  const intent = params.get('intent');
  const q = params.get('q') ?? '';
  const mode = params.get('mode') === 'original' ? 'original' : '';
  const retry = params.get('retry');
  return {
    q,
    src: SOURCES.includes(src) ? src : 'all',
    since: Object.hasOwn(t.since, since) ? since : '',
    intent: Object.hasOwn(t.intents, intent) ? intent : '',
    display: params.get('display') === 'compact' ? 'compact' : '',
    mode,
    retry: q && !mode && !since && retry?.trim() && retry !== q ? retry : '',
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
const effectiveQuery = (s) => s.retry || s.q;

function notice(title, text, ...more) {
  $('top').hidden = $('main').hidden = true;
  $('notice').hidden = false;
  $('notice').replaceChildren(el('h1', {}, title), el('p', {}, text), ...more);
}

// Results -----------------------------------------------------------------------

const lifecycle = (h) => Object.hasOwn(t.lifecycle, h.effective_lifecycle)
  ? h.effective_lifecycle : 'unknown';

function renderSuggestion() {
  const panel = $('query-suggestion');
  if (!panel) return;
  const s = state();
  panel.replaceChildren();
  const retry = s.retry;
  const proposal = querySuggestion?.kind === 'remove_framing' && querySuggestion.query;
  if (retry) {
    panel.append(t.retryActive, ' ', el('bdi', {}, retry), ' ',
      el('a', { href: address({ retry: '', mode: 'original', open: '' }) }, t.retryReturn));
  } else if (proposal && $('q').value === s.q) {
    panel.append(t.retryPrompt, ' ', el('a', { href: address({ retry: proposal, open: '' }) },
      el('bdi', {}, proposal)));
  }
  panel.hidden = !panel.hasChildNodes();
}

function badges(h, concise = false) {
  const status = lifecycle(h);
  const kind = t.kinds[h.kind] ?? (concise ? t.groups[h.group] ?? t.groups.unclassified : null);
  const labels = [kind, t.lifecycle[status], t.decisions[h.decision_status]];
  return el('span', { className: 'badges' },
    ...labels.filter((label) => typeof label === 'string').map((label) => el('span', {}, label)));
}

function indexedDate(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const options = { dateStyle: 'short' };
  if (value.includes('T')) options.timeStyle = 'short';
  return el('time', { dateTime: value, dir: 'ltr' }, date.toLocaleString('he-IL', options));
}

function readerClassification() {
  const banner = $('doc-classification');
  const h = classifications.get(state().open);
  if (!banner || !h) return;
  banner.replaceChildren(badges(h), indexedDate(h.decided_on || h.verified_on),
    lifecycle(h) === 'history' ? el('p', { className: 'hint' }, t.historical) : '');
}

const matchLocations = {
  source_text: 'גוף המקור',
  tags: 'תגיות מקור',
  metadata: 'מטא־נתוני מקור',
  path: 'נתיב',
  index_preview: 'תצוגה מהאינדקס',
};

function matchDetails(hit) {
  const { match_provenance: provenance, enrichment } = hit;
  if (!provenance && !enrichment) return null;
  const matches = provenance?.matches ?? [];
  const keywords = enrichment?.matched_keywords ?? [];
  const generated = (enrichment?.matches ?? []).filter(({ value }) => !keywords.includes(value));
  const otherKeywords = (enrichment?.keywords ?? []).filter((word) => !keywords.includes(word));
  const unconfirmed = provenance?.unconfirmed_terms ?? [];
  return el('details', { className: 'match-details' },
    el('summary', {}, 'מילות מפתח וסיבת ההתאמה'),
    ...matches.map(({ term, form, kind, locations }) => el('div', {},
      el('bdi', {}, term === form ? term : `${term} → ${form}`), ' · ',
      kind === 'alias' ? 'כינוי · ' : kind === 'indexed_variant' ? 'חלופת כתיב · ' : '',
      locations.map((key) => matchLocations[key]).filter(Boolean).join(' / '))),
    keywords.length ? el('div', {}, 'מילות מפתח מהעשרה אוטומטית שהתאימו · ', trail(keywords)) : '',
    ...generated.map(({ value, terms }) => el('div', {}, 'מונח מהעשרה אוטומטית · ',
      el('bdi', {}, value), ' · ', trail(terms))),
    otherKeywords.length ? el('div', {}, 'מילות מפתח נוספות מהעשרה · ', trail(otherKeywords)) : '',
    unconfirmed.length ? el('div', {}, 'מונחים ללא התאמה מזוהה · ', trail(unconfirmed)) : '',
    !matches.length && !keywords.length && !generated.length ? el('div', {}, 'לא זוהו מונחים לתצוגה') : '');
}

function hit(source, h, concise = false) {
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
    open = `doc:${h.reader ?? h.path}`;
    title = h.title || h.name;
    meta = h.where;
    text = h.text;
    if (source === 'docs') {
      classifications.set(open, h);
      date = indexedDate(h.decided_on || h.verified_on);
    }
  }
  const explanation = h.explanation;
  const label = Object.hasOwn(t.explanation, explanation?.kind) ? t.explanation[explanation.kind] : '';
  const excerpt = concise
    ? label && explanation.text && el('span', { className: 'explanation' },
      el('span', { className: 'explanation-label' }, `${label}:`),
      el('bdi', { className: 'snippet', title: explanation.text }, explanation.text))
    : h.snippets
      ? el('span', {}, ...h.snippets.map((snippet) =>
        el('span', { className: 'snippet', dir: direction(snippet.text) },
          snippet.provenance === 'index_preview'
            ? el('span', { className: 'explanation-label' }, t.explanation.index_preview, ' · ') : '',
          snippet.text)))
      : el('span', { className: 'snippet', dir: direction(text) }, text);
  const mode = h.match_provenance?.mode;
  const matchLabel = mode === 'partial' ? 'התאמה חלקית' :
    mode === 'enrichment' ? 'התאמה בעזרת העשרה אוטומטית' :
    ['expanded', 'language'].includes(mode) ? 'התאמה בחיפוש מורחב' : '';
  const reading = h.source_anchor ? `עוגן מאומת בשורה ${h.source_anchor.start_line}` : 'אין עוגן מאומת במקור';
  const node = el('a', { className: 'hit', href: address({ open }) },
    el('span', { className: 'row' }, el('bdi', { className: 'name' }, title),
      typeof date === 'string' ? el('time', {}, date) : date),
    el('span', { className: 'sub' }, trail(meta, source === 'docs' || source === 'diary' ? ' ‹ ' : ' · ')),
    source === 'docs' ? badges(h, concise) : '',
    source === 'docs' ? el('span', { className: 'sub' },
      [matchLabel, reading].filter(Boolean).join(' · ')) : '',
    h.enrichment?.description ? el('span', { className: 'explanation' },
      el('span', { className: 'explanation-label' }, 'תיאור מהעשרה אוטומטית · '),
      el('bdi', { className: 'generated-description' }, h.enrichment.description)) : '',
    excerpt || '');
  node.dataset.open = open;
  const details = source === 'docs' && matchDetails(h);
  return details ? el('div', {}, node, details) : node;
}

function searchSources(s) {
  if (!s.intent) return s.src === 'all' ? SOURCES : [s.src];
  const supported = s.intent === 'troubleshoot' ? ['docs', 'sessions']
    : s.intent === 'sessions' ? ['sessions'] : ['docs'];
  return s.src === 'all' ? supported : supported.filter((source) => source === s.src);
}

function renderHits(body, source, result, regex, overview) {
  if (result.error) {
    body.replaceChildren(el('p', { className: 'hint error' }, sentence(new ApiError(result.error))));
    return;
  }
  const { hits, stale, fallback } = result;
  const few = overview ? hits.slice(0, FEW) : hits;
  const concise = source === 'docs' && state().display === 'compact';
  body.replaceChildren();
  const { language } = result;
  if (language?.status === 'expanded' && (language.flexible || language.additions?.length)) {
    body.append(el('p', { className: 'hint' }, t.expanded, ' ',
      ...language.additions.flatMap(({ term, alternatives }, index) => [
        index ? ' · ' : '', el('bdi', {}, term), ' → ', el('bdi', {}, alternatives.join(' / ')),
      ]), ' ',
      el('a', { className: 'literal-search', href: address({ mode: 'original', retry: '', open: '' }) },
        t.modes.original)));
  }
  if (language?.status === 'partial') body.append(el('p', { className: 'hint' }, t.partial));
  if (result.scan_capped || language?.scan_capped) body.append(el('p', { className: 'hint' }, t.scanCapped));
  if (fallback) body.append(el('p', { className: 'hint' }, t.fallback));
  if (source === 'docs' && !concise) {
    // Keep result order, including when a group reappears later in the ranking.
    let group, key;
    for (const h of few) {
      const current = Object.hasOwn(t.groups, h.group) ? h.group : 'unclassified';
      if (current !== key) {
        key = current;
        group = el('section', { className: 'result-group' }, el('h3', {}, t.groups[key]));
        body.append(group);
      }
      group.append(hit(source, h));
    }
  } else body.append(...few.map((h) => hit(source, h, concise)));
  for (const snippet of body.querySelectorAll('.snippet, .name')) highlight(snippet, regex);
  if (!few.length) body.append(el('p', { className: 'hint' }, t.empty));
  if (few.length < hits.length) body.append(el('a', { className: 'more', href: address({ src: source, retry: '', open: '' }) }, t.more));
  if (result.metadata_unavailable) body.append(el('p', { className: 'hint' }, t.metadataUnavailable));
  if (stale) body.append(el('p', { className: 'hint' }, t.stale));
  select(state().open);
  readerClassification();
}

async function fill(bodies, s, regex, signal) {
  const sources = [...bodies.keys()];
  const compact = s.src === 'all' && searchSources(s).length > 1;
  const combined = sources.length > 1;
  try {
    const q = effectiveQuery(s);
    const params = { src: combined ? 'technical' : sources[0], q, n: compact ? FEW + 1 : 50 };
    if (s.mode && sources.includes('docs')) params.mode = s.mode;
    if (s.intent) params.intent = s.intent;
    if (s.since) {
      const from = new Date(Date.now() - s.since * 864e5);
      params.since = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`;
    }
    const result = await api('search', params, signal);
    if (signal.aborted) return;
    const parts = [];
    for (const [source, body] of bodies) {
      const part = combined ? result.parts?.[source] ?? { error: 'failed' } : result;
      parts.push(part);
      if (source === 'docs') {
        documentTerms = part.language?.additions.flatMap((row) => row.alternatives) ?? [];
        if (documentBody && documentTerms.length) {
          const hadMatch = documentBody.querySelector('mark');
          highlight(documentBody, matcher('', documentTerms));
          if (!hadMatch && !$('reader').querySelector('.source-anchor')) {
            documentBody.querySelector('mark')?.scrollIntoView({ block: 'center' });
          }
        }
      }
      const hitMatcher = source === 'docs' ? matcher(q, documentTerms) : regex;
      const redraw = () => renderHits(body, source, part, hitMatcher, compact);
      redraws.set(source, redraw);
      redraw();
    }
    return parts;
  } catch (error) {
    if (error.name === 'AbortError') return;
    for (const body of bodies.values()) body.replaceChildren(el('p', { className: 'hint error' }, sentence(error)));
  }
}

function search(s) {
  searchAbort?.abort();
  searchAbort = new AbortController();
  const { signal } = searchAbort;
  redraws.clear();
  classifications.clear();
  documentTerms = [];
  querySuggestion = null;
  const list = $('list');
  list.scrollTop = 0;
  document.title = s.q ? `${s.q} · ${t.title}` : t.title;
  if (!s.q) return list.replaceChildren();
  const regex = matcher(effectiveQuery(s));
  const sources = searchSources(s);
  if (!sources.length) return list.replaceChildren(el('p', { className: 'hint error' }, t.errors.unsupported));
  const bodies = new Map();
  const panel = el('p', { id: 'query-suggestion', className: 'hint', hidden: true });
  list.replaceChildren(panel, ...sources.map((source) => {
    const body = el('div', { className: 'body' }, el('p', { className: 'hint' }, t.searching));
    bodies.set(source, body);
    return el('section', { className: 'group' }, s.src === 'all' ? el('h2', {}, t.sources[source]) : '', body);
  }));
  renderSuggestion();
  const requests = s.intent === 'troubleshoot' && sources.length > 1 && !s.since
    ? [fill(bodies, s, regex, signal)]
    : [...bodies].map((entry) => fill(new Map([entry]), s, regex, signal));
  if (s.retry || s.mode || s.since) return;
  Promise.all(requests).then((replies) => {
    if (signal.aborted || replies.some((reply) => !reply)) return;
    const parts = replies.flat();
    if (parts.some((part) => part.error || part.stale || part.metadata_unavailable || part.scan_capped || part.hits.length
      || part.language?.scan_capped || part.language?.status === 'partial')) return;
    querySuggestion = parts.find((part) => part.query_suggestion)?.query_suggestion;
    renderSuggestion();
  });
}

function select(open) {
  for (const node of document.querySelectorAll('.hit')) {
    node.toggleAttribute('aria-current', Boolean(open) && node.dataset.open === open);
  }
}

// Source status -----------------------------------------------------------------

const f = t.freshness;

function reportFields(fields) {
  return el('dl', {}, ...fields.flatMap(([label, value]) => [
    el('dt', {}, label), el('dd', {}, value || f.unknown),
  ]));
}

function observedDate(stamp, age) {
  const date = indexedDate(stamp);
  if (!date) return null;
  return el('span', {}, date, Number.isFinite(age) ? ` (${f.age(Math.floor(age / 60))})` : '');
}

function observation(row, more = []) {
  const fields = [
    [f.updateLabel, f.update[row.update_status] ?? f.unknown],
    [f.check, observedDate(row.last_checked_at, row.check_age_seconds)],
    [f.success, observedDate(row.last_success_at, row.success_age_seconds)],
    ...(row.last_outcome === 'error' ? [[f.checkResult, f.failedCheck]] : []),
    [f.threshold, row.warning_after_seconds && f.minutes(row.warning_after_seconds / 60)],
  ];
  return reportFields([...fields, ...more]);
}

function sourceRow(row, extra) {
  return el('li', {},
    el('h3', {}, el('bdi', {}, row.id)),
    observation(row, extra));
}

function repository(row) {
  return sourceRow({ ...row, update_status: row.update_status ?? row.status }, [
    [f.completed, observedDate(row.last_indexed_at, row.index_age_seconds)],
    [f.checkout, indexedDate(row.last_synced_at)],
    [f.syncedRevision, row.synced_revision && el('code', { dir: 'ltr' }, row.synced_revision)],
    [f.indexedRevision, row.indexed_revision && el('code', { dir: 'ltr' }, row.indexed_revision)],
  ]);
}

function sourceStatus(title, status, knowledge) {
  const rows = knowledge ? status.repositories : status.machines;
  const details = knowledge ? observation(status.index_update ?? { last_success_at: status.last_index_success })
    : el('p', { className: 'repo-state' }, f.cycle);
  return el('section', { className: 'source-status' },
    el('h2', {}, title),
    reportFields([
      [f.searchLabel, f.search[status.search_status] ?? f.unknown],
      [f.searchCheck, indexedDate(status.search_checked_at)],
      ...(knowledge && status.metadata === 'error' ? [[f.metadata, f.search.error]] : []),
    ]),
    status.search_status === 'denied' ? null : details,
    status.search_status === 'denied' ? null : (rows?.length
      ? el('ul', {}, ...rows.map(knowledge ? repository : (row) => sourceRow(row)))
      : el('p', {}, f.missing)));
}

async function loadFreshness() {
  const body = $('freshness-body');
  if (body.getAttribute('aria-busy') === 'true') return;
  body.setAttribute('aria-busy', 'true');
  $('freshness-label').textContent = f.loading;
  const reports = await Promise.allSettled([api('knowledge-status', {}), api('sessions-status', {})]);
  const contents = reports.map((result, index) => {
    const title = index === 0 ? t.sources.docs : t.sources.sessions;
    return result.status === 'fulfilled' ? sourceStatus(title, result.value, index === 0)
      : el('section', { className: 'source-status' }, el('h2', {}, title), el('p', {}, f.unavailable));
  });
  const button = body.querySelector('button') ?? el('button', { type: 'button', className: 'button' }, f.reload);
  if (!button.parentNode) {
    button.addEventListener('click', loadFreshness);
    body.append(button);
  }
  for (const child of [...body.children]) if (child !== button) child.remove();
  for (const node of contents) body.insertBefore(node, button);
  $('freshness-label').textContent = f.label;
  body.removeAttribute('aria-busy');
}

// Reading -----------------------------------------------------------------------

async function read(s, around = 10) {
  openAbort?.abort();
  openAbort = new AbortController();
  const { signal } = openAbort;
  const pane = $('reader');
  documentBody = null;
  document.body.classList.toggle('reading', Boolean(s.open));
  select(s.open);
  if (!s.open) return pane.replaceChildren();
  const back = el('a', { className: 'back', href: address({ open: '' }) }, t.back);
  pane.replaceChildren(back, el('p', { className: 'hint' }, t.loading));
  pane.scrollTop = 0;
  if (around === 10) document.scrollingElement.scrollTop = 0;
  const kind = s.open.slice(0, s.open.indexOf(':'));
  const id = s.open.slice(kind.length + 1);
  const q = effectiveQuery(s);
  const regex = matcher(q);
  try {
    if (kind === 'doc') {
      const doc = await api('doc', { path: id }, signal);
      pane.replaceChildren(back, el('div', { id: 'doc-classification' }));
      readerClassification();
      documentBody = showDoc(pane, doc, matcher(q, documentTerms), {
        onDoc: (path) => go({ open: `doc:${path}` }),
        onSearch: (q) => go({ q, retry: '', src: 'docs', intent: '', open: '' }),
      });
    } else if (kind === 'session') {
      const session = await api('session', { id }, signal);
      pane.replaceChildren(back);
      showSession(pane, session, regex);
    } else if (kind === 'comms') {
      const chat = await api('message', { ref: id, around }, signal);
      pane.replaceChildren(back);
      const more = around < 300 && chat.messages.length > around;
      showChat(pane, chat, regex, { onMore: more ? () => read(s, Math.min(300, around * 4)) : null });
    } else {
      throw new ApiError('missing');
    }
  } catch (error) {
    if (error.name === 'AbortError') return;
    pane.replaceChildren(back, el('p', { className: 'hint error' }, sentence(error)));
  }
}

// Page --------------------------------------------------------------------------

function apply() {
  const s = state();
  if (shown.q !== s.q || document.activeElement !== $('q')) $('q').value = s.q;
  $('since').value = s.since;
  $('intent').value = s.intent;
  $('display').value = s.display;
  $('mode').value = s.mode;
  $('mode').hidden = $('display').hidden = !searchSources(s).includes('docs');
  for (const chip of $('sources').children) {
    chip.href = address({ src: chip.dataset.source, retry: '', open: '' });
    chip.toggleAttribute('aria-current', chip.dataset.source === s.src);
  }
  const searchChanged = ['q', 'retry', 'src', 'since', 'intent', 'mode'].some((key) => shown[key] !== s[key]);
  const openChanged = shown.open !== s.open;
  const displayChanged = shown.display !== s.display;
  shown = s;
  if (searchChanged) search(s);
  else {
    if (displayChanged) {
      for (const redraw of redraws.values()) redraw();
      const back = $('reader').querySelector('.back');
      if (back) back.href = address({ open: '' });
    }
    for (const node of document.querySelectorAll('.hit')) node.href = address({ open: node.dataset.open });
    for (const node of document.querySelectorAll('.literal-search')) {
      node.href = address({ mode: 'original', retry: '', open: '' });
    }
    if (displayChanged) renderSuggestion();
  }
  if (openChanged || searchChanged) read(s);
  if (openChanged && s.open && matchMedia('(max-width: 839px)').matches) $('reader').focus();
}

function start() {
  $('top').hidden = $('main').hidden = false;
  document.title = t.title;
  Object.assign($('q'), { placeholder: t.placeholder, ariaLabel: t.placeholder });
  $('since').ariaLabel = t.sinceLabel;
  $('intent').ariaLabel = t.intentLabel;
  $('display').ariaLabel = t.displayLabel;
  $('mode').ariaLabel = t.modeLabel;
  $('sources').ariaLabel = t.sourceLabel;
  // Object keys that look like numbers come first, so the empty choice is added explicitly.
  for (const value of ['', '7', '30', '365']) $('since').append(el('option', { value }, t.since[value]));
  for (const [value, label] of Object.entries(t.intents)) $('intent').append(el('option', { value }, label));
  for (const [value, label] of Object.entries(t.displays)) $('display').append(el('option', { value }, label));
  for (const [value, label] of Object.entries(t.modes)) $('mode').append(el('option', { value }, label));
  for (const source of ['all', ...SOURCES]) {
    const chip = el('a', { className: 'chip' }, t.sources[source]);
    chip.dataset.source = source;
    $('sources').append(chip);
  }
  $('form').addEventListener('submit', (event) => {
    event.preventDefault();
    const q = $('q').value.trim() ? $('q').value : '';
    if (matchMedia('(pointer: coarse)').matches) $('q').blur();
    if (q === state().q && !state().open && !state().retry) { shown = {}; apply(); }
    else go({ q, retry: '', open: '' });
  });
  $('q').addEventListener('input', renderSuggestion);
  $('since').addEventListener('change', () => go({ since: $('since').value, retry: '', open: '' }));
  $('intent').addEventListener('change', () => go({ intent: $('intent').value, retry: '', open: '' }));
  $('display').addEventListener('change', () => go({ display: $('display').value }));
  $('mode').addEventListener('change', () => go({ mode: $('mode').value, retry: '', open: '' }));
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
  $('freshness-label').textContent = f.label;
  $('freshness').addEventListener('toggle', (event) => {
    if (event.currentTarget.open) loadFreshness();
  });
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
