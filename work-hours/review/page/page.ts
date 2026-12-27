/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { Choice, Decisions, PageData, PageMessage, SheetRow } from "../../contract";
import { type Block, counts } from "../../hours/core";
import { type Clock, clock, DAY, HOUR } from "../../time";
import { answersOf, type Sum, sumUp, threadOf } from "../core";
import { dayMonth, dayOf, exact, isoDay, ltr, money, short, time, two, weekday } from "./format";
import { T, WEEKDAYS } from "./words";

const $ = <E extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as E;
const input = (id: string) => $<HTMLInputElement>(id);
function add<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  parent.append(n);
  return n;
}
const button = (parent: HTMLElement, className: string, text = "") => { const b = add(parent, "button", className, text); b.type = "button"; return b; };
const target = (e: Event, selector: string) => (e.target instanceof Element ? e.target.closest<HTMLElement>(selector) : null);

const ZOOM = 26;
type Shown = { day: number; start: number; end: number } & ({ sheet: SheetRow; block?: undefined } | { block: Block<PageMessage>; sheet?: undefined });
let data: PageData, local: Clock, decisions: Decisions = {}, answers = new Map<string, boolean>(), shown = new Map<number, Shown[]>();
let detail: { key: string } | { day: number } | "window" | null = null, scrolled = false;

const wall = (at: number, seconds = false) => time(local.wall(at), seconds);
const names = (labels: number[]) => labels.map((l) => data.labels[l]).join(", ");
const hour = () => `${two(data.dayStartHour)}:00`;
const least = () => short(data.minRowMinutes * 60_000);
const stamp = (at: number) => `${dayMonth(Math.floor(local.wall(at) / DAY))}, ${wall(at)}`;

function settings() {
  const [a, b] = [dayOf(input("from").value), dayOf(input("to").value)];
  return { gapMinutes: +input("gap").value, padMinutes: +input("pad").value, zoom: +input("zoom").value, days: { from: Math.min(a, b), to: Math.max(a, b) } };
}
type Settings = ReturnType<typeof settings>;
const defaults = () => ({ gap: String(data.gapMinutes), pad: "0", zoom: String(ZOOM), from: isoDay(local.day(data.from)), to: isoDay(local.day(data.to)) });
const reset = () => { for (const [id, value] of Object.entries(defaults())) input(id).value = value; };

// The sum

function renderSum(sum: Sum, s: Settings): void {
  const root = $("summary"), { recorded, proposed, proposal } = sum, total = recorded + proposed;
  const minute = (ms: number) => Math.round(ms / 60_000) * 60_000, whole = minute(recorded) + minute(proposed); // The parts that are shown add up to the total that is shown.
  root.replaceChildren();
  const ledger = add(root, "div", "ledger");
  const line = (mark: string, label: string, sub: string, ms: number, real: number, extra = "") => {
    const l = add(ledger, "div", `line ${extra}`), what = add(l, "span");
    if (mark) add(what, "i", mark);
    what.append(label);
    if (sub) add(what, "small", "", sub);
    add(l, "span", "num", short(ms)).title = T.exact(exact(real));
  };
  const inRange = data.rows.filter((r) => { const d = local.day(r.start); return d >= s.days.from && d <= s.days.to; });
  line("mark-rec", T.inSheet, T.rows(inRange.length), recorded, recorded);
  line("mark-est", T.toAdd, proposal.rows.length ? T.rows(proposal.rows.length) : T.noDays(least()), proposed, proposed);
  line("", T.total, "", whole, total, "total");

  const side = add(root, "div", "side"), goals = [...data.goals], main = goals.pop();
  add(add(side, "p", "money", ltr(money(total, data.rate, data.currency))), "small", "", T.perHour(`${data.currency}${data.rate}`));
  const rest = (hours: number) => hours * HOUR - total;
  const mainText = main ? (rest(main.hours) > 0 ? T.left(short(rest(main.hours)), main.hours) : T.passed(short(-rest(main.hours)), main.hours)) : "";
  if (main) add(side, "p", "goal", mainText);
  for (const g of goals) {
    const name = T.goalName(g.hours, g.label);
    add(side, "p", "subgoal", rest(g.hours) > 0 ? T.leftToGoal(short(rest(g.hours)), name) : recorded >= g.hours * HOUR ? T.goalInSheet(name) : T.goalIfAdded(name));
  }

  const scale = Math.max((main?.hours ?? 0) * HOUR, total, 1), part = (ms: number) => `${(ms / scale * 100).toFixed(2)}%`;
  const bar = add(root, "div", "bar"), track = add(bar, "div", "bar-track");
  bar.setAttribute("role", "img");
  bar.setAttribute("aria-label", T.barLabel(short(recorded), short(proposed), main?.hours));
  add(track, "span", "mark-rec").style.width = part(recorded);
  add(track, "span", "mark-est").style.width = part(proposed);
  add(bar, "span", "tick is-start", "0");
  for (const g of data.goals) {
    if (g.hours * HOUR === scale) add(bar, "span", "tick is-end", String(g.hours));
    else add(bar, "span", "tick", String(g.hours)).style.insetInlineStart = part(g.hours * HOUR);
  }

  const notes = add(root, "div", "sum-notes"), open = data.questions.filter((q) => !answers.has(q.key)).length;
  if (open) {
    const p = add(notes, "p", "open");
    add(p, "a", "", T.waiting(open)).href = "#reviewPanel";
    p.append(T.notInSum);
  }
  const fromAnswers = proposed - sumUp(data, new Map(), local, s).proposed;
  if (fromAnswers > 0) add(notes, "p", "", T.fromAnswers(short(fromAnswers)));
  if (proposal.short >= 60_000) add(notes, "p", "", T.shortDays(short(proposal.short), least()));
  $("reviewLiveMirror").textContent = T.mirror(short(whole), mainText);
}

function renderRows({ proposal, proposed }: Sum): void {
  const { rows } = proposal, table = $("draftTable");
  $("draftCountPill").textContent = rows.length ? T.draftCount(short(proposed), rows.length) : "";
  $("draftNote").hidden = $("draftTableWrap").hidden = !rows.length;
  $("draftEmpty").hidden = rows.length > 0;
  $("draftEmptyTitle").textContent = T.emptyTitle(least());
  $("draftEmptyHint").textContent = proposal.short ? T.emptyShort(short(proposal.short)) : T.empty;
  $("draftNote").textContent = T.draftNote(least(), data.reportedUntil === null ? "" : dayMonth(local.day(data.reportedUntil - 1)));
  table.replaceChildren();
  const head = add(add(table, "thead"), "tr"), body = add(table, "tbody");
  T.draftHead.forEach((text, i) => add(head, "th", ["", "", "", "th-proj", "th-dur"][i], text));
  for (const r of rows) {
    const tr = add(body, "tr"), date = add(tr, "td", "td-date"), w = WEEKDAYS[weekday(r.day)]!, link = button(date, "daylink", dayMonth(r.day));
    link.dataset.day = String(r.day);
    link.setAttribute("aria-label", T.showDay(dayMonth(r.day), w));
    add(date, "span", "note", ` ${T.weekday(w)}`);
    add(add(tr, "td", "td-start"), "span", "num", wall(r.start)).title = wall(r.start, true);
    add(add(tr, "td", "td-end"), "span", "num", wall(r.end)).title = wall(r.end, true);
    add(tr, "td", "td-proj", names(r.labels) + (r.overlaps ? ` · ${T.overlaps}` : ""));
    add(add(tr, "td", "td-dur"), "span", "num", short(r.end - r.start)).title = T.exact(exact(r.end - r.start));
  }
  const foot = add(add(table, "tfoot"), "tr");
  add(foot, "td", "", T.total); add(foot, "td", "tf-empty"); add(foot, "td", "tf-empty");
  add(foot, "td", "tf-money", ltr(money(proposed, data.rate, data.currency)));
  add(add(foot, "td", "tf-dur"), "span", "num", short(proposed)).title = T.exact(exact(proposed));
}

// The month

const place = (at: number, height: number) => `${((local.wall(at) - data.dayStartHour * HOUR) % DAY) / DAY * height}px`;

function renderMonth(sum: Sum, s: Settings): void {
  const height = s.zoom * 24, withSheet = input("showExisting").checked, withOther = input("showOther").checked;
  const axis = $("axis"), cols = $("cols"), other = Map.groupBy(withOther ? data.messages.filter((m) => m.state === "other") : [], (m) => local.day(m.at));
  axis.style.height = `${height}px`;
  axis.replaceChildren();
  for (let i = 0; i <= 24; i += s.zoom < 18 ? 4 : 2) add(axis, "div", "", `${two((data.dayStartHour + i) % 24)}:00`).style.top = `${i * s.zoom}px`;

  cols.replaceChildren();
  let first = false;
  for (let day = s.days.from; day <= s.days.to; day++) {
    const mine = sum.blocks.filter((b) => b.day === day), sheet = data.rows.filter((r) => local.day(r.start) === day), w = WEEKDAYS[weekday(day)]!;
    const fresh = mine.reduce((t, b) => t + b.charge, 0), counted = fresh >= data.minRowMinutes * 60_000 && fresh > 0;
    const items: Shown[] = [...mine.map((block) => ({ day, start: block.start, end: block.end, block })), ...(withSheet ? sheet.map((r) => ({ day, start: r.start, end: r.end, sheet: r })) : [])]
      .sort((a, b) => a.start - b.start);
    shown.set(day, items);
    const col = add(cols, "div", counted ? "col has-new" : "col"), head = add(col, "div", "colhead");
    const otherMonth = isoDay(day).slice(0, 7) !== data.month; // The hours before the first work day of the month starts.
    const date = button(head, otherMonth ? "date is-prev" : "date", otherMonth ? dayMonth(day) : String(Number(isoDay(day).slice(8))));
    date.dataset.day = String(day);
    date.setAttribute("aria-label", T.showDay(dayMonth(day), w));
    add(head, "div", "dow", w);
    if (fresh > 0) { add(head, "div", counted ? "new" : "new is-short", short(fresh)).title = T.newOnDay(exact(fresh), counted); first = true; }
    const recorded = sheet.reduce((t, r) => t + r.end - r.start, 0);
    if (recorded) add(head, "div", "rec", short(recorded)).title = T.sheetOnDay(exact(recorded));

    const track = add(col, "div", "track");
    track.style.height = `${height}px`;
    for (let i = 0; i <= 24; i += 6) add(track, "div", "hr").style.top = `${i * s.zoom}px`;
    for (const m of other.get(day) ?? []) add(track, "div", "dot").style.top = place(m.at, height);
    items.forEach((x, i) => {
      const bar = button(track, x.sheet ? "blk existing" : "blk");
      bar.dataset.window = `${day}:${i}`;
      bar.setAttribute("aria-label", `${dayMonth(day)} ${wall(x.start)}–${wall(x.end)} ${x.sheet ? T.barSheet : T.barNew(exact(x.block.charge))}`);
      bar.style.top = place(x.start, height);
      bar.style.height = `${Math.max(4, (x.end - x.start) / DAY * height)}px`;
      // The coloured share of the width is the share that counts, so the coloured area is the counted time.
      if (x.block) add(bar, "span", "fill").style.width = `${x.block.elapsed > 0 ? Math.min(100, x.block.charge / x.block.elapsed * 100) : 100}%`;
    });
  }
  $("jumpNewBtn").hidden = !first;
  if (first && !scrolled) { scrolled = true; requestAnimationFrame(() => scrollTo(cols.lastElementChild, false)); }

  const legend = $("legend");
  legend.replaceChildren();
  for (const [mark, text] of [["mark-rec", T.inSheet], ["mark-est", T.estimate], ...(withOther ? [["mark-other", T.notWork]] : [])] as [string, string][]) {
    const item = add(legend, "span"); add(item, "i", mark); item.append(text);
  }
  $("explanation").textContent = T.explanation(hour(), s.padMinutes);
}

const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
function scrollTo(col: Element | null, smooth: boolean): void {
  if (!col) return;
  const box = $("timelineScroller"), a = col.getBoundingClientRect(), b = box.getBoundingClientRect();
  box.scrollBy({ left: a.left - b.left - (b.width - a.width) / 2, behavior: smooth && !calm() ? "smooth" : "auto" });
}

function renderWindows(): void {
  const table = $("blocksTable"), all = [...shown.values()].flat();
  $("blocksCountPill").textContent = String(all.length);
  table.replaceChildren();
  const head = add(add(table, "thead"), "tr"), body = add(table, "tbody");
  for (const text of T.windowsHead) add(head, "th", "", text);
  for (const x of all) {
    const tr = add(body, "tr"), b = x.block, cells = [dayMonth(x.day), wall(x.start, true), wall(x.end, true), exact(x.end - x.start), exact(b ? b.charge : x.end - x.start),
      b ? String(b.messages.length) : "—", b ? String(b.workCount) : "—"];
    for (const text of cells) add(tr, "td", "num", text);
    add(tr, "td", "", b ? names(b.labels) : x.sheet!.note);
    add(tr, "td", "", b ? T.draft : T.existing);
  }
}

// The questions

function renderQuestions(): void {
  const { questions } = data, root = $("reviewSessions"), open = questions.filter((q) => !answers.has(q.key)).length;
  $("reviewPanel").hidden = !questions.length;
  $("reviewStatusPill").textContent = open ? T.stillOpen(open, questions.length) : T.allAnswered;
  root.replaceChildren();
  for (const q of questions) {
    const given = answers.get(q.key), value: Choice = given === undefined ? "" : given ? "work" : "exclude", title = q.title || threadOf(q.key);
    const card = add(root, "article", "review-session"), info = add(card, "div");
    add(info, "h3", "", title);
    add(info, "div", "meta", `${q.label || T.noLabel} · ${T.messages(q.count)} · ${ltr(`${stamp(q.from)} – ${stamp(q.to)}`)}`);
    add(info, "div", "reason", q.reason || T.noReason);
    const actions = add(card, "div", "review-actions"), group = add(actions, "div", "seg-group");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", T.choiceFor(title));
    for (const [choice, text] of T.choices) {
      const b = button(group, "seg-btn", text);
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(value === choice));
      b.tabIndex = value === choice ? 0 : -1;
      b.dataset.key = q.key; b.dataset.choice = choice;
    }
    button(actions, "link", T.toMessages).dataset.messagesOf = q.key;
  }
}

function openDetail(title: string, hint: string, messages: PageMessage[] | null, scroll: boolean): void {
  const list = $("messageList");
  $("detail").hidden = false;
  $("detailTitle").textContent = title;
  $("detailHint").textContent = hint;
  list.replaceChildren();
  for (const m of messages ?? []) {
    const row = add(list, "article", "msg"), meta = add(row, "div", "msgmeta"), top = add(meta, "div");
    const waits = m.state === "ask" && !answers.has(m.key);
    add(top, "b", "", wall(m.at, true));
    add(top, "span", waits ? "tag tag-open" : "tag", waits ? T.state.ask : counts(m, answers) ? T.state.work : m.state === "ask" ? T.state.excluded : T.state.other);
    add(meta, "div", "", [data.labels[m.label], data.machines[m.machine], data.sources[m.source]].filter(Boolean).join(" · "));
    add(meta, "div", "msganchor", T.anchor(threadOf(m.key), m.id));
    add(row, "div", "msgtext", m.text ?? T.noText).dir = "auto";
  }
  if (messages && !messages.length) add(list, "div", "note", T.noMessages);
  if (scroll) $("detail").scrollIntoView({ behavior: calm() ? "auto" : "smooth", block: "nearest" });
}
function showQuestion(key: string, scroll = true): void {
  const q = data.questions.find((x) => x.key === key), list = data.messages.filter((m) => m.key === key);
  if (!q) return;
  detail = { key };
  openDetail(T.questionTitle(q.title || threadOf(key)), `${T.messages(list.length)} · ${q.label || T.noLabel} · ${q.reason || T.noReason}`, list, scroll);
}
function showDay(day: number, scroll = true): void {
  const list = data.messages.filter((m) => local.day(m.at) === day);
  detail = { day };
  openDetail(T.dayTitle(dayMonth(day), WEEKDAYS[weekday(day)]!, hour()), T.messages(list.length), list, scroll);
}
const windowOf = (e: HTMLElement) => { const [day, i] = e.dataset.window!.split(":").map(Number); return shown.get(day!)?.[i!]; };
function showWindow(x: Shown): void {
  const b = x.block, title = `${ltr(dayMonth(x.day))} · ${ltr(`${wall(x.start)}–${wall(x.end)}`)} · ${b ? T.newWindow : T.sheetWindow}`;
  detail = "window";
  openDetail(title, b ? T.newHint(exact(b.elapsed), exact(b.charge), b.workCount, b.messages.length, names(b.labels)) : T.sheetHint(x.sheet!.row, exact(x.end - x.start), x.sheet!.note), b?.messages ?? null, true);
}
const unselect = () => { for (const x of document.querySelectorAll(".blk.selected")) x.classList.remove("selected"); };
const closeDetail = () => { $("detail").hidden = true; detail = null; unselect(); };

function render(): void {
  const s = settings(), changed = Object.entries(defaults()).some(([id, value]) => input(id).value !== value);
  answers = answersOf(data, decisions);
  shown = new Map();
  $("settingsModifiedDot").hidden = !changed;
  $<HTMLButtonElement>("resetSettings").disabled = !changed;
  $("gapVal").textContent = T.minutes(s.gapMinutes);
  $("padVal").textContent = T.minutes(s.padMinutes);
  $("zoomVal").textContent = `${s.zoom}px`;
  const sum = sumUp(data, answers, local, s);
  renderSum(sum, s);
  renderRows(sum);
  renderMonth(sum, s);
  renderWindows();
  renderQuestions();
}

// Answers are kept by the server, so they are the same after a reload and on every device.

let waiting = 0, queue = Promise.resolve();
function saveState(text: string, failed = false): void {
  const p = $("saveState");
  p.hidden = !text; p.textContent = text; p.classList.toggle("is-error", failed);
}
async function load<T>(name: string): Promise<T> {
  const r = await fetch(name, { cache: "no-store", credentials: "same-origin" });
  if (!r.ok) throw new Error(T.loadFailed(r.status));
  return await r.json() as T;
}
function choose(key: string, choice: Choice): void {
  const { [key]: _, ...others } = decisions;
  decisions = choice ? { ...others, [key]: { choice, at: "" } } : others;
  render();
  if (detail && typeof detail === "object") { if ("day" in detail) showDay(detail.day, false); else if (detail.key === key) showQuestion(key, false); }
  waiting++;
  saveState(T.saving);
  queue = queue.then(async () => { // One at a time, so the last click is also the last one that is saved.
    const ok = await fetch("decisions.json", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key, choice }) }).then((r) => r.ok, () => false);
    waiting--;
    if (ok) { if (!waiting) saveState(T.saved); return; }
    try { decisions = await load<Decisions>("decisions.json"); render(); saveState(T.notSavedReset, true); } catch { saveState(T.notSaved, true); }
  });
}

const isDark = () => (document.documentElement.dataset.theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
function renderTheme(): void {
  $("themeToggle").setAttribute("aria-pressed", String(isDark()));
  $("themeToggle").textContent = isDark() ? T.light : T.dark;
}

function tooltip(e: MouseEvent): void {
  const tip = $("tip"), bar = target(e, ".blk"), x = bar && windowOf(bar);
  tip.hidden = !x;
  if (!x) return;
  tip.replaceChildren();
  add(tip, "b", "", `${ltr(dayMonth(x.day))} · ${ltr(`${wall(x.start)}–${wall(x.end)}`)}`);
  tip.append(x.block ? T.tipNew(exact(x.block.elapsed), exact(x.block.charge), names(x.block.labels)) : T.tipSheet(exact(x.end - x.start)));
  const inside = (at: number, size: number, limit: number) => `${Math.max(10, Math.min(at + 14, limit - size - 10))}px`;
  tip.style.left = inside(e.clientX, tip.offsetWidth, innerWidth);
  tip.style.top = inside(e.clientY, tip.offsetHeight, innerHeight);
}

function listen(): void {
  $("themeToggle").addEventListener("click", () => { document.documentElement.dataset.theme = isDark() ? "light" : "dark"; renderTheme(); });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderTheme);
  $("settingsToggle").addEventListener("click", () => { const p = $("settingsPanel"); p.hidden = !p.hidden; $("settingsToggle").setAttribute("aria-expanded", String(!p.hidden)); });
  $("resetSettings").addEventListener("click", () => { reset(); render(); });
  $("jumpNewBtn").addEventListener("click", () => scrollTo(document.querySelector(".col.has-new") ?? $("cols").lastElementChild, true));
  $("closeDetail").addEventListener("click", closeDetail);
  $("retryLoad").addEventListener("click", start);
  for (const id of ["gap", "pad", "zoom", "from", "to", "showExisting", "showOther"]) $(id).addEventListener("input", () => { if (input("from").value && input("to").value) render(); });
  document.addEventListener("mousemove", tooltip);
  addEventListener("scroll", () => { $("tip").hidden = true; }, { passive: true });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { $("tip").hidden = true; closeDetail(); return; }
    const b = target(e, ".seg-btn");
    if (!b || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();
    const all = T.choices.map(([c]) => c), next = all[(all.indexOf(b.dataset.choice as Choice) + (e.key === "ArrowLeft" ? 1 : -1) + all.length) % all.length]!, { key } = b.dataset;
    choose(key!, next);
    [...document.querySelectorAll<HTMLElement>(".seg-btn")].find((x) => x.dataset.key === key && x.dataset.choice === next)?.focus(); // The buttons were drawn again.
  });
  document.addEventListener("click", (e) => {
    const choice = target(e, ".seg-btn"), bar = target(e, ".blk"), question = target(e, "[data-messages-of]"), day = target(e, "[data-day]");
    if (choice) return choose(choice.dataset.key!, choice.dataset.choice as Choice);
    if (bar) { unselect(); bar.classList.add("selected"); const x = windowOf(bar); if (x) showWindow(x); return; }
    if (question) return showQuestion(question.dataset.messagesOf!);
    if (day) showDay(Number(day.dataset.day));
  });
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden || !data || waiting) return;
    try { const d = await load<Decisions>("decisions.json"); if (!waiting) { decisions = d; render(); } } catch { /* The page keeps what it shows. */ }
  });
}

async function start(): Promise<void> {
  $("loadingState").hidden = false;
  $("errorState").hidden = $("appContent").hidden = true;
  try {
    [data, decisions] = await Promise.all([load<PageData>("data.json"), load<Decisions>("decisions.json")]);
    local = clock(data.timeZone, data.dayStartHour);
    const [y, m] = data.month.split("-").map(Number), month = new Date(Date.UTC(y!, m! - 1)).toLocaleDateString("he-IL", { month: "long", year: "numeric", timeZone: "UTC" });
    document.title = $("title").textContent = T.title(month);
    $("meta").textContent = T.updated(stamp(data.generated), data.messages.length.toLocaleString("he-IL"));
    $("zoomHint").textContent = T.axisHint(hour());
    for (const id of ["from", "to"]) { input(id).min = isoDay(local.day(data.from)); input(id).max = isoDay(local.day(data.to)); }
    const notes = $("notes");
    notes.replaceChildren();
    for (const text of [...(data.openRows.length ? [T.openRows(data.openRows.join(", "))] : []), ...data.notes]) add(notes, "li", "", text);
    $("notesSection").hidden = !notes.childElementCount;
    reset();
    $("loadingState").hidden = true;
    $("appContent").hidden = false;
    render();
  } catch (e) {
    $("loadingState").hidden = $("appContent").hidden = true;
    $("errorState").hidden = false;
    $("meta").textContent = T.loadError;
    $("errorMessage").textContent = (e as Error).message;
  }
}

listen();
renderTheme();
void start();
