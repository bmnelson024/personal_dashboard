import { createClient } from '/vendor/supabase-2.45.4.js'; // bundled copy of @supabase/supabase-js 2.45.4 (see README)

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DEFAULT_AREAS = [
  { id: 'wo', name: 'White Oak', color: '#2e6f8e' },
  { id: 'n6', name: 'N6 Consulting', color: '#e3120b' },
  { id: 'orion', name: 'LVC Consulting', color: '#6a4fb0' },
  { id: 'fx', name: 'FolioExcel', color: '#0f8a8a' },
  { id: 'me', name: 'Personal', color: '#5b6670' }
];
const CAL_COLORS = ['#2e6f8e', '#e3120b', '#6a4fb0', '#b4681c', '#0f8a8a', '#5b6670'];
const S = { pev: [], remote: [], tasks: [], areas: DEFAULT_AREAS, sel: new Set(), search: '', cals: [], events: [], calState: 'init', calErr: {}, calAt: null, tasksState: 'loading', session: null, lastArea: null };
let sb = null;

/* ---------- local cache, for instant paint and offline viewing ---------- */
const cache = {
  get(k) { try { return JSON.parse(localStorage.getItem('db:' + k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('db:' + k, JSON.stringify(v)); } catch {} }
};

/* ---------- dates ---------- */
const pad = n => String(n).padStart(2, '0');
const keyOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromKey = k => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const todayD = () => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()); };
const todayK = () => keyOf(todayD());
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function dueLabel(k) {
  const diff = Math.round((fromKey(k) - todayD()) / 864e5);
  if (diff === 0) return 'Today'; if (diff === 1) return 'Tomorrow'; if (diff === -1) return 'Yesterday';
  const d = fromKey(k);
  if (diff > 1 && diff < 7) return WD[d.getDay()];
  return `${MO[d.getMonth()]} ${d.getDate()}`;
}
function timeParts(ms) {
  const d = new Date(ms); let h = d.getHours(); const ap = h < 12 ? 'am' : 'pm'; h = h % 12 || 12;
  return [`${h}:${pad(d.getMinutes())}`, ap];
}
const timeStr = ms => timeParts(ms).join(' ');
// Hold blocks Brian adds so one company can't book over another's meeting. Hidden from the dashboard's upcoming list only.
const isBlocker = e => /^\s*unavailable\b/i.test(e.title || '');
// Out-of-office and whole-day holds aren't meetings: Outlook "Show as: Out of office", or a block of 10+ hours.
const isLong = e => !e.allDay && e.e - e.s >= 10 * 36e5;
const isAway = e => e.status === 'OOF' || isLong(e) || /^\s*(out of (the )?office|ooo|pto|vacation|holiday|day off)\b/i.test(e.title || '');
// A day off: one event covers the whole workday (9 am to 4 pm) and is out of office, a time-off title, or an Unavailable hold.
function isDayOff(d, events) {
  const a = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 9).getTime(), b = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 16).getTime();
  return events.some(e => !e.free && !e.personal && e.s <= a && e.e >= b && (e.allDay || e.e - e.s >= 7 * 36e5) && (e.status === 'OOF' || isBlocker(e) || /^\s*(out of (the )?office|ooo|pto|vacation|holiday|day off)\b/i.test(e.title || '')));
}
const dayLevel = e => e.allDay || isLong(e);
/* Returns Map(event -> [calendar ids missing an Unavailable]) for bookings that still need one. */
// Meetings Brian has said don't need an Unavailable. Keyed by title and start time,
// so a meeting that moves to a new time gets checked again.
const gapKey = e => `${(e.title || '').trim().toLowerCase()}|${e.s}`;
let dismissed = new Set(JSON.parse(localStorage.getItem('db:dismissedGaps') || '[]'));
async function saveDismissed() {
  const keep = [...dismissed].filter(k => +k.split('|').pop() > Date.now() - 864e5); // forget ones in the past
  dismissed = new Set(keep);
  try { localStorage.setItem('db:dismissedGaps', JSON.stringify(keep)); } catch {}
  if (S.dismissCol === false || !S.session) return;
  const { error } = await sb.from('settings').upsert({ user_id: S.session.user.id, dismissed_gaps: keep, updated_at: new Date().toISOString() });
  if (error && /dismissed_gaps/i.test(error.message)) { S.dismissCol = false; banner('Dismissed warnings are saved on this device only until the one-time Supabase update is run.'); }
}
function setDismissed(e, on) {
  on ? dismissed.add(gapKey(e)) : dismissed.delete(gapKey(e));
  saveDismissed(); renderHeader(); renderAgenda(); renderCal();
}
function dismissGap(e) {
  setDismissed(e, true);
  toast(`Won't ask about an Unavailable for "${e.title}".`, () => setDismissed(e, false));
}
function findGaps(events) {
  // A calendar "covers" a booking when it shows Brian busy for the whole booking, by any mix of
  // events: Unavailable holds, other meetings, out of office, all-day busy blocks. Only Free items don't count.
  const cover = {};
  for (const e of events) if (!e.free && !e.personal) for (const c of e.cals) (cover[c] = cover[c] || []).push([e.s, e.e]);
  for (const c in cover) { // merge overlapping and back-to-back busy time, e.g. two half-hour holds cover an hour meeting
    const l = cover[c].sort((x, y) => x[0] - y[0]), m = [];
    for (const r of l) { const t = m[m.length - 1]; if (t && r[0] <= t[1] + 60000) t[1] = Math.max(t[1], r[1]); else m.push([...r]); }
    cover[c] = m;
  }
  const covered = (c, s, e) => (cover[c] || []).some(([a, b]) => a <= s + 60000 && b >= e - 60000);
  const gaps = new Map(), now = Date.now();
  for (const e of events) {
    if (e.personal || isBlocker(e) || isAway(e) || e.allDay || e.free || e.e <= now || dismissed.has(gapKey(e))) continue;
    // every shown calendar with 'Check for Unavailable' on must show Brian busy for this booking
    const miss = S.cals.filter(x => x.on !== false && x.needs !== false && !e.cals.includes(x.id) && !covered(x.id, e.s, e.e)).map(x => x.id);
    if (miss.length) gaps.set(e, miss);
  }
  return gaps;
}

/* ---------- calendars ---------- */
function dedupe(list) {
  const seen = new Map();
  for (const ev of list) {
    const k = ev.title.toLowerCase() + '|' + ev.s + '|' + ev.e;
    if (seen.has(k)) { const m = seen.get(k); if (!m.cals.includes(ev.cal)) m.cals.push(ev.cal); }
    else seen.set(k, { ...ev, cals: [ev.cal] });
  }
  return [...seen.values()].sort((a, b) => a.s - b.s);
}
/* ---------- built-in Personal calendar (stored in Supabase) ---------- */
const PERSONAL = { id: 'personal', name: 'Personal', color: '#e8590c', builtin: true }; // color can be changed in Settings > Calendars
const allCals = () => [PERSONAL, ...S.cals];
const hasCals = () => S.cals.length > 0 || S.pev.length > 0;
const pevFromRow = r => ({ id: r.id, title: r.title, loc: r.location || '', notes: r.notes || '', allDay: !!r.all_day, date: r.start_date, start: r.start_time || '09:00', end: r.end_time || '10:00', days: r.repeat_days || null, until: r.repeat_until || null, skip: r.skip_dates || [] });
const pevToRow = v => ({ id: v.id, title: v.title, location: v.loc, notes: v.notes, all_day: v.allDay, start_date: v.date, start_time: v.allDay ? null : v.start, end_time: v.allDay ? null : v.end, repeat_days: v.days && v.days.length ? v.days : null, repeat_until: v.until || null, skip_dates: v.skip || [] });
/* Occurrences of personal events overlapping [from, to), shaped like calendar events. */
function expandPersonal(from, to) {
  const out = [];
  for (const v of S.pev) {
    const first = fromKey(v.date), last = v.days ? (v.until ? fromKey(v.until) : new Date(to)) : first;
    for (let d = new Date(Math.max(first, addDays(new Date(from), -1))); d <= last && d < new Date(to); d = addDays(d, 1)) {
      const k = keyOf(d);
      if (v.days ? !v.days.includes(d.getDay()) : k !== v.date) continue;
      if (v.skip.includes(k)) continue;
      let s, e;
      if (v.allDay) { s = d.getTime(); e = addDays(d, 1).getTime(); }
      else {
        const [sh, sm] = v.start.split(':').map(Number), [eh, em] = v.end.split(':').map(Number);
        s = new Date(d.getFullYear(), d.getMonth(), d.getDate(), sh, sm).getTime();
        e = new Date(d.getFullYear(), d.getMonth(), d.getDate(), eh, em).getTime(); if (e <= s) e += 864e5;
      }
      if (e <= +from || s >= +to) continue;
      out.push({ cal: 'personal', cals: ['personal'], title: v.title, loc: v.loc, allDay: v.allDay, s, e, free: false, status: '', personal: true, pid: v.id, occ: k });
    }
  }
  return out;
}
function rebuildEvents() {
  const a = todayD(), b = addDays(a, 8);
  S.events = [...S.remote, ...expandPersonal(a, b)].sort((x, y) => x.s - y.s);
}
async function loadPersonal() {
  const { data, error } = await sb.from('personal_events').select('*').order('start_date');
  if (error) { S.pevMissing = /personal_events|PGRST205|42P01|does not exist|schema cache/i.test(error.message + ' ' + error.code); return; }
  S.pevMissing = false; S.pev = data.map(pevFromRow); cache.set('pev', S.pev);
}
function personalChanged() { cache.set('pev', S.pev); rebuildEvents(); renderAll(); renderCal(); }
async function savePersonal(v) {
  const i = S.pev.findIndex(x => x.id === v.id); const before = i >= 0 ? S.pev[i] : null;
  if (i >= 0) S.pev[i] = v; else S.pev.push(v);
  personalChanged();
  const { error } = await sb.from('personal_events').upsert(pevToRow(v));
  if (error) { if (before) S.pev[i] = before; else S.pev = S.pev.filter(x => x.id !== v.id); personalChanged(); banner(/personal_events|schema cache/i.test(error.message) ? 'The Personal calendar table is not set up yet. Run the SQL from the setup notes in Supabase.' : 'Could not save: ' + error.message); return false; }
  return true;
}
async function deletePersonal(id) {
  const v = S.pev.find(x => x.id === id); if (!v) return;
  S.pev = S.pev.filter(x => x.id !== id); personalChanged();
  const { error } = await sb.from('personal_events').delete().eq('id', id);
  if (error) { S.pev.push(v); personalChanged(); banner('Could not delete: ' + error.message); return; }
  toast('Event deleted.', () => savePersonal(v));
}

async function fetchEvents(from, to) {
  if (!S.cals.length) return { events: [], errors: {}, at: Date.now() };
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Chicago';
  const { data } = await sb.auth.getSession();
  const r = await fetch(`/api/calendars?from=${from}&to=${to}&tz=${encodeURIComponent(tz)}`, { headers: { Authorization: 'Bearer ' + data.session.access_token } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || 'Calendar service error ' + r.status);
  return { events: dedupe(body.events || []), errors: body.errors || {}, at: body.fetchedAt || Date.now() };
}
async function refreshCalendars() {
  if (!S.session) return;
  if (!S.cals.length) { S.remote = []; rebuildEvents(); S.calState = 'ready'; renderAll(); return; }
  S.calState = 'loading'; renderAgenda();
  const from = todayD().getTime(), to = addDays(todayD(), 8).getTime();
  try {
    const res = await fetchEvents(from, to);
    S.calErr = res.errors;
    S.remote = res.events; rebuildEvents();
    S.calAt = res.at;
    cache.set('events', { events: S.remote, at: S.calAt, day: todayK() });
    S.calState = 'ready';
  } catch (e) {
    S.calState = S.events.length ? 'ready' : 'error';
    S.calFail = String(e.message || e);
    banner('Calendars could not refresh: ' + S.calFail);
  }
  renderAll();
}

/* ---------- rendering ---------- */
const areaById = id => S.areas.find(a => a.id === id) || { id: '', name: 'Unfiled', color: '#8a949c' };
const calById = id => allCals().find(c => c.id === id) || { name: 'Calendar', color: '#8a949c' };
const openTasks = () => S.tasks.filter(t => !t.done);
function renderHeader() {
  $('today').textContent = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const tk = todayK(), t1 = addDays(todayD(), 1).getTime();
  const left = S.events.filter(e => !e.allDay && !isBlocker(e) && !isAway(e) && e.e > Date.now() && e.s < t1).length;
  const gapN = S.cals.length ? findGaps(S.events).size : 0;
  const ot = openTasks(), due = ot.filter(t => t.due === tk).length, late = ot.filter(t => t.due && t.due < tk).length;
  const bits = [];
  if (hasCals()) bits.push(`<b>${left}</b> ${left === 1 ? 'meeting' : 'meetings'} left today`);
  bits.push(`<b>${due}</b> ${due === 1 ? 'to-do' : 'to-dos'} due today`);
  if (late) bits.push(`<b class="late">${late} overdue</b>`);
  if (gapN) bits.push(`<button type="button" class="lnk late" id="gapLink">${gapN} ${gapN === 1 ? 'booking needs' : 'bookings need'} an Unavailable</button>`);
  bits.push(`${ot.length} open in all`);
  if (S.rf && S.rf.length) { const ro = S.rf.filter(v => v.status !== 'done'), rl = ro.filter(v => v.due && v.due <= tk).length; if (rl) bits.push(`<button type="button" class="lnk late" id="rfLink">${rl} Rosamond ${rl === 1 ? 'task' : 'tasks'} due</button>`); }
  $('sum').innerHTML = bits.join(', ');
  document.title = due + late ? `(${due + late}) Day Book` : 'Day Book';
  if ('setAppBadge' in navigator) { (due + late ? navigator.setAppBadge(due + late) : navigator.clearAppBadge()).catch(() => {}); }
}
const calNames = ids => ids.map(c => calById(c).name).join(', ');
const joinUrl = e => (e && /^https:\/\//i.test(e.join || '')) ? e.join : '';
function evRow(ev, now, miss) {
  const [t, ap] = ev.allDay ? ['All', 'day'] : timeParts(ev.s);
  const cls = ev.e <= now ? 'past' : (ev.s <= now ? 'live' : '');
  const dots = ev.cals.map(id => `<span class="dot" style="--c:${esc(calById(id).color)}"></span>`).join('');
  const names = ev.cals.map(id => esc(calById(id).name)).join(' + ');
  const sub = [ev.allDay ? '' : `until ${esc(timeStr(ev.e))}`, ev.loc ? esc(ev.loc) : '', ev.free ? 'free' : ''].filter(Boolean).join(' · ');
  return `<div class="ev ${cls}"><div class="t">${esc(t)}<small>${esc(ap)}</small></div><div><div class="ttl">${esc(ev.title)}</div><div class="sub"><span class="cals">${dots}</span>${names}${sub ? ' · ' + sub : ''}</div>${miss ? `<div class="gapw">No Unavailable on ${esc(calNames(miss))} <button type="button" class="lnk dis" data-dismiss="${esc(gapKey(ev))}">Dismiss</button></div>` : ''}</div>${joinUrl(ev) && ev.e > now ? `<a class="join${ev.s - now < 10 * 60000 ? ' soon' : ''}" href="${esc(joinUrl(ev))}" target="_blank" rel="noopener">Join</a>` : ''}</div>`;
}
function renderAgenda() {
  const el = $('agenda');
  $('calNote').textContent = S.calAt ? `Updated ${timeStr(S.calAt)}` : '';
  if (!hasCals()) {
    el.innerHTML = `<div class="empty"><p>No calendars yet. Add the ICS link from each of your Outlook calendars and they'll show here together, color-coded.</p><p><button class="btn pri" id="addCals" type="button">Add calendars</button></p></div>`;
    $('addCals').addEventListener('click', () => openSettings('cal'));
    return;
  }
  if (S.calState === 'loading' && !S.events.length) { el.innerHTML = '<p class="note">Loading calendars…</p>'; return; }
  if (S.calState === 'error') { el.innerHTML = `<div class="empty"><p>Calendars couldn't load: ${esc(S.calFail)}</p></div>`; return; }
  const errs = Object.keys(S.calErr).length;
  const t0 = todayD().getTime(), t1 = addDays(todayD(), 1).getTime(), now = Date.now();
  const day = S.events.filter(e => e.s < t1 && e.e > t0 && !isBlocker(e));
  const gaps = findGaps(S.events);
  const ad = day.filter(dayLevel), tm = day.filter(e => !dayLevel(e));
  let html = errs ? `<p class="banner">${errs} ${errs === 1 ? 'calendar' : 'calendars'} couldn't refresh. Check Settings.</p>` : '';
  if (ad.length) html += `<div class="allday">${ad.map(e => `<span class="ad${isAway(e) ? ' away' : ''}"><span class="dot" style="--c:${esc(calById(e.cal).color)}"></span>${esc(e.title)}${e.status === 'OOF' && !/out of|ooo/i.test(e.title) ? ' · Out of office' : ''}</span>`).join('')}</div>`;
  if (!tm.length) html += `<div class="empty"><p>${ad.some(isAway) ? 'No meetings today. You\'re marked out of office.' : 'Nothing on the calendar today.'}</p></div>`;
  let placed = false;
  for (const ev of tm) {
    if (!placed && ev.s > now) { html += `<div class="now">Now ${esc(timeStr(now))}</div>`; placed = true; }
    html += evRow(ev, now, gaps.get(ev));
  }
  if (!placed && tm.length) html += `<div class="now">Now ${esc(timeStr(now))}</div>`;
  el.innerHTML = html;
}
function renderWeek() {
  const rows = [], wk = CV.weekends;
  $('wkH').textContent = wk ? 'Next 7 days' : 'Next 5 workdays';
  let sumMeet = 0, sumDue = 0, sumOff = 0;
  for (let i = 1, n = 0; n < (wk ? 7 : 5) && i < 14; i++) {
    const d = addDays(todayD(), i), k = keyOf(d), a = d.getTime(), b = addDays(d, 1).getTime();
    if (!wk && (d.getDay() === 0 || d.getDay() === 6)) continue;
    n++;
    const evs = S.events.filter(e => e.s < b && e.e > a && !isBlocker(e));
    const due = openTasks().filter(t => t.due === k).length;
    const items = evs.slice(0, 6).map(e => `<li><span class="tm">${dayLevel(e) ? 'All day' : esc(timeStr(e.s))}</span><span class="dot" style="--c:${esc(calById(e.cal).color)}"></span><span class="nm">${esc(e.title)}</span></li>`);
    if (evs.length > 6) items.push(`<li class="note">${evs.length - 6} more</li>`);
    if (due) items.push(`<li class="due">${due} ${due === 1 ? 'to-do' : 'to-dos'} due</li>`);
    if (!items.length) items.push(`<li class="note">${hasCals() ? 'Open' : 'No to-dos due'}</li>`);
    const off = isDayOff(d, S.events);
    sumMeet += evs.filter(e => !dayLevel(e) && !isAway(e)).length; sumDue += due; if (off) sumOff++;
    rows.push(`<div class="day${off ? ' off' : ''}"><div class="dl">${WD[d.getDay()]}<span>${d.getDate()}</span>${off ? '<em class="offtag">Off</em>' : ''}</div><ul>${items.join('')}</ul></div>`);
  }
  $('week').innerHTML = rows.join('');
  $('wkSum').textContent = [`${sumMeet} ${sumMeet === 1 ? 'meeting' : 'meetings'}`, sumDue ? `${sumDue} ${sumDue === 1 ? 'to-do' : 'to-dos'} due` : '', sumOff ? `${sumOff} ${sumOff === 1 ? 'day' : 'days'} off` : ''].filter(Boolean).join(', ');
}
function areaOptions(sel) {
  return S.areas.map(a => `<option value="${esc(a.id)}"${a.id === sel ? ' selected' : ''}>${esc(a.name)}</option>`).join('') + `<option value=""${sel === '' ? ' selected' : ''}>Unfiled</option>`;
}
function renderChips() {
  const ot = openTasks();
  // S.sel holds the chosen businesses ('' = Unfiled); empty means All
  for (const id of [...S.sel]) if (id !== '' && !S.areas.some(a => a.id === id)) S.sel.delete(id); // drop removed businesses
  const chip = (id, name, n, color) => `<button class="chip" type="button" data-f="${esc(id)}" aria-pressed="${id === 'all' ? S.sel.size === 0 : S.sel.has(id)}">${color ? `<span class="dot" style="--c:${esc(color)}"></span>` : ''}${esc(name)} <span class="n">${n}</span></button>`;
  const list = [chip('all', 'All', ot.length)].concat(S.areas.map(a => chip(a.id, a.name, ot.filter(t => t.area === a.id).length, a.color)));
  const unf = ot.filter(t => !S.areas.some(a => a.id === t.area)).length;
  if (unf) list.push(chip('', 'Unfiled', unf, '#8a949c'));
  $('chips').innerHTML = list.join('');
  const cur = $('qArea').value;
  $('qArea').innerHTML = areaOptions(S.sel.size === 1 ? [...S.sel][0] : (cur || S.lastArea || 'me'));
}
function taskRow(t) {
  const a = areaById(t.area), late = !t.done && t.due && t.due < todayK();
  return `<li class="task${t.pri ? ' hi' : ''}${t.done ? ' done' : ''}" data-id="${esc(t.id)}"><button class="chk" type="button" data-act="toggle" aria-label="${t.done ? 'Mark not done' : 'Mark done'}: ${esc(t.title)}"></button><div class="tb"><div class="tt">${esc(t.title)}</div><div class="meta"><span class="tag"><span class="dot" style="--c:${esc(a.color)}"></span>${esc(a.name)}</span>${t.due ? `<span class="dd${late ? ' late' : ''}">${esc(dueLabel(t.due))}</span>` : ''}${t.pri && !t.done ? '<span class="flag">High</span>' : ''}${t.repeat && REPEATS[t.repeat] && !t.done ? `<span class="rep">&#8635; ${REPEATS[t.repeat]}</span>` : ''}${t.notes ? `<span>${esc(t.notes.split('\n')[0].slice(0, 60))}</span>` : ''}</div></div></li>`;
}
function renderTodos() {
  const el = $('todos');
  if (S.tasksState === 'loading' && !S.tasks.length) { el.innerHTML = '<p class="note">Loading to-dos…</p>'; return; }
  const q = S.search.toLowerCase();
  const areaKey = t => S.areas.some(a => a.id === t.area) ? t.area : '';
  const inF = t => (S.sel.size === 0 || S.sel.has(areaKey(t))) && (!q || (t.title + ' ' + (t.notes || '')).toLowerCase().includes(q));
  const tk = todayK(), wk = keyOf(addDays(todayD(), 7));
  const sort = (a, b) => (b.pri | 0) - (a.pri | 0) || (a.due || '9999').localeCompare(b.due || '9999') || (a.created || 0) - (b.created || 0);
  const open = openTasks().filter(inF).sort(sort);
  const groups = [
    ['over', 'Overdue', open.filter(t => t.due && t.due < tk)],
    ['', 'Today', open.filter(t => t.due === tk)],
    ['', 'Next 7 days', open.filter(t => t.due && t.due > tk && t.due <= wk)],
    ['', 'Later', open.filter(t => t.due && t.due > wk)],
    ['', 'No date', open.filter(t => !t.due)]
  ].filter(g => g[2].length);
  let html = groups.map(([c, n, l]) => `<div class="grp ${c}"><h3>${n} <span class="n">${l.length}</span></h3><ul class="tasks">${l.map(taskRow).join('')}</ul></div>`).join('');
  if (!open.length) html = `<div class="empty grp"><p>${q ? 'No to-dos match that search.' : S.tasks.length ? 'Nothing open here. Nice work.' : 'Your to-do list is empty. Type one above and press Enter; tag it with a business so it shows up under the right filter.'}</p></div>`;
  const done = S.tasks.filter(t => t.done && inF(t)).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  if (done.length) html += `<details class="done"><summary>Completed (${done.length}) <button class="btn" type="button" id="clearDone">Clear completed</button></summary><ul class="tasks">${done.slice(0, 50).map(taskRow).join('')}</ul></details>`;
  const wasOpen = el.querySelector('details.done')?.open;
  el.innerHTML = html;
  if (wasOpen) el.querySelector('details.done').open = true;
  $('clearDone')?.addEventListener('click', ev => { ev.preventDefault(); clearDone(done); });
}
function renderAll() { renderInboxes(); renderHeader(); renderAgenda(); renderWeek(); renderChips(); renderTodos(); renderPrayers(); }

/* ---------- data: tasks ---------- */
const fromRow = r => ({ id: r.id, title: r.title, area: r.area ?? '', due: r.due, pri: !!r.pri, notes: r.notes || '', repeat: r.repeat || '', done: !!r.done, doneAt: r.done_at ? Date.parse(r.done_at) : null, created: r.created_at ? Date.parse(r.created_at) : Date.now() });
const toRow = t => ({ id: t.id, title: t.title, area: t.area || null, due: t.due || null, pri: !!t.pri, notes: t.notes || '', done: !!t.done, done_at: t.doneAt ? new Date(t.doneAt).toISOString() : null, ...(S.repeatCol === false ? {} : { repeat: t.repeat || null }) });
// Until the 'repeat' column exists in Supabase, retry once without it.
const missingRepeat = err => err && /repeat/i.test(err.message || '') && /column|schema/i.test(err.message || '');
function save(q, retry) { q().then(({ error }) => { if (missingRepeat(error) && S.repeatCol !== false) { S.repeatCol = false; banner('Repeating to-dos need a one-time Supabase update (see setup notes). Saved without repeating.'); retry(); } else if (error) fail(error); }); }
function upsertLocal(t) { const i = S.tasks.findIndex(x => x.id === t.id); if (i >= 0) S.tasks[i] = t; else S.tasks.push(t); }
function changed() { cache.set('tasks', S.tasks); renderHeader(); renderWeek(); renderChips(); renderTodos(); if (CV.view === 'month') renderCal(); }
function fail(e) { console.error(e); banner('A change could not be saved. Check your connection and try again.'); loadTasks(); }
async function loadTasks() {
  const { data, error } = await sb.from('tasks').select('*').order('created_at');
  if (error) { banner('To-dos could not load: ' + error.message); return; }
  S.tasks = data.map(fromRow); S.tasksState = 'ready'; changed();
}
function addTask(t) {
  const task = { ...t, id: crypto.randomUUID(), done: false, doneAt: null, created: Date.now() };
  upsertLocal(task); changed();
  const go = () => save(() => sb.from('tasks').insert(toRow(task)), go); go();
  return task;
}
function patchTask(id, patch) {
  const t = S.tasks.find(x => x.id === id); if (!t) return;
  const next = { ...t, ...patch }; upsertLocal(next); changed();
  const go = () => save(() => sb.from('tasks').update(toRow(next)).eq('id', id), go); go();
}
function restoreTask(t) { upsertLocal(t); changed(); const go = () => save(() => sb.from('tasks').upsert(toRow(t)), go); go(); }
function delTasks(ids) {
  S.tasks = S.tasks.filter(t => !ids.includes(t.id)); changed();
  sb.from('tasks').delete().in('id', ids).then(({ error }) => error && fail(error));
}
let toastT = null, undoFn = null;
function toast(msg, undo) { $('toastMsg').textContent = msg; undoFn = undo; $('toastUndo').hidden = !undo; $('toast').classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => $('toast').classList.remove('on'), 6000); }
function banner(msg) { const b = $('banner'); b.textContent = msg; b.hidden = !msg; clearTimeout(banner.t); if (msg) banner.t = setTimeout(() => { b.hidden = true; }, 8000); }
const REPEATS = { daily: 'Daily', weekly: 'Weekly', biweekly: 'Every 2 weeks', monthly: 'Monthly', quarterly: 'Quarterly', yearly: 'Yearly' };
// Next due date for a repeating to-do, counted from its due date (or today if it had none).
function nextDue(t) {
  const base = t.due ? fromKey(t.due) : todayD();
  const addMonths = n => { const d = new Date(base.getFullYear(), base.getMonth() + n, 1), last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(); d.setDate(Math.min(base.getDate(), last)); return d; };
  const step = n => ({ daily: addDays(base, n), weekly: addDays(base, 7 * n), biweekly: addDays(base, 14 * n), monthly: addMonths(n), quarterly: addMonths(3 * n), yearly: addMonths(12 * n) }[t.repeat]);
  if (!step(1)) return null;
  // finished late? skip ahead to the first date that isn't already past
  let n = 1; while (keyOf(step(n)) < todayK() && n < 1000) n++;
  return keyOf(step(n));
}
function toggle(id) {
  const t = S.tasks.find(x => x.id === id); if (!t) return;
  const was = t.done;
  if (was) { patchTask(id, { done: false, doneAt: null }); return; }
  if (t.repeat && REPEATS[t.repeat]) {
    // the finished one stays in Completed and loses its repeat; the next one carries it forward
    patchTask(id, { done: true, doneAt: Date.now(), repeat: '' });
    const nx = addTask({ title: t.title, area: t.area, pri: t.pri, notes: t.notes, due: nextDue(t), repeat: t.repeat });
    toast(`Done. Next one is due ${fromKey(nx.due).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}.`, () => { delTasks([nx.id]); patchTask(id, { done: false, doneAt: null, repeat: t.repeat }); });
  } else { patchTask(id, { done: true, doneAt: Date.now() }); toast('Marked done.', () => patchTask(id, { done: false, doneAt: null })); }
}
function clearDone(list) {
  const copies = list.map(t => ({ ...t }));
  delTasks(list.map(t => t.id));
  toast(`Cleared ${list.length} completed.`, () => copies.forEach(restoreTask));
}

/* ---------- data: settings and calendars ---------- */
async function loadSettings() {
  const [{ data: st }, { data: cals, error }] = await Promise.all([
    sb.from('settings').select('*').maybeSingle(),
    sb.from('calendars').select('*').order('sort')
  ]);
  S.areas = st && Array.isArray(st.areas) && st.areas.length ? st.areas : DEFAULT_AREAS;
  S.feedToken = st ? st.feed_token || '' : ''; S.feedCol = !st || 'feed_token' in st;
  S.dismissCol = !st || 'dismissed_gaps' in st;
  S.inboxCol = !st || 'inboxes' in st;
  S.prefsCol = !st || 'prefs' in st;
  S.prefs = st && st.prefs && typeof st.prefs === 'object' ? st.prefs : (cache.get('prefs') || {});
  if (/^#[0-9a-f]{6}$/i.test(S.prefs.personalColor || '')) PERSONAL.color = S.prefs.personalColor;
  cache.set('prefs', S.prefs);
  if (typeof renderHealth === 'function') try { renderHealth(); } catch {}
  if (st && Array.isArray(st.inboxes) && st.inboxes.length) { S.inboxes = st.inboxes; cache.set('inboxes', S.inboxes); }
  if (st && Array.isArray(st.dismissed_gaps)) { for (const k of st.dismissed_gaps) dismissed.add(k); try { localStorage.setItem('db:dismissedGaps', JSON.stringify([...dismissed])); } catch {} }
  if (!error) { S.cals = cals.map(c => ({ id: c.id, name: c.name, url: c.url, color: c.color, on: c.enabled, needs: c.needs_blocks !== false })); S.needsCol = cals.length === 0 || 'needs_blocks' in cals[0]; }
  cache.set('areas', S.areas); cache.set('cals', S.cals.map(({ url, ...rest }) => rest));
}

/* ---------- quick add ---------- */
function parseQuick(raw) {
  let words = raw.trim().split(/\s+/); let area = null, pri = false, due = null;
  words = words.filter(w => {
    if (/^#\S+/.test(w)) { const k = w.slice(1).toLowerCase(); const a = S.areas.find(a => a.name.toLowerCase().replace(/\s+/g, '').startsWith(k) || a.id === k); if (a) { area = a.id; return false; } }
    if (w === '!' || w === '!!') { pri = true; return false; }
    return true;
  });
  const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const dateWord = w => {
    const l = w.toLowerCase().replace(/[.,]$/, ''), t = todayD();
    if (l === 'today' || l === 'tod') return keyOf(t);
    if (l === 'tomorrow' || l === 'tmr' || l === 'tom') return keyOf(addDays(t, 1));
    const i = dayNames.indexOf(l.slice(0, 3));
    if (i >= 0 && /^(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/.test(l)) return keyOf(addDays(t, (i - t.getDay() + 7) % 7));
    const m = l.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
    if (m) { const y = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : t.getFullYear(); let d = new Date(y, +m[1] - 1, +m[2]); if (!m[3] && d < addDays(t, -60)) d = new Date(y + 1, +m[1] - 1, +m[2]); return keyOf(d); }
    return null;
  };
  while (words.length > 1) { const k = dateWord(words[words.length - 1]); if (!k) break; due = due || k; words.pop(); if (words.length > 1 && /^(on|by|due)$/i.test(words[words.length - 1])) words.pop(); }
  return { title: words.join(' '), area, pri, due };
}

/* ---------- dialogs ---------- */
let editing = null;
function openEditor(id) {
  const t = S.tasks.find(x => x.id === id); if (!t) return; editing = id;
  $('edTitle').value = t.title; $('edArea').innerHTML = areaOptions(t.area || ''); $('edDue').value = t.due || ''; $('edPri').checked = !!t.pri; $('edNotes').value = t.notes || ''; $('edRepeat').value = t.repeat || '';
  $('edOv').classList.add('open'); setTimeout(() => $('edTitle').focus(), 0);
}
const closeEditor = () => { $('edOv').classList.remove('open'); editing = null; };
let draftCals = [], draftAreas = [];
async function openSettings(tab) {
  draftInboxes = [];
  renderFeed();
  draftCals = S.cals.map(c => ({ ...c })); draftAreas = S.areas.map(a => ({ ...a }));
  showTab(tab || 'cal'); renderCalRows(); renderAreaRows(); $('setOv').classList.add('open');
}
function showTab(t) { $('tabCal').setAttribute('aria-pressed', t === 'cal'); $('tabArea').setAttribute('aria-pressed', t === 'area'); $('tabInbox').setAttribute('aria-pressed', t === 'inbox'); $('paneCal').hidden = t !== 'cal'; $('paneArea').hidden = t !== 'area'; $('paneInbox').hidden = t !== 'inbox'; if (t === 'inbox') renderInboxRows(); }
function renderCalRows() {
  $('pColor').value = PERSONAL.color;
  $('needsNote').hidden = S.needsCol !== false;
  $('calRows').innerHTML = draftCals.map((c, i) => `<div class="crow" data-i="${i}"><input type="color" value="${esc(c.color)}" data-k="color" aria-label="Color"><div class="urls"><input type="text" value="${esc(c.name)}" data-k="name" placeholder="Name, e.g. White Oak" aria-label="Calendar name"><input type="url" value="${esc(c.url)}" data-k="url" placeholder="https://outlook.office365.com/owa/calendar/…/calendar.ics" aria-label="ICS link"><div class="st${S.calErr[c.id] ? ' err' : ''}">${S.calErr[c.id] ? esc(S.calErr[c.id]) : (c.url && S.cals.some(x => x.id === c.id) ? 'Saved' : '')}</div></div><div><label class="chkl"><input type="checkbox" data-k="on"${c.on !== false ? ' checked' : ''}> Show</label><label class="chkl" title="Turn off for calendars people can't book you on directly. Meetings on this calendar still need Unavailable blocks on the others."><input type="checkbox" data-k="needs"${c.needs !== false ? ' checked' : ''}${S.needsCol === false ? ' disabled' : ''}> Check for Unavailable</label><button class="btn warn" type="button" data-rm="${i}">Remove</button></div></div>`).join('') || '<p class="note">No calendars yet.</p>';
}
function renderAreaRows() {
  $('areaRows').innerHTML = draftAreas.map((a, i) => `<div class="crow" data-i="${i}"><input type="color" value="${esc(a.color)}" data-k="color" aria-label="Color"><input type="text" value="${esc(a.name)}" data-k="name" aria-label="Business name"><button class="btn warn" type="button" data-rm="${i}">Remove</button></div>`).join('');
}
function bindRows(container, arr, rerender) {
  container.addEventListener('input', e => { const row = e.target.closest('.crow'); const k = e.target.dataset.k; if (!row || !k) return; arr()[+row.dataset.i][k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value; });
  container.addEventListener('click', e => { const i = e.target.dataset.rm; if (i === undefined) return; arr().splice(+i, 1); rerender(); });
}

/* ---------- calendar view ---------- */
// Day and week grids show 8 am to 8 pm. Rows are at least 64px an hour (56 on phones) so lengths are easy to compare;
// on a tall window they stretch to fill it, otherwise the grid scrolls.
const GRID_START = 8, GRID_END = 20, GRID_HOURS = GRID_END - GRID_START;
// Workday shown with a shaded background: 8 am to 5 pm.
const WORK_START = 8, WORK_END = 17;
const inWorkday = e => { if (dayLevel(e)) return false; const d = new Date(e.s), m = d.getHours() * 60 + d.getMinutes(); return m >= WORK_START * 60 && m < WORK_END * 60; };
let HH = 48;
let gridTop = 330; // measured distance from the top of the page to the grid, updated after each render
const fitHourHeight = () => { HH = Math.floor(Math.min(96, Math.max(innerWidth < 700 ? 56 : 64, (innerHeight - gridTop - 32) / GRID_HOURS))); };
const CV = { view: innerWidth < 700 ? 'day' : 'week', date: todayD(), weekends: cache.get('weekends') === true, showBlocks: cache.get('showBlocks') !== false, hidden: new Set(cache.get('hiddenCals') || []), store: {}, list: [], loading: false };
function cvRange() {
  const d = CV.date;
  if (CV.view === 'day') return [d, addDays(d, 1)];
  if (CV.view === 'week') { if (CV.weekends) { const a = addDays(d, -d.getDay()); return [a, addDays(a, 7)]; } const a = addDays(d, -((d.getDay() + 6) % 7)); return [a, addDays(a, 5)]; }
  const first = new Date(d.getFullYear(), d.getMonth(), 1), a = addDays(first, -first.getDay());
  return [a, addDays(a, 42)];
}
function cvTitle() {
  const d = CV.date;
  if (CV.view === 'day') return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  if (CV.view === 'month') return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const [a, b] = cvRange(), e = addDays(b, -1);
  return a.getMonth() === e.getMonth() ? `${MO[a.getMonth()]} ${a.getDate()} to ${e.getDate()}, ${e.getFullYear()}` : `${MO[a.getMonth()]} ${a.getDate()} to ${MO[e.getMonth()]} ${e.getDate()}, ${e.getFullYear()}`;
}
// Feeds are downloaded once per six-week month window; day and week views reuse it.
function cvWindow() { const first = new Date(CV.date.getFullYear(), CV.date.getMonth(), 1), a = addDays(first, -first.getDay()); return [a, addDays(a, 42)]; }
function cvHit() { const [a, b] = cvWindow(); return CV.store[a.getTime() + '-' + b.getTime()]; }
const inView = list => { const [a, b] = cvRange(); return list.filter(e => e.s < b.getTime() && e.e > a.getTime()); };
async function cvLoad(force) {
  const [a, b] = cvWindow(), key = a.getTime() + '-' + b.getTime(), hit = CV.store[key];
  if (!S.cals.length) { CV.store[key] = { events: [], at: 0, errors: {} }; renderCal(); return; } // at: 0 so it refetches once calendars load
  if (hit && !force && Date.now() - hit.at < 10 * 60000) { renderCal(); return; }
  CV.loading = true; renderCal();
  try { const res = await fetchEvents(a.getTime(), b.getTime()); CV.store[key] = { events: res.events, at: Date.now(), errors: res.errors }; CV.err = ''; }
  catch (e) { CV.err = String(e.message || e); }
  CV.loading = false; renderCal();
}
function cvEvents() {
  const [a, b] = cvRange(), hit = cvHit();
  return [...(hit ? inView(hit.events) : []), ...expandPersonal(a, b)].sort((x, y) => x.s - y.s).filter(e => e.cals.some(c => !CV.hidden.has(c)) && (CV.showBlocks || !isBlocker(e)));
}
function cvOffEvents() { const hit = cvHit(); return (hit ? hit.events : []).filter(e => e.cals.some(c => !CV.hidden.has(c))); }
const evColor = e => calById(e.cals.find(c => !CV.hidden.has(c)) || e.cal).color;
function evBtn(cls, e, inner, style) {
  CV.list.push(e);
  if (joinUrl(e)) cls += ' hasjoin';
  if (CV.gaps && CV.gaps.has(e)) { cls += ' gap'; inner = '<i class="gi" aria-label="Needs an Unavailable">!</i>' + inner; }
  return `<button type="button" class="${cls}" data-k="${CV.list.length - 1}" style="--c:${esc(evColor(e))};${style || ''}">${inner}</button>`;
}
function layoutDay(evs) {
  // assign overlapping events to side-by-side columns
  const out = []; let group = [], end = -1;
  const flush = () => {
    const cols = [];
    for (const e of group) { let i = cols.findIndex(t => t <= e.s); if (i < 0) { i = cols.length; cols.push(0); } cols[i] = e.e; e._col = i; }
    for (const e of group) { e._n = cols.length; out.push(e); }
    group = []; end = -1;
  };
  for (const e of evs) { if (group.length && e.s >= end) flush(); group.push(e); end = Math.max(end, e.e); }
  if (group.length) flush();
  return out;
}
function renderTimeGrid(days) {
  const evs = cvEvents(), now = Date.now(), tk = todayK();
  const offEvs = cvOffEvents(), offDay = d => isDayOff(d, offEvs);
  const head = days.map(d => `<div class="${keyOf(d) === tk ? 'td' : ''}${offDay(d) ? ' off' : ''}"><button type="button" data-day="${keyOf(d)}">${WD[d.getDay()]}<b>${d.getDate()}</b>${offDay(d) ? '<em class="offtag">Off</em>' : ''}</button></div>`).join('');
  const all = days.map(d => {
    const a = d.getTime(), b = addDays(d, 1).getTime();
    return `<div>${evs.filter(e => dayLevel(e) && e.s < b && e.e > a).map(e => evBtn('ab', e, esc(e.title))).join('')}</div>`;
  }).join('');
  fitHourHeight();
  const hours = Array.from({ length: GRID_HOURS + 1 }, (_, i) => { const h = GRID_START + i; return `<span style="top:${i * HH}px">${h % 12 || 12} ${h < 12 || h === 24 ? 'am' : 'pm'}</span>`; }).join('');
  const cols = days.map(d => {
    const a = d.getTime(), b = addDays(d, 1).getTime();
    const ws = new Date(d.getFullYear(), d.getMonth(), d.getDate(), GRID_START).getTime(), we = new Date(d.getFullYear(), d.getMonth(), d.getDate(), GRID_END).getTime();
    // events before 6 am or after 10 pm are pinned to the top or bottom edge instead of disappearing
    const minMs = 22 / HH * 36e5; // shortest block we draw, in time
    const items = layoutDay(evs.filter(e => !dayLevel(e) && e.s < b && e.e > a).map(e => { const st = Math.min(Math.max(e.s, ws), we - minMs); return { ...e, s: st, e: Math.min(Math.max(e.e, st + minMs), we), orig: e }; }));
    const blocks = items.map(x => {
      const top = (x.s - ws) / 36e5 * HH, h = Math.max(20, (x.e - x.s) / 36e5 * HH - 2);
      const w = 100 / x._n, l = x._col * w;
      const o = x.orig;
      return evBtn(`eb${h > 44 ? ' tall' : ''}${o.e <= now ? ' past' : ''}`, o, `<b>${esc(o.title)}</b>${h > 30 ? `${esc(timeStr(o.s))}${o.loc && h > 58 ? ' · ' + esc(o.loc) : ''}` : ''}`, `top:${top}px;height:${h}px;left:calc(${l}% + 2px);width:calc(${w}% - 4px)`);
    }).join('');
    const nowl = keyOf(d) === tk && now >= ws && now <= we ? `<div class="nowl" style="top:${(now - ws) / 36e5 * HH}px"></div>` : '';
    const band = `<div class="workband" style="top:${(WORK_START - GRID_START) * HH}px;height:${(WORK_END - WORK_START) * HH}px"></div>`;
    const off = offDay(d);
    return `<div class="dcol${keyOf(d) === tk ? ' td' : ''}${off ? ' off' : ''}" data-date="${keyOf(d)}" title="Click to add an event">${off ? '' : band}${blocks}${nowl}</div>`;
  }).join('');
  return `<div class="tg" style="--days:${days.length};--hh:${HH}px;--hrs:${GRID_HOURS}"><div class="tg-head"><div></div>${head}</div><div class="tg-all"><div class="lab">All day</div>${all}</div><div class="tg-scroll" id="tgScroll"><div class="tg-grid"><div class="hours">${hours}</div>${cols}</div></div></div>`;
}
function renderMonth() {
  const [a] = cvRange(), evs = cvEvents(), tk = todayK(), m = CV.date.getMonth(), offEvs = cvOffEvents();
  const cells = [], ncol = CV.weekends ? 7 : 5;
  for (let i = 0; i < 42; i++) {
    const d = addDays(a, i), k = keyOf(d), s = d.getTime(), e = addDays(d, 1).getTime();
    if (!CV.weekends && (d.getDay() === 0 || d.getDay() === 6)) continue;
    const pos = cells.length, rc = `${pos % ncol === 0 ? ' c0' : ''}${pos < ncol ? ' r0' : ''}`;
    const day = evs.filter(x => x.s < e && x.e > s).sort((x, y) => (dayLevel(y) - dayLevel(x)) || x.s - y.s);
    const shown = day.slice(0, 3).map(x => evBtn(`me${dayLevel(x) ? ' alld' : inWorkday(x) ? ' work' : ' off'}`, x, `<span class="dot" style="--c:${esc(evColor(x))}"></span>${dayLevel(x) ? '' : `<span class="tm">${esc(timeStr(x.s).replace(':00', ''))}</span>`}<span class="nm">${esc(x.title)}</span>`)).join('');
    const more = day.length > 3 ? `<button type="button" class="more" data-day="${k}"><span class="ml">${day.length - 3} more</span><span class="ms">+${day.length - 3}</span></button>` : '';
    const due = openTasks().filter(t => t.due === k).length;
    const off = isDayOff(d, offEvs);
    cells.push(`<div class="mc${rc}${d.getMonth() !== m ? ' oth' : ''}${k === tk ? ' td' : ''}${off ? ' off' : ''}"><button type="button" class="dn" data-day="${k}" aria-label="${esc(d.toDateString())}">${d.getDate()}</button>${shown}${more}${due ? `<span class="mtd">${due} ${due === 1 ? 'to-do' : 'to-dos'}</span>` : ''}</div>`);
  }
  const wds = CV.weekends ? WD : WD.slice(1, 6);
  return `<div class="mg" style="grid-template-columns:repeat(${ncol},minmax(0,1fr))">${wds.map(w => `<div class="wd">${w}</div>`).join('')}${cells.join('')}</div>`;
}
function renderCal() {
  if ($('calView').hidden) return;
  CV.list = [];
  { const gh = cvHit(); CV.gaps = gh && S.cals.length ? findGaps(gh.events) : new Map(); for (const e of [...CV.gaps.keys()]) if (!inView([e]).length) CV.gaps.delete(e); }
  $('cTitle').textContent = cvTitle();
  for (const b of $('cViews').querySelectorAll('[data-v]')) b.setAttribute('aria-pressed', b.dataset.v === CV.view);
  $('cWeekends').setAttribute('aria-pressed', CV.weekends);
  $('cBlocks').setAttribute('aria-pressed', CV.showBlocks);
  $('cLegend').innerHTML = allCals().filter(c => !c.builtin || S.pev.length).map(c => `<button class="chip${CV.hidden.has(c.id) ? ' off' : ''}" type="button" data-cal="${esc(c.id)}" aria-pressed="${!CV.hidden.has(c.id)}"><span class="dot" style="--c:${esc(c.color)}"></span>${esc(c.name)}</button>`).join('');
  const [a, b] = cvRange(), hit = cvHit();
  const errs = hit ? Object.keys(hit.errors || {}).length : 0;
  const gn = CV.gaps.size;
  $('cStatus').textContent = !hasCals() ? 'No calendars yet. Add them in Settings, or add a Personal event.' : CV.loading ? 'Loading…' : CV.err ? 'Could not load: ' + CV.err : errs ? `${errs} ${errs === 1 ? 'calendar' : 'calendars'} couldn't refresh.` : gn ? `${gn} ${gn === 1 ? 'booking is' : 'bookings are'} missing an Unavailable block (marked with !).` : '';
  $('cStatus').classList.toggle('warnt', !!gn && !CV.loading && !CV.err && !errs);
  const prevScroll = $('tgScroll')?.scrollTop;
  if (CV.view === 'month') $('cBody').innerHTML = renderMonth();
  else {
    const n = CV.view === 'day' ? 1 : CV.weekends ? 7 : 5;
    $('cBody').innerHTML = renderTimeGrid(Array.from({ length: n }, (_, i) => addDays(a, i)));
    let sc = $('tgScroll');
    const top = Math.round(sc.getBoundingClientRect().top + scrollY);
    if (Math.abs(top - gridTop) > 4) { gridTop = top; $('cBody').innerHTML = renderTimeGrid(Array.from({ length: n }, (_, i) => addDays(a, i))); sc = $('tgScroll'); }
    if (prevScroll != null && CV.keepScroll) sc.scrollTop = prevScroll;
    else { const inRange = Date.now() >= a.getTime() && Date.now() < b.getTime(); const h = inRange ? new Date().getHours() - 1.5 - GRID_START : 0; sc.scrollTop = Math.max(0, h) * HH; }
    CV.keepScroll = true;
  }
  renderHours();
}
function cvGo(view, date) { if (view) CV.view = view; if (date) CV.date = date; CV.keepScroll = false; cvLoad(); }
function cvStep(dir) {
  const d = CV.date;
  let nd = addDays(d, dir); if (CV.view === 'day' && !CV.weekends) while (nd.getDay() === 0 || nd.getDay() === 6) nd = addDays(nd, dir);
  cvGo(null, CV.view === 'day' ? nd : CV.view === 'week' ? addDays(d, 7 * dir) : new Date(d.getFullYear(), d.getMonth() + dir, 1));
}
function showEvent(e) {
  $('evH').textContent = e.title;
  const sameDay = keyOf(new Date(e.s)) === keyOf(new Date(e.e - 1));
  const dstr = ms => new Date(ms).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  $('evWhen').textContent = e.allDay ? (sameDay ? dstr(e.s) + ', all day' : `${dstr(e.s)} to ${dstr(e.e - 1)}, all day`) : sameDay ? `${dstr(e.s)}, ${timeStr(e.s)} to ${timeStr(e.e)}` : `${dstr(e.s)} ${timeStr(e.s)} to ${dstr(e.e)} ${timeStr(e.e)}`;
  $('evLoc').textContent = e.loc || ''; $('evLoc').hidden = !e.loc;
  const miss = CV.gaps && CV.gaps.get(e);
  $('evWarn').textContent = miss ? `No Unavailable block on ${calNames(miss)} for this time.` : ''; $('evWarn').hidden = !miss; $('evDismiss').hidden = !miss;
  $('evCal').textContent = e.cals.map(c => calById(c).name).join(' + ') + (e.status === 'OOF' ? ' · Out of office' : e.status === 'TENTATIVE' ? ' · Tentative' : e.free ? ' · shown as free' : '');
  const ju = joinUrl(e); $('evJoin').hidden = !ju; if (ju) $('evJoin').href = ju;
  $('evEdit').hidden = !e.personal; $('evSkip').hidden = !(e.personal && S.pev.find(v => v.id === e.pid)?.days);
  CV.cur = e;
  $('evOv').classList.add('open');
}
function setView(v) {
  const cal = v === 'calendar', rf = v === 'rfg', hl = v === 'health';
  $('dash').hidden = cal || rf || hl; $('calView').hidden = !cal; $('rfgView').hidden = !rf; $('healthView').hidden = !hl; renderVotd();
  $('navDash').setAttribute('aria-pressed', !cal && !rf && !hl); $('navCal').setAttribute('aria-pressed', cal); $('navRfg').setAttribute('aria-pressed', rf); $('navHealth').setAttribute('aria-pressed', hl);
  if (cal) { CV.keepScroll = false; cvLoad(); }
  if (rf) renderRf();
  if (hl) renderHealth();
}
const route = () => setView({ '#calendar': 'calendar', '#rosamond': 'rfg', '#health': 'health' }[location.hash] || 'dash');

/* ---------- hours by business ---------- */
// Meeting hours per calendar for what's on screen. Overlaps on one calendar count once;
// Unavailable holds, out-of-office, Free and all-day items don't count.
function hoursByCal(events, a, b) {
  const per = {};
  for (const e of events) {
    if (dayLevel(e) || isBlocker(e) || isAway(e) || e.free) continue;
    const s = Math.max(e.s, a), en = Math.min(e.e, b); if (en <= s) continue;
    for (const c of e.cals) (per[c] = per[c] || []).push([s, en]);
  }
  const out = {};
  for (const c in per) {
    const l = per[c].sort((x, y) => x[0] - y[0]); let tot = 0, cs = -1, ce = -1;
    for (const [s, e] of l) { if (s > ce) { if (ce > cs) tot += ce - cs; cs = s; ce = e; } else ce = Math.max(ce, e); }
    if (ce > cs) tot += ce - cs;
    out[c] = tot / 36e5;
  }
  return out;
}
function renderHours() {
  const el = $('cHours'); if (!el) return;
  let [a, b] = cvRange();
  if (CV.view === 'month') { a = new Date(CV.date.getFullYear(), CV.date.getMonth(), 1); b = new Date(CV.date.getFullYear(), CV.date.getMonth() + 1, 1); }
  const hit = cvHit();
  const evs = [...(hit ? hit.events : []), ...expandPersonal(a, b)].filter(e => e.cals.some(c => !CV.hidden.has(c)));
  const h = hoursByCal(evs, a.getTime(), b.getTime());
  const ids = allCals().map(c => c.id).filter(id => h[id] && !CV.hidden.has(id));
  const label = CV.view === 'day' ? 'Meetings this day' : CV.view === 'week' ? 'Meetings this week' : `Meetings in ${MO[a.getMonth()]}`;
  const fmt = n => (Math.round(n * 4) / 4).toString().replace(/\.0+$/, '');
  el.innerHTML = ids.length ? `<b>${label}:</b>` + ids.map(id => `<span class="h"><span class="dot" style="--c:${esc(calById(id).color)}"></span>${esc(calById(id).name)} <span>${fmt(h[id])} h</span></span>`).join('') : '';
}

/* ---------- find open time ---------- */
function ftRange() {
  const t = todayD(), mon = addDays(t, -((t.getDay() + 6) % 7)), v = $('ftRange').value;
  if (v === 'this') return [t, addDays(mon, 7)];
  if (v === 'next') return [addDays(mon, 7), addDays(mon, 14)];
  return [t, addDays(mon, 14)];
}
function openFind() {
  const saved = cache.get('ftPrefs2') || {};
  for (const k of ['ftLen', 'ftRange', 'ftGap', 'ftFrom', 'ftTo']) if (saved[k]) $(k).value = saved[k];
  const off = new Set(saved.off || []);
  $('ftCals').innerHTML = allCals().filter(c => !c.builtin || S.pev.length).map(c => `<label><input type="checkbox" value="${esc(c.id)}"${off.has(c.id) ? '' : ' checked'}><span>${esc(c.name)}</span></label>`).join('');
  $('ftOut').innerHTML = ''; $('ftCopy').hidden = true;
  $('ftOv').classList.add('open');
}
let ftText = '';
$('ftForm').addEventListener('submit', async e => {
  e.preventDefault();
  const len = +$('ftLen').value * 60000, gap = +$('ftGap').value * 60000;
  const [fh, fm] = $('ftFrom').value.split(':').map(Number), [th, tm] = $('ftTo').value.split(':').map(Number);
  const busyCals = new Set([...$('ftCals').querySelectorAll('input:checked')].map(b => b.value));
  cache.set('ftPrefs2', { ftLen: $('ftLen').value, ftRange: $('ftRange').value, ftGap: $('ftGap').value, ftFrom: $('ftFrom').value, ftTo: $('ftTo').value, off: allCals().map(c => c.id).filter(id => !busyCals.has(id)) });
  const [a, b] = ftRange();
  $('ftOut').innerHTML = '<p class="none">Checking your calendars…</p>';
  let events;
  try { events = [...(await fetchEvents(a.getTime(), b.getTime())).events, ...expandPersonal(a, b)]; }
  catch (err) { $('ftOut').innerHTML = `<p class="none">Could not load calendars: ${esc(err.message)}</p>`; return; }
  const now = Date.now(), days = [], lines = [];
  for (let d = new Date(a); d < b; d = addDays(d, 1)) {
    if (!CV.weekends && (d.getDay() === 0 || d.getDay() === 6)) continue;
    const ds = d.getTime(), de = addDays(d, 1).getTime();
    let start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), fh, fm).getTime(), end = new Date(d.getFullYear(), d.getMonth(), d.getDate(), th, tm).getTime();
    start = Math.max(start, Math.ceil((now + 15 * 60000) / 9e5) * 9e5); // nothing in the past; round to the next quarter hour
    if (end - start < len) continue;
    const dayEvs = events.filter(x => x.s < de && x.e > ds && !x.free && x.cals.some(c => busyCals.has(c)));
    if (dayEvs.some(x => isAway(x) && (x.allDay || x.e - x.s >= 6 * 36e5))) continue; // out of office that day
    const busy = dayEvs.filter(x => !x.allDay).map(x => [x.s - gap, x.e + gap]).sort((p, q) => p[0] - q[0]);
    const free = []; let cur = start;
    for (const [s0, e0] of busy) { if (s0 > cur) free.push([cur, Math.min(s0, end)]); cur = Math.max(cur, e0); if (cur >= end) break; }
    if (cur < end) free.push([cur, end]);
    const ok = free.filter(([s0, e0]) => e0 - s0 >= len);
    if (!ok.length) continue;
    const name = d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
    const spans = ok.map(([s0, e0]) => `${timeStr(s0)} to ${timeStr(e0)}`);
    days.push(`<h3>${esc(name)}</h3><ul>${spans.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`);
    lines.push(`- ${name}: ${spans.join(', ')}`);
  }
  const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'long' }).formatToParts(new Date()).find(p => p.type === 'timeZoneName')?.value || 'my time';
  ftText = lines.length ? `Here are some times that work for me (${zone.replace(/ Standard| Daylight/, '')}):\n${lines.join('\n')}` : '';
  const anyDay = (() => { for (let d = new Date(a); d < b; d = addDays(d, 1)) if (CV.weekends || (d.getDay() !== 0 && d.getDay() !== 6)) return true; return false; })();
  $('ftOut').innerHTML = days.length ? days.join('') : `<p class="none">${anyDay ? 'No open slots that long in that range. Try a shorter length, a later end time, or a different week.' : 'There are no workdays left this week. Choose Next week.'}</p>`;
  $('ftCopy').hidden = !lines.length;
});
$('ftCopy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(ftText); toast('Copied. Paste it into your email.'); }
  catch { toast('Copy was blocked by the browser. Select the times and copy them by hand.'); }
});
$('ftClose').addEventListener('click', () => $('ftOv').classList.remove('open'));
$('cFind').addEventListener('click', openFind);
$('findDash').addEventListener('click', openFind);

/* ---------- new event (hands off to Outlook on the web) ---------- */
const isPersonal = c => /outlook\.live\.com|hotmail|live\.com/i.test(c.url || '');
const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const toMin = v => { const [h, m] = (v || '0:0').split(':').map(Number); return h * 60 + m; };
const fromMin = n => { n = ((n % 1440) + 1440) % 1440; return `${pad(Math.floor(n / 60))}:${pad(n % 60)}`; };
function isoLocal(dateKey, time) {
  const [y, mo, d] = dateKey.split('-').map(Number), [h, mi] = time.split(':').map(Number);
  const dt = new Date(y, mo - 1, d, h, mi), off = -dt.getTimezoneOffset();
  return `${dateKey}T${pad(h)}:${pad(mi)}:00${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
let neEditing = null;
function neHelp() {
  const pers = $('neCal').value === 'personal';
  $('neRep').hidden = !pers; $('neSubmit').textContent = pers ? 'Save' : 'Open in Outlook';
  $('neDays').hidden = $('neRepeat').value !== 'weekly'; $('neUntilF').hidden = !$('neRepeat').value;
  $('neDel').hidden = !neEditing;
  if (pers) { $('neHelp').textContent = S.pevMissing ? 'One-time setup needed: run the Personal calendar SQL in Supabase first.' : 'Saved in Day Book only. It will not appear in Outlook, and it is never checked for Unavailable blocks.'; return; }
  const c = S.cals.find(x => x.id === $('neCal').value);
  $('neHelp').textContent = !c ? '' : isPersonal(c)
    ? 'Opens Outlook.com (outlook.live.com) with the event filled in. Click Save there.'
    : `Opens Outlook on the web (outlook.office.com) with the event filled in. Check that the account in the top right is ${c.name} before you click Save.`;
}
function setDays(days) { for (const b of $('neDays').querySelectorAll('input')) b.checked = days.includes(+b.value); }
function openNewEvent(start, editId) {
  const v = editId ? S.pev.find(x => x.id === editId) : null; neEditing = v ? v.id : null;
  const now = new Date(), d = start || new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes() < 30 ? 30 : 60);
  $('neH').textContent = v ? 'Edit personal event' : 'New event';
  $('neCal').innerHTML = (v ? [PERSONAL] : allCals()).map(c => `<option value="${esc(c.id)}">${esc(c.builtin ? 'Personal (Day Book only)' : c.name)}</option>`).join('');
  $('neCal').disabled = !!v;
  const last = cache.get('lastEvCal'); if (!v && last && allCals().some(c => c.id === last)) $('neCal').value = last;
  $('neTitle').value = v ? v.title : ''; $('neLoc').value = v ? v.loc : ''; $('neNotes').value = v ? v.notes : ''; $('neAll').checked = v ? v.allDay : false;
  $('neDate').value = v ? v.date : keyOf(d); $('neStart').value = v ? v.start : hm(d); $('neEnd').value = v ? v.end : fromMin(toMin(hm(d)) + 60);
  const days = v && v.days ? v.days : [];
  $('neRepeat').value = !days.length ? '' : days.length === 7 ? 'daily' : days.join() === '1,2,3,4,5' ? 'weekdays' : 'weekly';
  setDays(days.length ? days : [fromKey($('neDate').value).getDay()]); daysTouched = !!days.length; $('neUntil').value = v && v.until ? v.until : '';
  for (const el of document.querySelectorAll('.neT')) el.hidden = $('neAll').checked;
  neHelp(); $('neOv').classList.add('open'); setTimeout(() => $('neTitle').focus(), 0);
}
let daysTouched = false;
$('neDays').addEventListener('change', () => { daysTouched = true; });
$('neRepeat').addEventListener('change', () => { if ($('neRepeat').value === 'weekly' && !daysTouched && $('neDate').value) setDays([fromKey($('neDate').value).getDay()]); neHelp(); });
$('neDate').addEventListener('change', () => { if (!daysTouched && $('neDate').value) setDays([fromKey($('neDate').value).getDay()]); });
$('neDel').addEventListener('click', () => { const id = neEditing; $('neOv').classList.remove('open'); deletePersonal(id); });
$('evEdit').addEventListener('click', () => { const e = CV.cur; $('evOv').classList.remove('open'); if (e && e.personal) openNewEvent(null, e.pid); });
$('evSkip').addEventListener('click', () => {
  const e = CV.cur; const v = e && S.pev.find(x => x.id === e.pid); if (!v) return;
  $('evOv').classList.remove('open');
  const before = { ...v, skip: [...v.skip] };
  savePersonal({ ...v, skip: [...v.skip, e.occ] }).then(ok => ok && toast(`Removed the ${fromKey(e.occ).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} one only.`, () => savePersonal(before)));
});
let neDur = 60;
$('neStart').addEventListener('focus', () => { neDur = Math.max(15, toMin($('neEnd').value) - toMin($('neStart').value)); });
$('neStart').addEventListener('change', () => { $('neEnd').value = fromMin(toMin($('neStart').value) + neDur); });
$('neAll').addEventListener('change', () => { for (const el of document.querySelectorAll('.neT')) el.hidden = $('neAll').checked; });
$('neCal').addEventListener('change', neHelp);
$('neCancel').addEventListener('click', () => $('neOv').classList.remove('open'));
$('neForm').addEventListener('submit', async e => {
  e.preventDefault();
  const date = $('neDate').value; if (!date) return;
  if ($('neCal').value === 'personal') {
    const rep = $('neRepeat').value;
    const days = rep === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : rep === 'weekdays' ? [1, 2, 3, 4, 5] : rep === 'weekly' ? [...$('neDays').querySelectorAll('input:checked')].map(b => +b.value) : null;
    if (rep === 'weekly' && !days.length) { $('neHelp').textContent = 'Pick at least one day for it to repeat on.'; return; }
    const old = neEditing ? S.pev.find(x => x.id === neEditing) : null;
    const v = { id: neEditing || crypto.randomUUID(), title: $('neTitle').value.trim() || 'Untitled', loc: $('neLoc').value.trim(), notes: $('neNotes').value.trim(), allDay: $('neAll').checked, date, start: $('neStart').value || '09:00', end: $('neEnd').value || '10:00', days, until: days ? ($('neUntil').value || null) : null, skip: old ? old.skip : [] };
    cache.set('lastEvCal', 'personal');
    $('neOv').classList.remove('open');
    if (await savePersonal(v)) toast(old ? 'Event updated.' : 'Added to your Personal calendar.');
    return;
  }
  const c = S.cals.find(x => x.id === $('neCal').value); if (!c) return;
  const q = new URLSearchParams({ path: '/calendar/action/compose', rru: 'addevent', subject: $('neTitle').value.trim() });
  if ($('neAll').checked) {
    q.set('startdt', date); q.set('enddt', keyOf(addDays(fromKey(date), 1))); q.set('allday', 'true');
  } else {
    let endDate = date; if (toMin($('neEnd').value) <= toMin($('neStart').value)) endDate = keyOf(addDays(fromKey(date), 1));
    q.set('startdt', isoLocal(date, $('neStart').value)); q.set('enddt', isoLocal(endDate, $('neEnd').value));
  }
  if ($('neLoc').value.trim()) q.set('location', $('neLoc').value.trim());
  if ($('neNotes').value.trim()) q.set('body', $('neNotes').value.trim());
  const host = isPersonal(c) ? 'https://outlook.live.com' : 'https://outlook.office.com';
  cache.set('lastEvCal', c.id);
  window.open(`${host}/calendar/0/deeplink/compose?${q}`, '_blank', 'noopener');
  $('neOv').classList.remove('open');
  toast('Opened in Outlook. Save it there; it will show here after the next refresh.');
});
$('cNew').addEventListener('click', () => openNewEvent(CV.view === 'day' && keyOf(CV.date) !== todayK() ? new Date(CV.date.getFullYear(), CV.date.getMonth(), CV.date.getDate(), 9) : null));
$('addEvDash').addEventListener('click', () => openNewEvent());

/* ---------- subscribe link and backup ---------- */
const userTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Chicago';
const feedUrl = () => S.feedToken ? `${location.origin}/cal/${S.feedToken}.ics?tz=${encodeURIComponent(userTz())}` : '';
function renderFeed() {
  const u = feedUrl();
  $('feedUrl').value = u; $('feedUrl').hidden = !u;
  $('feedCopy').hidden = !u; $('feedReset').hidden = !u; $('feedMake').hidden = !!u;
  $('feedHelp').hidden = !u;
  $('feedNote').textContent = S.feedCol === false ? 'Run the one-time Supabase update from the setup notes to turn this on.' : '';
}
async function makeFeed() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  const { error } = await sb.from('settings').upsert({ user_id: S.session.user.id, feed_token: token, updated_at: new Date().toISOString() });
  if (error) { S.feedCol = !/feed_token/i.test(error.message) ? S.feedCol : false; $('feedNote').textContent = /feed_token/i.test(error.message) ? 'Run the one-time Supabase update from the setup notes to turn this on.' : 'Could not create the link: ' + error.message; return; }
  S.feedToken = token; renderFeed();
}
$('feedMake').addEventListener('click', makeFeed);
$('feedReset').addEventListener('click', async () => {
  if ($('feedReset').dataset.armed !== '1') { $('feedReset').dataset.armed = '1'; $('feedReset').textContent = 'Click again: the old link stops working'; return; }
  $('feedReset').dataset.armed = ''; $('feedReset').textContent = 'Reset link'; await makeFeed(); toast('New link made. Update it anywhere you subscribed.');
});
$('feedCopy').addEventListener('click', async () => { try { await navigator.clipboard.writeText(feedUrl()); toast('Link copied.'); } catch { $('feedUrl').select(); toast('Press Ctrl+C or Cmd+C to copy.'); } });
$('backup').addEventListener('click', async () => {
  const [t, p, c, st, ct, pr, hw, hb] = await Promise.all([sb.from('tasks').select('*'), sb.from('personal_events').select('*'), sb.from('calendars').select('*'), sb.from('settings').select('*').maybeSingle(), sb.from('client_tasks').select('*'), sb.from('prayers').select('*'), sb.from('health_weights').select('*'), sb.from('health_bp').select('*')]);
  const data = { app: 'Day Book', exported: new Date().toISOString(), tasks: t.data || [], personal_events: p.data || [], calendars: c.data || [], settings: st.data || null, prayers: pr.data || [], client_tasks: ct.data || [], health_weights: hw.data || [], health_bp: hb.data || [] };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `daybook-backup-${todayK()}.json`; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`Backup downloaded: ${data.tasks.length} to-dos, ${data.personal_events.length} personal events, ${data.prayers.length} prayer requests, ${data.client_tasks.length} Rosamond tasks, ${data.health_weights.length} weigh-ins, ${data.health_bp.length} blood pressure readings. It includes your calendar links, so keep the file private.`);
});

// Restore: adds or updates rows from a backup file. Nothing that exists now is deleted.
let restoreData = null;
$('restore').addEventListener('click', () => { $('restoreFile').value = ''; $('restoreFile').click(); });
$('restoreFile').addEventListener('change', async () => {
  const f = $('restoreFile').files[0]; if (!f) return;
  let d; try { d = JSON.parse(await f.text()); } catch { d = null; }
  const box = $('restoreBox'); box.hidden = false;
  if (!d || d.app !== 'Day Book' || !Array.isArray(d.tasks)) { restoreData = null; $('restoreMsg').textContent = 'That file is not a Day Book backup.'; $('restoreGo').hidden = true; return; }
  restoreData = d; $('restoreGo').hidden = false;
  const when = d.exported ? new Date(d.exported).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : 'an unknown date';
  $('restoreMsg').textContent = `Backup from ${when}: ${d.tasks.length} to-dos, ${(d.personal_events || []).length} personal events, ${(d.prayers || []).length} prayer requests, ${(d.client_tasks || []).length} Rosamond tasks, ${(d.health_weights || []).length} weigh-ins, ${(d.health_bp || []).length} blood pressure readings, ${(d.calendars || []).length} calendars${d.settings ? ', and your businesses' : ''}. Restoring adds anything missing and puts changed items back the way they were in the backup. Nothing you have now is deleted.`;
});
$('restoreCancel').addEventListener('click', () => { restoreData = null; $('restoreBox').hidden = true; });
$('restoreGo').addEventListener('click', async () => {
  const d = restoreData; if (!d) return;
  const uid = S.session.user.id, mine = r => ({ ...r, user_id: uid }); // works even if restored into a new account
  $('restoreGo').disabled = true; $('restoreMsg').textContent = 'Restoring…';
  const steps = [['tasks', d.tasks], ['personal_events', d.personal_events || []], ['calendars', d.calendars || []], ['prayers', d.prayers || []], ...['client_tasks', 'health_weights', 'health_bp'].filter(k => Array.isArray(d[k]) && d[k].length).map(k => [k, d[k]])];
  try {
    for (const [table, rows] of steps) for (let i = 0; i < rows.length; i += 500) {
      const { error } = await sb.from(table).upsert(rows.slice(i, i + 500).map(mine));
      if (error) throw new Error(`${table}: ${error.message}`);
    }
    if (d.settings) { const { error } = await sb.from('settings').upsert(mine(d.settings)); if (error) throw new Error('settings: ' + error.message); }
  } catch (e) { $('restoreMsg').textContent = 'Restore stopped: ' + e.message + '. Anything before that point was restored.'; $('restoreGo').disabled = false; return; }
  $('restoreGo').disabled = false; $('restoreBox').hidden = true; restoreData = null;
  await Promise.all([loadSettings(), loadTasks(), loadPersonal(), loadPrayers(), loadRf(), loadHealth()]);
  rebuildEvents(); CV.store = {}; renderAll(); refreshCalendars(); $('setOv').classList.remove('open');
  toast('Backup restored.');
});

$('evDismiss').addEventListener('click', () => { const e = CV.cur; $('evOv').classList.remove('open'); if (e) dismissGap(e); });
$('agenda').addEventListener('click', e => {
  const b = e.target.closest('[data-dismiss]'); if (!b) return;
  const ev = S.events.find(x => gapKey(x) === b.dataset.dismiss); if (ev) dismissGap(ev);
});

/* ---------- inbox shortcuts ---------- */
// One button per Outlook account. Until any are saved, they're suggested from the Outlook calendars.
const inboxList = () => S.inboxes && S.inboxes.length ? S.inboxes : S.cals.map(c => ({ id: c.id, name: c.name, email: '', color: c.color, personal: isPersonal(c) }));
const validEmail = v => /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(v || '');
function inboxUrl(b) {
  const base = b.personal ? 'https://outlook.live.com/mail/0/' : 'https://outlook.office.com/mail/';
  return validEmail(b.email) ? `${base}?login_hint=${encodeURIComponent(b.email)}` : base;
}
const MAIL_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="3" width="13" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M2 4l6 5 6-5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
function renderInboxes() {
  $('inboxRow').innerHTML = inboxList().map(b => `<a href="${esc(inboxUrl(b))}" target="_blank" rel="noopener" title="${esc(b.email ? 'Open ' + b.email : 'Open ' + b.name + ' in Outlook')}" style="--c:${esc(b.color)}"><span class="dot"></span>${MAIL_ICON}${esc(b.name)}</a>`).join('');
}
let draftInboxes = [];
function renderInboxRows() {
  if (!draftInboxes.length) draftInboxes = inboxList().map(b => ({ ...b }));
  $('inboxRows').innerHTML = draftInboxes.map((b, i) => `<div class="crow" data-i="${i}"><input type="color" value="${esc(b.color)}" data-k="color" aria-label="Color"><div class="urls"><input type="text" value="${esc(b.name)}" data-k="name" placeholder="Name, e.g. White Oak" aria-label="Inbox name"><input type="email" value="${esc(b.email)}" data-k="email" placeholder="you@company.com" aria-label="Email address"><select data-k="personal" aria-label="Account type"><option value="">Work or school (Microsoft 365)</option><option value="1"${b.personal ? ' selected' : ''}>Personal (Outlook.com or Hotmail)</option></select></div><button class="btn warn" type="button" data-rm="${i}">Remove</button></div>`).join('') || '<p class="note">No inboxes yet.</p>';
  $('inboxNote').textContent = S.inboxCol === false ? 'Saved on this device only until the one-time Supabase update is run.' : '';
}
$('inboxRows').addEventListener('input', e => { const row = e.target.closest('.crow'); const k = e.target.dataset.k; if (!row || !k) return; draftInboxes[+row.dataset.i][k] = k === 'personal' ? e.target.value === '1' : e.target.value; });
$('inboxRows').addEventListener('change', e => { const row = e.target.closest('.crow'); if (row && e.target.dataset.k === 'personal') draftInboxes[+row.dataset.i].personal = e.target.value === '1'; });
$('inboxRows').addEventListener('click', e => { const i = e.target.dataset.rm; if (i === undefined) return; draftInboxes.splice(+i, 1); renderInboxRows(); });
$('inboxAdd').addEventListener('click', () => { draftInboxes.push({ id: crypto.randomUUID(), name: '', email: '', color: CAL_COLORS[draftInboxes.length % CAL_COLORS.length], personal: false }); renderInboxRows(); });
$('inboxSave').addEventListener('click', async () => {
  const bad = draftInboxes.find(b => b.email && !validEmail(b.email));
  if (bad) { $('inboxNote').textContent = `"${bad.email}" doesn't look like an email address.`; return; }
  const list = draftInboxes.filter(b => b.name.trim()).map(b => ({ id: b.id, name: b.name.trim(), email: (b.email || '').trim(), color: b.color, personal: !!b.personal }));
  S.inboxes = list; cache.set('inboxes', list); renderInboxes();
  if (S.inboxCol !== false) {
    const { error } = await sb.from('settings').upsert({ user_id: S.session.user.id, inboxes: list, updated_at: new Date().toISOString() });
    if (error && /inboxes/i.test(error.message)) { S.inboxCol = false; renderInboxRows(); return; }
    if (error) { $('inboxNote').textContent = 'Could not save: ' + error.message; return; }
  }
  $('inboxNote').textContent = 'Saved.';
});

$('pColor').addEventListener('change', async () => {
  const v = $('pColor').value; if (!/^#[0-9a-f]{6}$/i.test(v)) return;
  PERSONAL.color = v; S.prefs = { ...(S.prefs || {}), personalColor: v }; cache.set('prefs', S.prefs);
  rebuildEvents(); renderAll(); renderCal();
  if (S.prefsCol === false || !S.session) { $('pColorNote').textContent = 'Saved on this device. Run the one-time Supabase update to keep it on every device.'; return; }
  const { error } = await sb.from('settings').upsert({ user_id: S.session.user.id, prefs: S.prefs, updated_at: new Date().toISOString() });
  if (error && /prefs/i.test(error.message)) { S.prefsCol = false; $('pColorNote').textContent = 'Saved on this device. Run the one-time Supabase update to keep it on every device.'; return; }
  $('pColorNote').textContent = error ? 'Could not save: ' + error.message : 'Saved.';
});

/* ---------- prayer list ---------- */
S.prayers = []; S.prState = 'loading';
const prFromRow = r => ({ id: r.id, person: r.person || '', request: r.request || '', notes: r.notes || '', count: r.prayed_count || 0, last: r.last_prayed_at ? Date.parse(r.last_prayed_at) : null, answered: !!r.answered, answeredAt: r.answered_at ? Date.parse(r.answered_at) : null, answeredNote: r.answered_note || '', created: r.created_at ? Date.parse(r.created_at) : Date.now() });
const prToRow = v => ({ id: v.id, person: v.person, request: v.request, notes: v.notes, prayed_count: v.count, last_prayed_at: v.last ? new Date(v.last).toISOString() : null, answered: v.answered, answered_at: v.answeredAt ? new Date(v.answeredAt).toISOString() : null, answered_note: v.answeredNote });
const prayedToday = v => v.last && keyOf(new Date(v.last)) === todayK();
function agoLabel(ms) {
  const d = new Date(ms), days = Math.round((todayD() - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : days < 14 ? `${days} days ago` : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
async function loadPrayers() {
  const { data, error } = await sb.from('prayers').select('*').order('created_at');
  if (error) { S.prState = /prayers|PGRST205|42P01|schema cache|does not exist/i.test(error.message + ' ' + error.code) ? 'missing' : 'error'; renderPrayers(); return; }
  const prev = new Map(S.prayers.map(v => [v.id, v.prevLast]));
  S.prayers = data.map(r => ({ ...prFromRow(r), prevLast: prev.get(r.id) })); S.prState = 'ready'; cache.set('prayers', S.prayers); renderPrayers();
}
function prSave(v, before) {
  const i = S.prayers.findIndex(x => x.id === v.id); if (i >= 0) S.prayers[i] = v; else S.prayers.push(v);
  cache.set('prayers', S.prayers); renderPrayers();
  sb.from('prayers').upsert(prToRow(v)).then(({ error }) => {
    if (!error) return;
    if (before) { const j = S.prayers.findIndex(x => x.id === v.id); if (j >= 0) S.prayers[j] = before; } else S.prayers = S.prayers.filter(x => x.id !== v.id);
    renderPrayers(); banner(/prayers|schema cache/i.test(error.message) ? 'The prayer list needs its one-time Supabase setup (see the setup notes).' : 'Could not save: ' + error.message);
  });
}
function prDelete(id) {
  const v = S.prayers.find(x => x.id === id); if (!v) return;
  S.prayers = S.prayers.filter(x => x.id !== id); cache.set('prayers', S.prayers); renderPrayers();
  sb.from('prayers').delete().eq('id', id).then(({ error }) => { if (error) { S.prayers.push(v); renderPrayers(); banner('Could not delete: ' + error.message); } });
  toast('Prayer request deleted.', () => prSave({ ...v }));
}
function prRow(v) {
  const n = c => `${c} ${c === 1 ? 'time' : 'times'}`;
  const stats = v.answered
    ? [`Answered ${v.answeredAt ? agoLabel(v.answeredAt) : ''}`.trim(), v.count ? `prayed ${n(v.count)}` : ''].filter(Boolean).join(' · ')
    : [v.last ? `Prayed ${agoLabel(v.last)}` : 'Not prayed for yet', v.count ? n(v.count) : '', `since ${new Date(v.created).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`].filter(Boolean).join(' · ');
  const btn = v.answered ? '' : `<button type="button" class="pray${prayedToday(v) ? ' done' : ''}" data-pray="${esc(v.id)}" aria-label="${prayedToday(v) ? 'Prayed today, tap to undo' : 'Mark prayed today'}: ${esc(v.person || v.request)}">${prayedToday(v) ? 'Prayed today' : 'Prayed'}</button>`;
  return `<li class="pr${v.answered ? ' ans' : ''}" data-id="${esc(v.id)}"><div><div class="req">${v.person ? `<span class="who">${esc(v.person)}</span> · ` : ''}${esc(v.request)}</div>${v.answered && v.answeredNote ? `<div class="ansn">${esc(v.answeredNote)}</div>` : ''}<div class="meta">${esc(stats)}</div></div>${btn}</li>`;
}
function renderPrayers() {
  const el = $('prayers'); if (!el) return;
  if (S.prState === 'missing') { el.innerHTML = '<div class="empty"><p>One-time setup: run the prayer list SQL in Supabase (it is at the end of supabase/schema.sql), then refresh.</p></div>'; $('prNote').textContent = ''; return; }
  if (S.prState === 'loading' && !S.prayers.length) { el.innerHTML = '<p class="note">Loading…</p>'; return; }
  // not yet prayed for today first, longest since last prayed at the top
  const open = S.prayers.filter(v => !v.answered).sort((a, b) => (prayedToday(a) - prayedToday(b)) || (a.last || 0) - (b.last || 0) || a.created - b.created);
  const ans = S.prayers.filter(v => v.answered).sort((a, b) => (b.answeredAt || 0) - (a.answeredAt || 0));
  const left = open.filter(v => !prayedToday(v)).length;
  $('prNote').textContent = open.length ? (left ? `${left} to pray for today` : 'All prayed for today') : '';
  let html = open.length ? `<ul class="prs">${open.map(prRow).join('')}</ul>` : `<div class="empty grp"><p>${S.prayers.length ? 'No open requests.' : 'Add someone you are praying for above. Tap Prayed each day you pray for them, and mark it answered when it is.'}</p></div>`;
  if (ans.length) html += `<details class="done"><summary>Answered prayers (${ans.length})</summary><ul class="prs">${ans.map(prRow).join('')}</ul></details>`;
  const wasOpen = el.querySelector('details.done')?.open;
  el.innerHTML = html;
  if (wasOpen) el.querySelector('details.done').open = true;
}
$('prForm').addEventListener('submit', e => {
  e.preventDefault();
  const raw = $('prQ').value.trim(); if (!raw) return;
  const m = raw.match(/^([^:]{1,60}):\s*(.+)$/); // "Mom: knee surgery" -> person + request
  prSave({ id: crypto.randomUUID(), person: m ? m[1].trim() : '', request: m ? m[2].trim() : raw, notes: '', count: 0, last: null, answered: false, answeredAt: null, answeredNote: '', created: Date.now() });
  $('prQ').value = '';
});
$('prayers').addEventListener('click', e => {
  const b = e.target.closest('[data-pray]');
  if (b) {
    const v = S.prayers.find(x => x.id === b.dataset.pray); if (!v) return;
    const before = { ...v };
    if (prayedToday(v)) prSave({ ...v, count: Math.max(0, v.count - 1), last: v.prevLast ?? null, prevLast: undefined }, before); // tap again to undo today's
    else prSave({ ...v, count: v.count + 1, last: Date.now(), prevLast: v.last }, before);
    return;
  }
  const li = e.target.closest('.pr'); if (li) openPrayer(li.dataset.id);
});
let prEditing = null;
function openPrayer(id) {
  const v = S.prayers.find(x => x.id === id); if (!v) return; prEditing = id;
  $('prPerson').value = v.person; $('prReq').value = v.request; $('prNotes').value = v.notes;
  $('prAns').checked = v.answered; $('prAnsNote').value = v.answeredNote; $('prAnsF').hidden = !v.answered;
  $('prStats').textContent = `Added ${new Date(v.created).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}. ${v.count ? `Prayed ${v.count} ${v.count === 1 ? 'time' : 'times'}, last ${agoLabel(v.last)}.` : 'Not prayed for yet.'}`;
  $('prOv').classList.add('open'); setTimeout(() => $('prReq').focus(), 0);
}
function closePrayer() { $('prOv').classList.remove('open'); prEditing = null; }
$('prAns').addEventListener('change', () => { $('prAnsF').hidden = !$('prAns').checked; });
$('prCancel').addEventListener('click', closePrayer);
$('prDel').addEventListener('click', () => { const id = prEditing; closePrayer(); prDelete(id); });
$('prEdForm').addEventListener('submit', e => {
  e.preventDefault();
  const v = S.prayers.find(x => x.id === prEditing); if (!v) return;
  const ans = $('prAns').checked;
  const next = { ...v, person: $('prPerson').value.trim(), request: $('prReq').value.trim() || v.request, notes: $('prNotes').value.trim(), answered: ans, answeredAt: ans ? (v.answeredAt || Date.now()) : null, answeredNote: ans ? $('prAnsNote').value.trim() : '' };
  closePrayer(); prSave(next, { ...v });
  if (ans && !v.answered) toast('Marked answered. It is kept under Answered prayers.', () => prSave({ ...v }, next));
});
// Next 5 workdays fold-out: remember open or closed
$('wkSec').open = cache.get('wkOpen') === true;
$('wkSec').addEventListener('toggle', () => cache.set('wkOpen', $('wkSec').open));

/* ---------- verse of the day (YouVersion, via /api/votd) ---------- */
const dayOfYear = d => Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(d.getFullYear(), 0, 1)) / 864e5) + 1;
function renderVotd() {
  const v = S.votd, onDash = $('calView').hidden;
  $('votd').hidden = !v || !onDash;
  if (!v) return;
  $('votd').classList.toggle('verr', !!v.error);
  if (v.error) { $('vtText').textContent = ''; $('vtRef').textContent = 'Verse of the day is not showing yet: ' + v.error; return; } // set up, but something on YouVersion's side needs attention
  $('vtText').textContent = v.text; // italic set apart from the page; the verse keeps its own quotation marks
  $('vtRef').textContent = [v.reference, v.version].filter(Boolean).join(' · ');
}
async function loadVotd() {
  const k = todayK(), c = cache.get('votd');
  if (c && c.date === k) { S.votd = c; renderVotd(); return; }
  try {
    const { data } = await sb.auth.getSession();
    const r = await fetch(`/api/votd?day=${dayOfYear(new Date())}`, { headers: { Authorization: 'Bearer ' + data.session.access_token } });
    const body = await r.json().catch(() => ({}));
    if (body.error === 'not_configured') { S.votd = null; renderVotd(); return; } // no key in Netlify yet: hide quietly
    if (!r.ok || body.error) { S.votd = { error: body.error || `Day Book's server answered ${r.status}.` }; renderVotd(); return; } // not cached, so it retries next load
    S.votd = { ...body, date: k }; cache.set('votd', S.votd);
  } catch { S.votd = null; }
  renderVotd();
}

/* ---------- events ---------- */
$('addForm').addEventListener('submit', e => {
  e.preventDefault(); const raw = $('q').value; if (!raw.trim()) return;
  const p = parseQuick(raw); if (!p.title) return;
  const area = p.area ?? $('qArea').value; S.lastArea = area;
  addTask({ title: p.title, area, pri: p.pri, due: p.due || $('qDue').value || null, notes: '' });
  $('q').value = ''; $('qDue').value = '';
});
$('chips').addEventListener('click', e => {
  const b = e.target.closest('[data-f]'); if (!b) return;
  const id = b.dataset.f;
  if (id === 'all') S.sel.clear(); else if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id);
  // every business picked is the same as All
  const everyId = [...S.areas.map(a => a.id), ...(S.tasks.some(t => !t.done && !S.areas.some(a => a.id === t.area)) ? [''] : [])];
  if (S.sel.size && everyId.every(x => S.sel.has(x))) S.sel.clear();
  cache.set('todoFilter', [...S.sel]);
  renderChips(); renderTodos();
});
$('search').addEventListener('input', e => { S.search = e.target.value; renderTodos(); });
$('todos').addEventListener('click', e => {
  const li = e.target.closest('.task'); if (!li) return;
  if (e.target.closest('[data-act=toggle]')) toggle(li.dataset.id); else openEditor(li.dataset.id);
});
$('edForm').addEventListener('submit', e => {
  e.preventDefault(); if (!editing) return;
  const rp = $('edRepeat').value; let due = $('edDue').value || null; if (rp && !due) due = todayK(); // a repeating to-do needs a due date to count from
  patchTask(editing, { title: $('edTitle').value.trim() || 'Untitled', area: $('edArea').value, due, pri: $('edPri').checked, notes: $('edNotes').value, repeat: rp });
  closeEditor();
});
$('edCancel').addEventListener('click', closeEditor);
$('edBlock').addEventListener('click', () => {
  const t = S.tasks.find(x => x.id === editing); if (!t) return;
  closeEditor();
  const now = new Date(), day = t.due && t.due > todayK() ? fromKey(t.due) : todayD();
  const start = keyOf(day) === todayK() ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes() < 30 ? 30 : 60) : new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9);
  openNewEvent(start);
  $('neCal').value = 'personal'; $('neTitle').value = t.title; $('neNotes').value = 'To-do: ' + t.title; neHelp();
});
$('navDash').addEventListener('click', () => { if (location.hash) history.pushState(null, '', location.pathname); route(); });
$('navCal').addEventListener('click', () => { location.hash = 'calendar'; });
$('navRfg').addEventListener('click', () => { location.hash = 'rosamond'; });
$('navHealth').addEventListener('click', () => { location.hash = 'health'; });
$('sum').addEventListener('click', e => { if (e.target.id === 'rfLink') { RFV.status = 'open'; RFV.group = 'due'; rfSaveView(); location.hash = 'rosamond'; return; } if (e.target.id === 'gapLink') { CV.view = innerWidth < 700 ? 'day' : 'week'; CV.date = todayD(); location.hash = 'calendar'; route(); } });
$('expandCal').addEventListener('click', () => { location.hash = 'calendar'; });
window.addEventListener('hashchange', route);
let rsT; window.addEventListener('resize', () => { clearTimeout(rsT); rsT = setTimeout(() => { if (!$('calView').hidden && CV.view !== 'month') { CV.keepScroll = true; renderCal(); } }, 150); });
$('cPrev').addEventListener('click', () => cvStep(-1));
$('cNext').addEventListener('click', () => cvStep(1));
$('cToday').addEventListener('click', () => cvGo(null, todayD()));
$('cBlocks').addEventListener('click', () => { CV.showBlocks = !CV.showBlocks; cache.set('showBlocks', CV.showBlocks); CV.keepScroll = true; renderCal(); });
$('cWeekends').addEventListener('click', () => { CV.weekends = !CV.weekends; cache.set('weekends', CV.weekends); cvGo(); renderWeek(); });
$('cViews').addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) cvGo(b.dataset.v); });
$('cLegend').addEventListener('click', e => {
  const b = e.target.closest('[data-cal]'); if (!b) return;
  const id = b.dataset.cal; CV.hidden.has(id) ? CV.hidden.delete(id) : CV.hidden.add(id);
  cache.set('hiddenCals', [...CV.hidden]); renderCal();
});
$('cBody').addEventListener('click', e => {
  const ev = e.target.closest('[data-k]'); if (ev) { showEvent(CV.list[+ev.dataset.k]); return; }
  const d = e.target.closest('[data-day]'); if (d) { cvGo('day', fromKey(d.dataset.day)); return; }
  if (e.target.classList.contains('dcol')) { const r = e.target.getBoundingClientRect(); const mins = GRID_START * 60 + Math.max(0, Math.min(GRID_HOURS * 60 - 30, Math.floor((e.clientY - r.top) / HH * 2) * 30)); const day = fromKey(e.target.dataset.date); openNewEvent(new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(mins / 60), mins % 60)); }
});
$('evClose').addEventListener('click', () => $('evOv').classList.remove('open'));

$('edDel').addEventListener('click', () => {
  const t = S.tasks.find(x => x.id === editing); if (!t) return;
  const copy = { ...t }; delTasks([t.id]); closeEditor();
  toast('To-do deleted.', () => restoreTask(copy));
});
$('toastUndo').addEventListener('click', () => { undoFn?.(); undoFn = null; $('toast').classList.remove('on'); });
$('openSettings').addEventListener('click', () => openSettings('cal'));
$('setClose').addEventListener('click', () => $('setOv').classList.remove('open'));
$('tabCal').addEventListener('click', () => showTab('cal'));
$('tabArea').addEventListener('click', () => showTab('area'));
$('tabInbox').addEventListener('click', () => showTab('inbox'));
bindRows($('calRows'), () => draftCals, renderCalRows);
bindRows($('areaRows'), () => draftAreas, renderAreaRows);
$('calAdd').addEventListener('click', () => { draftCals.push({ id: crypto.randomUUID(), name: '', url: '', color: CAL_COLORS[draftCals.length % CAL_COLORS.length], on: true }); renderCalRows(); });
$('calSave').addEventListener('click', async () => {
  const keep = draftCals.filter(c => c.url.trim()).map((c, i) => ({ id: c.id, name: c.name.trim() || 'Calendar', url: c.url.trim(), color: c.color, enabled: c.on !== false, sort: i, ...(S.needsCol === false ? {} : { needs_blocks: c.needs !== false }) }));
  const removed = S.cals.filter(c => !keep.some(k => k.id === c.id)).map(c => c.id);
  $('calSetNote').textContent = 'Saving…';
  if (removed.length) { const { error } = await sb.from('calendars').delete().in('id', removed); if (error) { $('calSetNote').textContent = 'Could not save: ' + error.message; return; } }
  if (keep.length) { const { error } = await sb.from('calendars').upsert(keep); if (error) { $('calSetNote').textContent = 'Could not save: ' + error.message; return; } }
  S.cals = keep.map(c => ({ id: c.id, name: c.name, url: c.url, color: c.color, on: c.enabled, needs: c.needs_blocks !== false }));
  cache.set('cals', S.cals.map(({ url, ...rest }) => rest));
  draftCals = S.cals.map(c => ({ ...c }));
  $('calSetNote').textContent = 'Refreshing…';
  CV.store = {};
  await refreshCalendars(); renderCalRows(); renderCal();
  $('calSetNote').textContent = Object.keys(S.calErr).length ? 'Saved. Some calendars had problems; see above.' : 'Saved and refreshed.';
});
$('areaAdd').addEventListener('click', () => { draftAreas.push({ id: 'a' + Date.now().toString(36), name: 'New business', color: '#2e6f8e' }); renderAreaRows(); });
$('areaSave').addEventListener('click', async () => {
  const areas = draftAreas.filter(a => a.name.trim()).map(a => ({ id: a.id, name: a.name.trim(), color: a.color }));
  const { error } = await sb.from('settings').upsert({ user_id: S.session.user.id, areas, updated_at: new Date().toISOString() });
  if (error) { banner('Businesses could not be saved: ' + error.message); return; }
  S.areas = areas.length ? areas : DEFAULT_AREAS; cache.set('areas', S.areas);
  $('setOv').classList.remove('open'); renderAll();
});
$('signOut').addEventListener('click', async () => { await sb.auth.signOut(); try { localStorage.clear(); } catch {} location.reload(); });
$('refresh').addEventListener('click', () => { refreshCalendars(); if (!$('calView').hidden) { CV.store = {}; CV.keepScroll = true; cvLoad(true); } });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeEditor(); $('setOv').classList.remove('open'); $('evOv').classList.remove('open'); $('neOv').classList.remove('open'); $('ftOv').classList.remove('open'); closePrayer(); closeRf(); $('rxOv').classList.remove('open'); closeGoal(); }
  if (!$('calView').hidden && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && !e.metaKey && !e.ctrlKey && !document.querySelector('.ov.open')) {
    if (e.key === 'ArrowLeft') cvStep(-1); else if (e.key === 'ArrowRight') cvStep(1); else if (e.key === 't') cvGo(null, todayD()); else if (e.key === 'd') cvGo('day'); else if (e.key === 'w') cvGo('week'); else if (e.key === 'm') cvGo('month');
  }
  if ((e.key === 'n' || e.key === 'N') && !e.metaKey && !e.ctrlKey && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && !$('app').hidden) { e.preventDefault(); ($('rfgView').hidden ? $('q') : $('rfQ')).focus(); }
});
for (const ov of ['edOv', 'setOv', 'evOv', 'neOv', 'ftOv', 'prOv', 'rfOv', 'rxOv', 'hgOv']) $(ov).addEventListener('click', e => { if (e.target.id === ov) { $(ov).classList.remove('open'); if (ov === 'edOv') editing = null; } });
$('loginForm').addEventListener('submit', async e => {
  e.preventDefault(); $('lgErr').hidden = true;
  const { error } = await sb.auth.signInWithPassword({ email: $('lgEmail').value.trim(), password: $('lgPass').value });
  if (error) { $('lgErr').textContent = error.message; $('lgErr').hidden = false; }
});

/* ---------- Rosamond Financial Group tracker ---------- */
// Kept in its own table (client_tasks, client = 'rfg') so the regular to-dos stay simple.
const RF_CLIENT = 'rfg';
const RF_STATUS = { todo: 'Not started', doing: 'In progress', waiting: 'Waiting', done: 'Done' };
const RF_PRI = { 1: 'Urgent', 2: 'High', 3: 'Medium', 4: 'Low' };
// The team for Rosamond work. Colors match the chips on the list and in the PDF.
const RF_TEAM = [{ name: 'Brian', color: '#2e6f8e' }, { name: 'Preston', color: '#6a4fb0' }, { name: 'Shelli', color: '#0f8a8a' }, { name: 'Cynthia', color: '#b4681c' }];
const rfPerson = n => RF_TEAM.find(p => p.name.toLowerCase() === String(n).toLowerCase()) || { name: n, color: '#5b6670' };
const rfWhoSort = list => [...new Set(list)].sort((a, b) => { const i = RF_TEAM.findIndex(p => p.name === a), j = RF_TEAM.findIndex(p => p.name === b); return (i < 0 ? 99 : i) - (j < 0 ? 99 : j) || a.localeCompare(b); });
const rfChip = n => `<span class="who" style="--c:${esc(rfPerson(n).color)}">${esc(n)}</span>`;
const RF_CATS = ['Eclipse setup', 'Models', 'Trading', 'Raise Cash', 'Invest Cash', 'Rebalancing', 'Reporting', 'Billing', 'Data and integrations', 'Training'];
S.rf = []; S.rfState = 'loading';
const RFV = Object.assign({ status: 'open', cat: '', who: '', pri: '', group: 'status', q: '' }, cache.get('rfView') || {}, { q: '' });
const rfFromRow = r => ({ id: r.id, title: r.title, status: RF_STATUS[r.status] ? r.status : 'todo', pri: [1, 2, 3, 4].includes(+r.priority) ? +r.priority : 3, due: r.due || null, cat: r.category || '', req: r.requested_by || '', owner: r.owner || '', who: rfWhoSort(Array.isArray(r.assignees) ? r.assignees.filter(x => typeof x === 'string' && x) : []), pid: r.pid || '', aid: r.aid || '', notes: r.notes || '', checks: Array.isArray(r.checklist) ? r.checklist.filter(c => c && typeof c.t === 'string').map(c => ({ id: String(c.id || crypto.randomUUID()), t: c.t, done: !!c.done })) : [], created: r.created_at ? Date.parse(r.created_at) : Date.now(), updated: r.updated_at ? Date.parse(r.updated_at) : Date.now(), doneAt: r.done_at ? Date.parse(r.done_at) : null });
const rfToRow = v => ({ id: v.id, client: RF_CLIENT, title: v.title, status: v.status, priority: v.pri, due: v.due || null, category: v.cat, requested_by: v.req, owner: v.owner, ...(S.rfIdCol === false ? {} : { pid: v.pid || '', aid: v.aid || '', assignees: v.who || [] }), notes: v.notes, checklist: v.checks, updated_at: new Date().toISOString(), done_at: v.doneAt ? new Date(v.doneAt).toISOString() : null });
const rfOpen = () => S.rf.filter(v => v.status !== 'done');
async function loadRf() {
  const { data, error } = await sb.from('client_tasks').select('*').eq('client', RF_CLIENT).order('created_at');
  if (error) { S.rfState = /client_tasks|PGRST205|42P01|schema cache|does not exist/i.test(error.message + ' ' + error.code) ? 'missing' : 'error'; renderRf(); return; }
  S.rf = data.map(rfFromRow); S.rfState = 'ready'; cache.set('rf', S.rf); renderRf(); renderHeader();
}
function rfChanged() { cache.set('rf', S.rf); renderRf(); renderHeader(); }
function rfSave(v, before) {
  const i = S.rf.findIndex(x => x.id === v.id); if (i >= 0) S.rf[i] = v; else S.rf.push(v);
  rfChanged();
  sb.from('client_tasks').upsert(rfToRow(v)).then(({ error }) => {
    if (!error) return;
    if (/\b(pid|aid|assignees)\b/i.test(error.message) && S.rfIdCol !== false) { S.rfIdCol = false; banner('PID, AID and Assigned to need a one-time Supabase update (see the setup notes). Saved without them for now.'); rfSave(v, before); return; }
    if (before) { const j = S.rf.findIndex(x => x.id === v.id); if (j >= 0) S.rf[j] = before; } else S.rf = S.rf.filter(x => x.id !== v.id);
    rfChanged(); banner(/client_tasks|schema cache/i.test(error.message) ? 'The Rosamond tracker needs its one-time Supabase setup (see the setup notes).' : 'Could not save: ' + error.message);
  });
}
function rfDelete(id) {
  const v = S.rf.find(x => x.id === id); if (!v) return;
  S.rf = S.rf.filter(x => x.id !== id); rfChanged();
  sb.from('client_tasks').delete().eq('id', id).then(({ error }) => { if (error) { S.rf.push(v); rfChanged(); banner('Could not delete: ' + error.message); } });
  toast('Task deleted.', () => rfSave({ ...v }));
}
function rfSetStatus(v, status) {
  const before = { ...v };
  const next = { ...v, status, doneAt: status === 'done' ? (v.doneAt || Date.now()) : null };
  rfSave(next, before);
  if (status === 'done' && before.status !== 'done') toast('Marked done.', () => rfSave(before, next));
}
function rfParse(raw) {
  let words = raw.trim().split(/\s+/), pri = null, cat = null, pid = '', aid = '', who = [];
  words = words.filter(w => {
    const at = w.match(/^@(\w+)$/);
    if (at) { const m = RF_TEAM.find(p => p.name.toLowerCase().startsWith(at[1].toLowerCase()) || (at[1].toLowerCase() === 'me' && p.name === 'Brian')); if (m) { who.push(m.name); return false; } }
    const id = w.match(/^(pid|aid)[:#=](\S+)$/i);
    if (id) { if (id[1].toLowerCase() === 'pid') pid = id[2]; else aid = id[2]; return false; }
    if (w === '!!') { pri = 1; return false; }
    if (w === '!') { pri = pri || 2; return false; }
    if (/^#\S+/.test(w)) { const k = w.slice(1).toLowerCase(); const all = rfCats(); cat = all.find(c => c.toLowerCase().replace(/\s+/g, '').startsWith(k)) || w.slice(1).replace(/[-_]/g, ' '); return false; }
    return true;
  });
  const p = parseQuick(words.join(' ')); // reuses the to-do date words (today, fri, 1/15)
  return { title: p.title, pri, cat, due: p.due, pid, aid, who: rfWhoSort(who) };
}
const rfCats = () => [...new Set([...S.rf.map(v => v.cat).filter(Boolean), ...RF_CATS])].sort((a, b) => a.localeCompare(b));
function rfDueInfo(v) {
  if (!v.due) return { cls: 'none', txt: 'No date' };
  const late = v.status !== 'done' && v.due < todayK();
  const d = fromKey(v.due), txt = `${MO[d.getMonth()]} ${d.getDate()}` + (d.getFullYear() !== todayD().getFullYear() ? `, ${d.getFullYear()}` : '');
  if (!late) return { cls: v.due === todayK() && v.status !== 'done' ? 'today' : '', txt };
  const n = Math.round((todayD() - d) / 864e5);
  return { cls: 'late', txt: `${txt} · ${n}d late` };
}
function rfRow(v) {
  const d = rfDueInfo(v), n = v.checks.length, ok = v.checks.filter(c => c.done).length;
  const meta = [v.pid ? `<span class="rid">PID ${esc(v.pid)}</span>` : '', v.aid ? `<span class="rid">AID ${esc(v.aid)}</span>` : '', v.status === 'waiting' && v.owner ? `<span class="flag">Waiting on ${esc(v.owner)}</span>` : '', v.req ? `<span>From ${esc(v.req)}</span>` : '', n ? `<span class="ck">&#10003; ${ok}/${n}</span>` : '', v.notes ? `<span>${esc(v.notes.split('\n')[0].slice(0, 70))}</span>` : ''].filter(Boolean).join('');
  const opts = Object.entries(RF_STATUS).map(([k, t]) => `<option value="${k}"${k === v.status ? ' selected' : ''}>${t}</option>`).join('');
  const cats = rfCats(); if (v.cat && !cats.includes(v.cat)) cats.push(v.cat);
  const copts = `<option value="">No category</option>` + cats.map(c => `<option${c === v.cat ? ' selected' : ''}>${esc(c)}</option>`).join('');
  return `<li class="rfr p${v.pri}${v.status === 'done' ? ' done' : ''}" data-id="${esc(v.id)}"><button class="chk" type="button" data-act="rfdone" aria-label="${v.status === 'done' ? 'Mark not done' : 'Mark done'}: ${esc(v.title)}"></button><span class="pp p${v.pri}">${RF_PRI[v.pri]}</span><div class="tb"><div class="tt">${esc(v.title)}</div>${meta ? `<div class="meta">${meta}</div>` : ''}</div><span class="whow">${v.who.length ? v.who.map(rfChip).join('') : '<span class="nobody">Unassigned</span>'}</span><span class="ctw"><select class="ct${v.cat ? '' : ' none'}" data-act="rfcat" aria-label="Category: ${esc(v.title)}">${copts}</select></span><span class="stw"><select class="st ${v.status}" data-act="rfst" aria-label="Status: ${esc(v.title)}">${opts}</select></span><span class="rd ${d.cls}">${esc(d.txt)}</span></li>`;
}
function renderRfStatus() {
  const all = S.rf.filter(rfMatch(true)), c = s => all.filter(v => s === 'open' ? v.status !== 'done' : s === 'all' ? true : v.status === s).length;
  const list = [['open', 'Open'], ['todo', 'Not started'], ['doing', 'In progress'], ['waiting', 'Waiting'], ['done', 'Done'], ['all', 'All']];
  $('rfStatus').innerHTML = list.map(([k, t]) => `<button class="chip" type="button" data-s="${k}" aria-pressed="${RFV.status === k}">${t} <span class="n">${c(k)}</span></button>`).join('');
}
const rfMatch = skipStatus => v => {
  if (!skipStatus) { if (RFV.status === 'open' ? v.status === 'done' : RFV.status !== 'all' && v.status !== RFV.status) return false; }
  if (RFV.cat && (RFV.cat === '-' ? v.cat : v.cat !== RFV.cat)) return false;
  if (RFV.who && (RFV.who === '-' ? v.who.length : !v.who.includes(RFV.who))) return false;
  if (RFV.pri && v.pri > +RFV.pri) return false;
  const q = RFV.q.toLowerCase();
  return !q || [v.title, v.notes, v.cat, v.req, v.owner, v.pid, v.aid, ...v.who, ...v.checks.map(c => c.t)].join(' ').toLowerCase().includes(q);
};
// Sorts rows and splits them into the sections chosen in "Group by". Shared by the list and the export.
function rfGroups(rows) {
  const tk = todayK(), wk = keyOf(addDays(todayD(), 7));
  const used = new Set(S.rf.map(v => v.cat).filter(Boolean));
  const byDue = (a, b) => (a.due || '9999').localeCompare(b.due || '9999');
  const sort = (a, b) => (a.status === 'done') - (b.status === 'done') || a.pri - b.pri || byDue(a, b) || a.created - b.created;
  rows = [...rows].sort(RFV.group === 'due' ? (a, b) => byDue(a, b) || a.pri - b.pri || a.created - b.created : sort);
  let groups;
  if (RFV.group === 'status') groups = Object.entries(RF_STATUS).map(([k, t]) => [k === 'waiting' ? 'Waiting on someone' : t, rows.filter(v => v.status === k)]);
  else if (RFV.group === 'priority') groups = [1, 2, 3, 4].map(p => [RF_PRI[p], rows.filter(v => v.pri === p)]);
  else if (RFV.group === 'who') groups = [...rfWhoSort([...RF_TEAM.map(p => p.name), ...rows.flatMap(v => v.who)]).map(n => [n, rows.filter(v => v.who.includes(n))]), ['Unassigned', rows.filter(v => !v.who.length)]];
  else if (RFV.group === 'category') groups = [...[...used].sort().map(c => [c, rows.filter(v => v.cat === c)]), ['No category', rows.filter(v => !v.cat)]];
  else if (RFV.group === 'due') {
    const nw = keyOf(addDays(todayD(), 14));
    groups = [['Overdue', rows.filter(v => v.due && v.due < tk && v.status !== 'done')], ['Today', rows.filter(v => v.due === tk)], ['Next 7 days', rows.filter(v => v.due > tk && v.due <= wk)], ['Next 14 days', rows.filter(v => v.due > wk && v.due <= nw)], ['Later', rows.filter(v => v.due > nw)], ['Past', rows.filter(v => v.due && v.due < tk && v.status === 'done')], ['No due date', rows.filter(v => !v.due)]];
  } else groups = [['', rows]];
  return groups.filter(g => g[1].length);
}
function renderRf() {
  const el = $('rfList'); if (!el) return;
  const tk = todayK(), wk = keyOf(addDays(todayD(), 7)), open = rfOpen();
  const late = open.filter(v => v.due && v.due < tk).length, wkN = open.filter(v => v.due && v.due >= tk && v.due <= wk).length, wait = open.filter(v => v.status === 'waiting').length, urg = open.filter(v => v.pri === 1).length;
  $('rfStats').innerHTML = [`<b>${open.length}</b> open`, late ? `<b class="late">${late} overdue</b>` : '', `<b>${wkN}</b> due in the next 7 days`, urg ? `<b class="late">${urg} urgent</b>` : '', wait ? `<b>${wait}</b> waiting on someone` : ''].filter(Boolean).join(' · ');
  // category filter and suggestions
  const cats = rfCats(), used = new Set(S.rf.map(v => v.cat).filter(Boolean));
  if (RFV.cat && RFV.cat !== '-' && !used.has(RFV.cat)) RFV.cat = '';
  $('rfCat').innerHTML = `<option value="">All</option>${[...used].sort().map(c => `<option${c === RFV.cat ? ' selected' : ''}>${esc(c)}</option>`).join('')}${S.rf.some(v => !v.cat) ? `<option value="-"${RFV.cat === '-' ? ' selected' : ''}>No category</option>` : ''}`;
  $('rfCats').innerHTML = cats.map(c => `<option value="${esc(c)}">`).join('');
  $('rfPeople').innerHTML = [...new Set([...RF_TEAM.map(p => p.name), ...S.rf.flatMap(v => [v.req, v.owner]).filter(Boolean)])].map(c => `<option value="${esc(c)}">`).join('');
  const people = rfWhoSort([...RF_TEAM.map(p => p.name), ...S.rf.flatMap(v => v.who)]);
  $('rfWho').innerHTML = `<option value="">Anyone</option>${people.map(n => `<option${n === RFV.who ? ' selected' : ''}>${esc(n)}</option>`).join('')}<option value="-"${RFV.who === '-' ? ' selected' : ''}>Unassigned</option>`;
  $('rfPri').value = RFV.pri; $('rfGroup').value = RFV.group;
  renderRfStatus();
  if (S.rfState === 'missing') { el.innerHTML = '<div class="empty"><p>One-time setup: run the Rosamond tracker SQL in Supabase (it is at the end of supabase/schema.sql), then refresh.</p></div>'; return; }
  if (S.rfState === 'loading' && !S.rf.length) { el.innerHTML = '<p class="note">Loading…</p>'; return; }
  const rows = S.rf.filter(rfMatch(false));
  const groups = rfGroups(rows);
  // in Open view, done tasks are folded away at the bottom
  const doneAll = RFV.status === 'open' ? S.rf.filter(v => v.status === 'done' && rfMatch(true)(v)).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)) : [];
  let html = groups.map(([t, l]) => `<div class="grp${t === 'Overdue' ? ' over' : ''}">${t ? `<h3>${RFV.group === 'who' && t !== 'Unassigned' ? `<span class="dot" style="--c:${esc(rfPerson(t).color)}"></span>` : ''}${esc(t)} <span class="n">${l.length}</span></h3>` : ''}<ul class="rft">${l.map(rfRow).join('')}</ul></div>`).join('');
  if (!rows.length) html = `<div class="empty grp"><p>${!S.rf.length ? 'No Rosamond tasks yet. Type one above and press Enter. Set the priority and due date as you add it, or click a task later for status, category, who asked, a checklist and notes.' : RFV.q || RFV.cat || RFV.pri ? 'No tasks match these filters.' : 'Nothing here.'}</p></div>`;
  if (doneAll.length) html += `<details class="done"><summary>Done (${doneAll.length})</summary><ul class="rft">${doneAll.slice(0, 100).map(rfRow).join('')}</ul></details>`;
  const wasOpen = el.querySelector('details.done')?.open;
  el.innerHTML = html;
  if (wasOpen) el.querySelector('details.done').open = true;
}
const rfSaveView = () => cache.set('rfView', { status: RFV.status, cat: RFV.cat, who: RFV.who, pri: RFV.pri, group: RFV.group });
$('rfWho').addEventListener('change', e => { RFV.who = e.target.value; rfSaveView(); renderRf(); });
$('rfStatus').addEventListener('click', e => { const b = e.target.closest('[data-s]'); if (!b) return; RFV.status = b.dataset.s; rfSaveView(); renderRf(); });
$('rfCat').addEventListener('change', e => { RFV.cat = e.target.value; rfSaveView(); renderRf(); });
$('rfPri').addEventListener('change', e => { RFV.pri = e.target.value; rfSaveView(); renderRf(); });
$('rfGroup').addEventListener('change', e => { RFV.group = e.target.value; rfSaveView(); renderRf(); });
$('rfSearch').addEventListener('input', e => { RFV.q = e.target.value; renderRf(); });
$('rfAdd').addEventListener('submit', e => {
  e.preventDefault();
  const raw = $('rfQ').value.trim(); if (!raw) return;
  const p = rfParse(raw); if (!p.title) return;
  rfSave({ id: crypto.randomUUID(), title: p.title, status: 'todo', pri: p.pri || +$('rfQPri').value, due: p.due || $('rfQDue').value || null, cat: p.cat || $('rfQCat').value.trim(), req: '', owner: '', who: p.who.length ? p.who : ($('rfQWho').value ? [$('rfQWho').value] : []), pid: p.pid, aid: p.aid, notes: '', checks: [], created: Date.now(), updated: Date.now(), doneAt: null });
  $('rfQ').value = ''; $('rfQDue').value = ''; $('rfQPri').value = '3'; $('rfQCat').value = ''; $('rfQWho').value = ''; $('rfQ').focus();
});
$('rfList').addEventListener('change', e => {
  const c = e.target.closest('[data-act=rfcat]');
  if (c) { const v = S.rf.find(x => x.id === c.closest('.rfr').dataset.id); if (v) rfSave({ ...v, cat: c.value, updated: Date.now() }, { ...v }); return; }
  const s = e.target.closest('[data-act=rfst]'); if (!s) return;
  const v = S.rf.find(x => x.id === s.closest('.rfr').dataset.id); if (v) rfSetStatus(v, s.value);
});
$('rfList').addEventListener('click', e => {
  if (e.target.closest('select')) return;
  const li = e.target.closest('.rfr'); if (!li) return;
  const v = S.rf.find(x => x.id === li.dataset.id); if (!v) return;
  if (e.target.closest('[data-act=rfdone]')) { rfSetStatus(v, v.status === 'done' ? 'todo' : 'done'); return; }
  openRf(v.id);
});
let rfEditing = null, rfChecks = [];
function renderRfChecks() {
  $('rfChecks').innerHTML = rfChecks.map((c, i) => `<li class="${c.done ? 'ok' : ''}"><input type="checkbox" data-i="${i}"${c.done ? ' checked' : ''} aria-label="Done: ${esc(c.t)}"><span>${esc(c.t)}</span><button type="button" data-rm="${i}" aria-label="Remove step: ${esc(c.t)}">&times;</button></li>`).join('');
}
function rfOwnLabel() { $('rfOwnF').style.visibility = $('rfEdStatus').value === 'waiting' ? '' : 'hidden'; }
let rfWho = [];
function renderRfWho() {
  const names = rfWhoSort([...RF_TEAM.map(p => p.name), ...rfWho]);
  $('rfEdWho').innerHTML = names.map(n => `<label><input type="checkbox" value="${esc(n)}"${rfWho.includes(n) ? ' checked' : ''}><span style="--c:${esc(rfPerson(n).color)}">${esc(n)}</span></label>`).join('');
}
$('rfEdWho').addEventListener('change', e => { const n = e.target.value; rfWho = e.target.checked ? rfWhoSort([...rfWho, n]) : rfWho.filter(x => x !== n); });
function openRf(id) {
  const v = S.rf.find(x => x.id === id); if (!v) return; rfEditing = id;
  $('rfTitle').value = v.title; $('rfEdStatus').value = v.status; $('rfEdPri').value = String(v.pri); $('rfEdDue').value = v.due || '';
  $('rfEdCat').value = v.cat; $('rfEdReq').value = v.req; $('rfEdOwner').value = v.owner; $('rfEdPid').value = v.pid || ''; $('rfEdAid').value = v.aid || ''; $('rfEdNotes').value = v.notes;
  rfChecks = v.checks.map(c => ({ ...c })); renderRfChecks(); $('rfChkNew').value = ''; rfWho = [...v.who]; renderRfWho(); rfOwnLabel();
  const f = ms => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  $('rfEdMeta').textContent = `Added ${f(v.created)}.` + (v.doneAt ? ` Done ${f(v.doneAt)}.` : v.updated - v.created > 6e4 ? ` Last changed ${f(v.updated)}.` : '');
  $('rfOv').classList.add('open'); setTimeout(() => $('rfTitle').focus(), 0);
}
function closeRf() { $('rfOv').classList.remove('open'); rfEditing = null; }
function rfAddCheck() { const t = $('rfChkNew').value.trim(); if (!t) return; rfChecks.push({ id: crypto.randomUUID(), t, done: false }); $('rfChkNew').value = ''; renderRfChecks(); $('rfChkNew').focus(); }
$('rfEdStatus').addEventListener('change', rfOwnLabel);
$('rfChkAdd').addEventListener('click', rfAddCheck);
$('rfChkNew').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); rfAddCheck(); } });
$('rfChecks').addEventListener('change', e => { const i = e.target.dataset.i; if (i != null) { rfChecks[i].done = e.target.checked; renderRfChecks(); } });
$('rfChecks').addEventListener('click', e => { const i = e.target.closest('[data-rm]')?.dataset.rm; if (i != null) { rfChecks.splice(+i, 1); renderRfChecks(); } });
$('rfCancel').addEventListener('click', closeRf);
$('rfDel').addEventListener('click', () => { const id = rfEditing; closeRf(); rfDelete(id); });
$('rfEdForm').addEventListener('submit', e => {
  e.preventDefault();
  const v = S.rf.find(x => x.id === rfEditing); if (!v) return;
  if ($('rfChkNew').value.trim()) rfAddCheck(); // a typed step that wasn't added yet
  const status = $('rfEdStatus').value;
  const next = { ...v, title: $('rfTitle').value.trim() || v.title, status, pri: +$('rfEdPri').value, due: $('rfEdDue').value || null, cat: $('rfEdCat').value.trim(), req: $('rfEdReq').value.trim(), owner: status === 'waiting' ? $('rfEdOwner').value.trim() : v.owner, who: rfWho, pid: $('rfEdPid').value.trim(), aid: $('rfEdAid').value.trim(), notes: $('rfEdNotes').value.trim(), checks: rfChecks, updated: Date.now(), doneAt: status === 'done' ? (v.doneAt || Date.now()) : null };
  closeRf(); rfSave(next, { ...v });
});

/* ---------- Rosamond export (PDF report or Excel) ---------- */
const RX = Object.assign({ fmt: 'pdf', title: 'Open Items', by: 'Brian Nelson, N6 Consulting', recent: true, checks: false, notes: false }, cache.get('rfExport') || {});
const rxFilterText = () => {
  const st = { open: 'open', todo: 'not started', doing: 'in progress', waiting: 'waiting', done: 'done', all: 'all' }[RFV.status];
  const bits = [RFV.who ? (RFV.who === '-' ? 'unassigned' : 'assigned to ' + RFV.who) : '', RFV.cat ? (RFV.cat === '-' ? 'no category' : RFV.cat) : '', RFV.pri ? RF_PRI[RFV.pri].toLowerCase() + (RFV.pri === '1' ? '' : ' and up') + ' priority' : '', RFV.q ? `matching "${RFV.q}"` : ''].filter(Boolean);
  return { st, bits };
};
function rxRows() { return S.rf.filter(rfMatch(false)); }
function rxRecentRows() {
  const cut = Date.now() - 30 * 864e5;
  return S.rf.filter(v => v.status === 'done' && v.doneAt && v.doneAt >= cut && rfMatch(true)(v)).sort((a, b) => b.doneAt - a.doneAt);
}
function openExport() {
  $('rxTitle').value = RX.title; $('rxBy').value = RX.by; $('rxRecent').checked = RX.recent; $('rxChecks').checked = RX.checks; $('rxNotes').checked = RX.notes;
  for (const r of document.querySelectorAll('input[name=rxFmt]')) r.checked = r.value === RX.fmt;
  $('rxRecentL').hidden = RFV.status !== 'open';
  const n = rxRows().length, { st, bits } = rxFilterText();
  const grp = { status: 'status', priority: 'priority', due: 'due date', category: 'category', who: 'person', none: '' }[RFV.group];
  $('rxWhat').innerHTML = `Includes the <b>${n}</b> ${st === 'all' ? '' : esc(st) + ' '}${n === 1 ? 'task' : 'tasks'}${bits.length ? ' (' + esc(bits.join(', ')) + ')' : ''} shown on screen${grp ? `, grouped by ${grp}` : ''}. Change the filters on the page first to export something different.`;
  rxHint(); $('rxOv').classList.add('open');
}
function rxHint() {
  const pdf = document.querySelector('input[name=rxFmt]:checked').value === 'pdf';
  $('rxHint').textContent = pdf ? 'A print window opens. Set the destination to "Save as PDF". Turning off "Headers and footers" under More settings gives a cleaner page.' : 'Downloads an .xlsx file with a filter row, frozen headings and one row per task.';
  $('rxGo').textContent = pdf ? 'Create PDF' : 'Download Excel';
}
function rxItem(v) {
  const me = /^(me|myself|brian)$/i.test(v.owner || '');
  const ok = v.checks.filter(c => c.done).length;
  return { title: v.title, pri: v.pri, priLabel: RF_PRI[v.pri], id: v.id, who: v.who, status: v.status, statusLabel: v.status === 'waiting' && v.owner && !me ? `Waiting on ${v.owner}` : RF_STATUS[v.status], cat: v.cat, due: v.due, late: v.status !== 'done' && !!v.due && v.due < todayK(), pid: v.pid || '', aid: v.aid || '', req: v.req, checks: v.checks, checkN: v.checks.length, checkOk: ok, notes: v.notes, done: v.status === 'done', doneAt: v.doneAt ? keyOf(new Date(v.doneAt)) : '' };
}
function rxReport() {
  const rows = rxRows(), recent = RFV.status === 'open' && RX.recent ? rxRecentRows() : [];
  const groups = rfGroups(rows).map(([n, l]) => [n === 'Waiting on someone' ? 'Waiting' : n, l.map(rxItem)]);
  const open = rows.filter(v => v.status !== 'done'), tk = todayK(), wk = keyOf(addDays(todayD(), 7));
  const asOfLong = 'As of ' + new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  const stats = [[open.length, 'Open'], [open.filter(v => v.pri === 1).length, 'Urgent', true], [open.filter(v => v.due && v.due < tk).length, 'Past due', true], [open.filter(v => v.due && v.due >= tk && v.due <= wk).length, 'Due in the next 7 days'], [open.filter(v => v.status === 'doing').length, 'In progress'], [open.filter(v => v.status === 'waiting').length, 'Waiting'], [recent.length + rows.filter(v => v.status === 'done').length, 'Completed' + (recent.length ? ' (30 days)' : '')]].filter(([n], i) => i === 0 || n > 0);
  const people = rfWhoSort(open.flatMap(v => v.who)).map(n => [n, open.filter(v => v.who.includes(n)).length, rfPerson(n).color]);
  const unassigned = open.filter(v => !v.who.length).length;
  const client = 'Rosamond Financial Group', reportName = RX.title || 'Open Items';
  return { client, reportName, title: client, subtitle: [reportName, asOfLong, RX.by ? 'Prepared by ' + RX.by : ''].filter(Boolean).join(' · '), summary: stats.map(([n, l]) => `${n} ${l.toLowerCase()}`).join(' · '), asOfLong, preparedBy: RX.by, stats, people, unassigned, byPerson: RFV.group === 'who', colorOf: Object.fromEntries(RF_TEAM.map(p => [p.name, p.color])), groups, recent: recent.map(rxItem), opts: { checks: RX.checks, notes: RX.notes } };
}
const rxFileName = ext => `Rosamond Financial Group - ${(RX.title || 'Open Items').replace(/[\\/:*?"<>|]+/g, '-')} - ${todayK()}.${ext}`;
$('rfExport').addEventListener('click', openExport);
for (const r of document.querySelectorAll('input[name=rxFmt]')) r.addEventListener('change', rxHint);
$('rxCancel').addEventListener('click', () => $('rxOv').classList.remove('open'));
$('rxForm').addEventListener('submit', async e => {
  e.preventDefault();
  Object.assign(RX, { fmt: document.querySelector('input[name=rxFmt]:checked').value, title: $('rxTitle').value.trim() || 'Open Items', by: $('rxBy').value.trim(), recent: $('rxRecent').checked, checks: $('rxChecks').checked, notes: $('rxNotes').checked });
  cache.set('rfExport', RX);
  let mod;
  try { mod = await import('/rfexport.js'); } catch { banner('The export could not load. Check your connection and try again.'); return; }
  const rep = rxReport();
  $('rxOv').classList.remove('open');
  if (RX.fmt === 'xlsx') {
    const a = document.createElement('a'); a.href = URL.createObjectURL(mod.xlsx(rep)); a.download = rxFileName('xlsx');
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('Excel file downloaded.');
    return;
  }
  $('rfPrint').innerHTML = mod.reportHtml(rep);
  const old = document.title; document.title = rxFileName('pdf').replace(/\.pdf$/, ''); // becomes the PDF's file name
  const done = () => { document.title = old; $('rfPrint').innerHTML = ''; window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done);
  setTimeout(() => window.print(), 50);
});

/* ---------- Health: weight, goal weights, blood pressure ---------- */
S.hw = []; S.hb = []; S.hlState = 'loading';
const HL = Object.assign({ range: 90 }, cache.get('hlView') || {});
const hlPrefs = () => (S.prefs && S.prefs.health) || {};
const hwFromRow = r => ({ id: r.id, day: r.day, lbs: +r.lbs, note: r.note || '' });
const hbFromRow = r => ({ id: r.id, at: Date.parse(r.taken_at), sys: +r.systolic, dia: +r.diastolic, pulse: r.pulse == null ? null : +r.pulse, note: r.note || '' });
const hlMissing = e => /health_|PGRST205|42P01|schema cache|does not exist/i.test(e.message + ' ' + e.code);
async function loadHealth() {
  const [w, b] = await Promise.all([sb.from('health_weights').select('*').order('day'), sb.from('health_bp').select('*').order('taken_at')]);
  if (w.error || b.error) { S.hlState = hlMissing(w.error || b.error) ? 'missing' : 'error'; renderHealth(); return; }
  S.hw = w.data.map(hwFromRow); S.hb = b.data.map(hbFromRow); S.hlState = 'ready';
  cache.set('hw', S.hw); cache.set('hb', S.hb); renderHealth();
}
function hlChanged() { S.hw.sort((a, b) => a.day.localeCompare(b.day)); S.hb.sort((a, b) => a.at - b.at); cache.set('hw', S.hw); cache.set('hb', S.hb); renderHealth(); }
function hlFail(error, undo) { undo(); hlChanged(); banner(hlMissing(error) ? 'The health tracker needs its one-time Supabase setup (see the setup notes).' : 'Could not save: ' + error.message); }

// AHA categories; when the two numbers fall in different categories, the higher one counts
function bpCat(s, d) {
  if (s > 180 || d > 120) return { k: 5, t: 'Very high' };
  if (s >= 140 || d >= 90) return { k: 4, t: 'Stage 2' };
  if (s >= 130 || d >= 80) return { k: 3, t: 'Stage 1' };
  if (s >= 120) return { k: 2, t: 'Elevated' };
  return { k: 1, t: 'Normal' };
}
const f1 = n => (Math.round(n * 10) / 10).toFixed(1);
const sgn = n => (n > 0 ? '+' : n < 0 ? '−' : '±') + f1(Math.abs(n));
const shortDate = k => { const d = fromKey(k); return `${MO[d.getMonth()]} ${d.getDate()}` + (d.getFullYear() !== todayD().getFullYear() ? `, ${d.getFullYear()}` : ''); };
const timeLabel = ms => { const d = new Date(ms); return `${MO[d.getMonth()]} ${d.getDate()}, ` + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }); };
const localDT = d => `${keyOf(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
// trailing 7-day average for each weigh-in
function hwAvg(list) {
  return list.map((v, i) => { const from = keyOf(addDays(fromKey(v.day), -6)); let n = 0, t = 0; for (let j = i; j >= 0 && list[j].day >= from; j--) { n++; t += list[j].lbs; } return t / n; });
}
// pounds per week from a straight-line fit over the last 30 days (needs 5+ weigh-ins over a week or more)
function hwPace() {
  const from = keyOf(addDays(todayD(), -30)), pts = S.hw.filter(v => v.day >= from);
  if (pts.length < 5) return null;
  const xs = pts.map(v => (fromKey(v.day) - fromKey(pts[0].day)) / 864e5);
  if (xs[xs.length - 1] < 7) return null;
  const n = xs.length, mx = xs.reduce((a, b) => a + b) / n, my = pts.reduce((a, v) => a + v.lbs, 0) / n;
  let sxy = 0, sxx = 0; xs.forEach((x, i) => { sxy += (x - mx) * (pts[i].lbs - my); sxx += (x - mx) ** 2; });
  return sxx ? (sxy / sxx) * 7 : null;
}
function renderHealth() {
  if (!$('healthView')) return;
  $('hlSetup').hidden = S.hlState !== 'missing';
  const w = S.hw, last = w[w.length - 1], avg = hwAvg(w);
  // weight card
  if (last) {
    $('hwNow').textContent = f1(last.lbs);
    $('hwWhen').textContent = last.day === todayK() ? 'Today' : shortDate(last.day);
    const wk = w.filter(v => v.day <= keyOf(addDays(fromKey(last.day), -7))).pop();
    const bits = [`7-day average ${f1(avg[avg.length - 1])}`];
    if (wk) bits.push(`${sgn(last.lbs - wk.lbs)} vs ${shortDate(wk.day)}`);
    const pace = hwPace(); if (pace != null) bits.push(`trend ${sgn(pace)} lbs/week`);
    $('hwSub').textContent = bits.join(' · ');
  } else { $('hwNow').textContent = '--'; $('hwWhen').textContent = ''; $('hwSub').textContent = 'Log your first weigh-in below.'; }
  if (!$('hwDay').value) $('hwDay').value = todayK();
  // goals
  const goals = (hlPrefs().goals || []).slice().sort((a, b) => (a.by || '9999').localeCompare(b.by || '9999'));
  const cur = last ? avg[avg.length - 1] : null, pace = hwPace();
  $('hgList').innerHTML = goals.length ? goals.map(g => {
    const start = g.start ?? (w[0] ? w[0].lbs : null), down = start == null || g.lbs <= start;
    const reached = cur != null && (down ? cur <= g.lbs : cur >= g.lbs);
    const left = cur == null ? null : Math.abs(cur - g.lbs);
    const pct = start == null || cur == null || start === g.lbs ? 0 : Math.max(0, Math.min(1, (start - cur) / (start - g.lbs)));
    let line = cur == null ? 'Log a weigh-in to see progress.' : reached ? 'Reached. Nice work.' : `${f1(left)} lbs to go`;
    if (!reached && cur != null) {
      if (g.by) {
        const wks = (fromKey(g.by) - todayD()) / (7 * 864e5);
        line += wks > 0 ? ` · needs ${f1(left / wks)} lbs/week to hit ${shortDate(g.by)}` : ` · target date ${shortDate(g.by)} has passed`;
      }
      if (pace != null && (down ? pace < -0.05 : pace > 0.05)) { const eta = addDays(todayD(), Math.round(left / Math.abs(pace) * 7)); line += ` · at your current trend, around ${shortDate(keyOf(eta))}`; }
    }
    return `<button type="button" class="goal" data-g="${esc(g.id)}"><span class="gt"><b>${esc(f1(g.lbs))} lbs</b>${g.name ? ` <span>${esc(g.name)}</span>` : ''}${g.by ? ` <span>by ${esc(shortDate(g.by))}</span>` : ''}<span class="gp">${Math.round(pct * 100)}%</span></span><span class="bar" role="img" aria-label="${Math.round(pct * 100)} percent of the way"><i style="width:${(pct * 100).toFixed(1)}%"></i></span><span class="gl">${esc(line)}</span></button>`;
  }).join('') : '<p class="note">No goals yet. Add one to see progress and the pace you need.</p>';
  // blood pressure card
  const b = S.hb, lb = b[b.length - 1];
  if (lb) {
    const c = bpCat(lb.sys, lb.dia);
    $('hbNow').textContent = `${lb.sys}/${lb.dia}`; $('hbWhen').textContent = timeLabel(lb.at);
    $('hbCat').hidden = false; $('hbCat').textContent = c.t; $('hbCat').className = 'bpcat c' + c.k;
    const wk = b.filter(v => v.at >= Date.now() - 7 * 864e5);
    const bits = []; if (lb.pulse) bits.push(`pulse ${lb.pulse}`);
    if (wk.length > 1) { const s = Math.round(wk.reduce((a, v) => a + v.sys, 0) / wk.length), d = Math.round(wk.reduce((a, v) => a + v.dia, 0) / wk.length); bits.push(`7-day average ${s}/${d} (${wk.length} readings, ${bpCat(s, d).t.toLowerCase()})`); }
    $('hbSub').textContent = bits.join(' · ');
    $('hbWarn').hidden = c.k !== 5 || Date.now() - lb.at > 864e5;
  } else { $('hbNow').textContent = '--/--'; $('hbWhen').textContent = ''; $('hbCat').hidden = true; $('hbSub').textContent = 'Log a reading below. Pulse is optional.'; $('hbWarn').hidden = true; }
  if (!$('hbAt').value) $('hbAt').value = localDT(new Date());
  // range chips
  $('hlRange').innerHTML = [[30, '30 days'], [90, '90 days'], [365, '1 year'], [0, 'All']].map(([n, t]) => `<button class="chip" type="button" data-r="${n}" aria-pressed="${HL.range === n}">${t}</button>`).join('');
  if (!$('healthView').hidden) { drawWeight(); drawBP(); }
  // logs
  const wl = w.slice().reverse(), bl = b.slice().reverse();
  const more = (n, k) => n > HL[k] ? `<button class="lnk hlmore" type="button" data-more="${k}">Show more</button>` : '';
  HL.wMax = HL.wMax || 14; HL.bMax = HL.bMax || 14;
  $('hwLog').innerHTML = wl.length ? `<table class="hltab"><thead><tr><th>Date</th><th>Weight</th><th>Change</th><th>7-day avg</th><th><span class="vh">Actions</span></th></tr></thead><tbody>${wl.slice(0, HL.wMax).map(v => { const i = w.indexOf(v), prev = w[i - 1]; return `<tr><td>${esc(shortDate(v.day))}</td><td><b>${f1(v.lbs)}</b></td><td class="${prev && v.lbs < prev.lbs ? 'down' : ''}">${prev ? sgn(v.lbs - prev.lbs) : ''}</td><td>${f1(avg[i])}</td><td class="act"><button class="lnk" type="button" data-hw-edit="${esc(v.id)}">Edit</button><button class="lnk" type="button" data-hw-del="${esc(v.id)}">Delete</button></td></tr>`; }).join('')}</tbody></table>${more(wl.length, 'wMax')}` : '<p class="note">No weigh-ins yet.</p>';
  $('hbLog').innerHTML = bl.length ? `<table class="hltab"><thead><tr><th>When</th><th>Reading</th><th>Pulse</th><th>Category</th><th><span class="vh">Actions</span></th></tr></thead><tbody>${bl.slice(0, HL.bMax).map(v => { const c = bpCat(v.sys, v.dia); return `<tr><td>${esc(timeLabel(v.at))}</td><td><b>${v.sys}/${v.dia}</b></td><td>${v.pulse ?? ''}</td><td><span class="bpcat c${c.k}">${c.t}</span></td><td class="act"><button class="lnk" type="button" data-hb-edit="${esc(v.id)}">Edit</button><button class="lnk" type="button" data-hb-del="${esc(v.id)}">Delete</button></td></tr>`; }).join('')}</tbody></table>${more(bl.length, 'bMax')}` : '<p class="note">No readings yet.</p>';
}

/* charts: plain SVG, one y-axis each, crosshair tooltip */
const NS = 'http://www.w3.org/2000/svg';
function niceTicks(lo, hi, n = 5) {
  const span = hi - lo || 1, raw = span / n, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => span / s <= n) || 10 * mag;
  const t = []; for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) t.push(+v.toFixed(6)); return t;
}
function chartFrame(box, xs, lo, hi, opts) {
  const W = Math.max(280, box.clientWidth), H = opts.h || 260, m = { l: 44, r: opts.r || 70, t: 14, b: 28 };
  const x0 = Math.min(...xs), x1 = Math.max(...xs), xspan = x1 - x0 || 864e5;
  const X = v => m.l + (v - x0) / xspan * (W - m.l - m.r), Y = v => m.t + (hi - v) / (hi - lo) * (H - m.t - m.b);
  let g = '';
  for (const t of niceTicks(lo, hi, 5)) g += `<line class="gr" x1="${m.l}" x2="${W - m.r}" y1="${Y(t)}" y2="${Y(t)}"/><text class="ax" x="${m.l - 8}" y="${Y(t) + 4}" text-anchor="end">${t}</text>`;
  // x labels: about one per 110px
  const days = xspan / 864e5, nLab = Math.max(2, Math.floor((W - m.l - m.r) / 110));
  for (let i = 0; i <= nLab; i++) { const v = x0 + xspan * i / nLab, d = new Date(v); g += `<text class="ax" x="${X(v)}" y="${H - 8}" text-anchor="${i === 0 ? 'start' : i === nLab ? 'end' : 'middle'}">${days > 400 ? MO[d.getMonth()] + ' ' + String(d.getFullYear()).slice(2) : MO[d.getMonth()] + ' ' + d.getDate()}</text>`; }
  return { W, H, m, X, Y, g };
}
function hover(box, f, pts, label) {
  // pts: [{x, ys:[y...]}] in data units; label(i) -> lines of text
  const svg = box.querySelector('svg'), tip = box.querySelector('.tip'), cross = svg.querySelector('.cross'), dots = svg.querySelectorAll('.hd');
  const at = ev => { const r = svg.getBoundingClientRect(), px = (ev.clientX - r.left) * (f.W / r.width); let bi = 0, bd = Infinity; pts.forEach((p, i) => { const dd = Math.abs(f.X(p.x) - px); if (dd < bd) { bd = dd; bi = i; } }); return bi; };
  const show = i => {
    const p = pts[i], cx = f.X(p.x);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.style.opacity = 1;
    dots.forEach((d, k) => { if (p.ys[k] == null) { d.style.opacity = 0; return; } d.setAttribute('cx', cx); d.setAttribute('cy', f.Y(p.ys[k])); d.style.opacity = 1; });
    tip.replaceChildren(...label(i).map((t, k) => { const e = document.createElement(k ? 'div' : 'b'); e.textContent = t; return e; }));
    tip.hidden = false;
    const bw = box.clientWidth, tw = tip.offsetWidth, left = cx / f.W * bw;
    tip.style.left = Math.max(0, Math.min(bw - tw, left + (left > bw / 2 ? -tw - 12 : 12))) + 'px';
  };
  const hide = () => { tip.hidden = true; cross.style.opacity = 0; dots.forEach(d => { d.style.opacity = 0; }); };
  svg.addEventListener('pointermove', e => show(at(e)));
  svg.addEventListener('pointerleave', hide);
  let ki = pts.length - 1;
  svg.addEventListener('focus', () => show(ki)); svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); ki = Math.max(0, Math.min(pts.length - 1, ki + (e.key === 'ArrowLeft' ? -1 : 1))); show(ki); } });
}
const hlFrom = () => HL.range ? addDays(todayD(), -HL.range + 1).getTime() : -Infinity;
function drawWeight() {
  const box = $('hcW'), all = S.hw, avgAll = hwAvg(all), from = hlFrom();
  const idx = all.map((v, i) => i).filter(i => fromKey(all[i].day).getTime() >= from);
  const goals = hlPrefs().goals || [];
  $('hcwLeg').innerHTML = idx.length ? '<span><i class="lg dot s1"></i>Daily weigh-in</span><span><i class="lg line s1"></i>7-day average</span>' + (goals.length ? '<span><i class="lg dash"></i>Goal</span>' : '') : '';
  if (idx.length < 2) { box.innerHTML = `<p class="note chartempty">${all.length ? 'Not enough weigh-ins in this range for a chart yet. Pick a longer range or keep logging.' : 'Your weight trend will show here after a couple of weigh-ins.'}</p>`; return; }
  const pts = idx.map(i => ({ x: fromKey(all[i].day).getTime(), lbs: all[i].lbs, avg: avgAll[i], day: all[i].day }));
  let lo = Math.min(...pts.map(p => p.lbs)), hi = Math.max(...pts.map(p => p.lbs));
  const near = goals.filter(g => g.lbs > lo - 25 && g.lbs < hi + 25); // keep far-off goals from flattening the line
  for (const g of near) { lo = Math.min(lo, g.lbs); hi = Math.max(hi, g.lbs); }
  const pad = Math.max(1, (hi - lo) * 0.12); lo = Math.floor(lo - pad); hi = Math.ceil(hi + pad);
  const f = chartFrame(box, pts.map(p => p.x), lo, hi, {});
  let s = f.g;
  for (const g of near) s += `<line class="goalln" x1="${f.m.l}" x2="${f.W - f.m.r}" y1="${f.Y(g.lbs)}" y2="${f.Y(g.lbs)}"/><text class="lab" x="${f.W - f.m.r + 6}" y="${f.Y(g.lbs) + 4}">Goal ${f1(g.lbs)}</text>`;
  const far = goals.filter(g => !near.includes(g)); if (far.length) s += `<text class="ax" x="${f.W - f.m.r + 6}" y="${f.Y(lo) - 4}">Goal ${f1(far[0].lbs)} ${far[0].lbs < lo ? '↓' : '↑'}</text>`;
  const r = pts.length > 120 ? 2 : 3.5;
  for (const p of pts) s += `<circle class="wdot" cx="${f.X(p.x)}" cy="${f.Y(p.lbs)}" r="${r}"/>`;
  s += `<path class="ln s1" d="${pts.map((p, i) => (i ? 'L' : 'M') + f.X(p.x).toFixed(1) + ' ' + f.Y(p.avg).toFixed(1)).join('')}"/>`;
  const lp = pts[pts.length - 1];
  const goalY = near.map(g => f.Y(g.lbs)); let ly = f.Y(lp.avg) + 4; if (goalY.some(y => Math.abs(y + 4 - ly) < 14)) ly += ly > f.H / 2 ? -14 : 14;
  s += `<text class="lab strong" x="${f.X(lp.x) + 8}" y="${ly}">${f1(lp.avg)}</text>`;
  s += `<line class="cross" x1="0" x2="0" y1="${f.m.t}" y2="${f.H - f.m.b}"/><circle class="hd s1f" r="5"/><circle class="hd s1f" r="4"/>`;
  box.innerHTML = `<svg viewBox="0 0 ${f.W} ${f.H}" width="100%" height="${f.H}" tabindex="0" role="img" aria-label="Weight chart, ${pts.length} weigh-ins from ${shortDate(pts[0].day)} to ${shortDate(lp.day)}, latest 7-day average ${f1(lp.avg)} pounds. Use the arrow keys to read values. The weight log below lists every entry.">${s}</svg><div class="tip" hidden></div>`;
  hover(box, f, pts.map(p => ({ x: p.x, ys: [p.lbs, p.avg] })), i => [shortDate(pts[i].day), `Weight ${f1(pts[i].lbs)} lbs`, `7-day average ${f1(pts[i].avg)}`]);
}
function drawBP() {
  const box = $('hcB'), from = hlFrom(), pts = S.hb.filter(v => v.at >= from);
  $('hcbLeg').innerHTML = pts.length ? '<span><i class="lg line s1"></i>Systolic (top)</span><span><i class="lg line s2"></i>Diastolic (bottom)</span><span><i class="lg dash"></i>130/80, stage 1 starts</span>' : '';
  if (pts.length < 2) { box.innerHTML = `<p class="note chartempty">${S.hb.length ? 'Not enough readings in this range for a chart yet.' : 'Your blood pressure trend will show here after a couple of readings.'}</p>`; return; }
  let lo = Math.min(...pts.map(p => p.dia), 80), hi = Math.max(...pts.map(p => p.sys), 130);
  lo = Math.floor((lo - 8) / 10) * 10; hi = Math.ceil((hi + 8) / 10) * 10;
  const f = chartFrame(box, pts.map(p => p.at), lo, hi, { r: 56 });
  let s = f.g;
  for (const v of [130, 80]) s += `<line class="goalln" x1="${f.m.l}" x2="${f.W - f.m.r}" y1="${f.Y(v)}" y2="${f.Y(v)}"/>`;
  const line = (k, cls) => `<path class="ln ${cls}" d="${pts.map((p, i) => (i ? 'L' : 'M') + f.X(p.at).toFixed(1) + ' ' + f.Y(p[k]).toFixed(1)).join('')}"/>` + (pts.length <= 60 ? pts.map(p => `<circle class="pt ${cls}f" cx="${f.X(p.at)}" cy="${f.Y(p[k])}" r="4"/>`).join('') : '');
  s += line('sys', 's1') + line('dia', 's2');
  const lp = pts[pts.length - 1];
  s += `<text class="lab strong" x="${f.X(lp.at) + 8}" y="${f.Y(lp.sys) + 4}">${lp.sys}</text><text class="lab strong" x="${f.X(lp.at) + 8}" y="${f.Y(lp.dia) + 4}">${lp.dia}</text>`;
  s += `<line class="cross" x1="0" x2="0" y1="${f.m.t}" y2="${f.H - f.m.b}"/><circle class="hd s1f" r="5"/><circle class="hd s2f" r="5"/>`;
  box.innerHTML = `<svg viewBox="0 0 ${f.W} ${f.H}" width="100%" height="${f.H}" tabindex="0" role="img" aria-label="Blood pressure chart, ${pts.length} readings, latest ${lp.sys} over ${lp.dia}. Use the arrow keys to read values. The blood pressure log below lists every reading.">${s}</svg><div class="tip" hidden></div>`;
  hover(box, f, pts.map(p => ({ x: p.at, ys: [p.sys, p.dia] })), i => { const p = pts[i]; return [timeLabel(p.at), `${p.sys}/${p.dia} mmHg · ${bpCat(p.sys, p.dia).t}`, ...(p.pulse ? [`Pulse ${p.pulse}`] : [])]; });
}

/* entry and editing */
let hbEditing = null;
$('hwForm').addEventListener('submit', e => {
  e.preventDefault();
  const day = $('hwDay').value || todayK(), lbs = Math.round(+$('hwLbs').value * 10) / 10;
  if (!(lbs > 0 && lbs < 1500)) return;
  const old = S.hw.find(v => v.day === day), v = { id: old ? old.id : crypto.randomUUID(), day, lbs, note: old ? old.note : '' };
  S.hw = S.hw.filter(x => x.day !== day).concat(v); hlChanged();
  sb.from('health_weights').upsert({ id: v.id, day, lbs, note: v.note }).then(({ error }) => { if (error) hlFail(error, () => { S.hw = S.hw.filter(x => x.id !== v.id).concat(old ? [old] : []); }); });
  toast(old ? `Updated ${shortDate(day)} to ${f1(lbs)} lbs.` : `Saved ${f1(lbs)} lbs for ${shortDate(day)}.`, old ? () => { S.hw = S.hw.filter(x => x.id !== v.id).concat(old); hlChanged(); sb.from('health_weights').upsert({ id: old.id, day: old.day, lbs: old.lbs, note: old.note }).then(() => {}); } : () => hwDelete(v.id, true));
  $('hwLbs').value = ''; $('hwDay').value = todayK(); $('hwGo').textContent = 'Save';
});
function hwDelete(id, quiet) {
  const v = S.hw.find(x => x.id === id); if (!v) return;
  S.hw = S.hw.filter(x => x.id !== id); hlChanged();
  sb.from('health_weights').delete().eq('id', id).then(({ error }) => { if (error) hlFail(error, () => { S.hw.push(v); }); });
  if (!quiet) toast(`Deleted ${shortDate(v.day)} weigh-in.`, () => { S.hw.push(v); hlChanged(); sb.from('health_weights').upsert({ id: v.id, day: v.day, lbs: v.lbs, note: v.note }).then(() => {}); });
}
$('hbForm').addEventListener('submit', e => {
  e.preventDefault();
  const sys = Math.round(+$('hbSys').value), dia = Math.round(+$('hbDia').value), pulse = $('hbPulse').value ? Math.round(+$('hbPulse').value) : null;
  if (!(sys >= 40 && sys <= 300 && dia >= 20 && dia <= 200) || (pulse != null && !(pulse >= 20 && pulse <= 250))) { banner('Check the numbers: top 40 to 300, bottom 20 to 200, pulse 20 to 250.'); return; }
  if (dia >= sys) { banner('The top number (systolic) should be higher than the bottom number (diastolic).'); return; }
  const at = $('hbAt').value ? new Date($('hbAt').value).getTime() : Date.now();
  const old = hbEditing ? S.hb.find(x => x.id === hbEditing) : null;
  const v = { id: old ? old.id : crypto.randomUUID(), at, sys, dia, pulse, note: old ? old.note : '' };
  S.hb = S.hb.filter(x => x.id !== v.id).concat(v); hlChanged();
  sb.from('health_bp').upsert({ id: v.id, taken_at: new Date(at).toISOString(), systolic: sys, diastolic: dia, pulse, note: v.note }).then(({ error }) => { if (error) hlFail(error, () => { S.hb = S.hb.filter(x => x.id !== v.id).concat(old ? [old] : []); }); });
  toast(`${old ? 'Updated' : 'Saved'} ${sys}/${dia}.`);
  hbEditing = null; $('hbSys').value = ''; $('hbDia').value = ''; $('hbPulse').value = ''; $('hbAt').value = localDT(new Date()); $('hbGo').textContent = 'Save';
});
function hbDelete(id) {
  const v = S.hb.find(x => x.id === id); if (!v) return;
  S.hb = S.hb.filter(x => x.id !== id); hlChanged();
  const row = { id: v.id, taken_at: new Date(v.at).toISOString(), systolic: v.sys, diastolic: v.dia, pulse: v.pulse, note: v.note };
  sb.from('health_bp').delete().eq('id', id).then(({ error }) => { if (error) hlFail(error, () => { S.hb.push(v); }); });
  toast(`Deleted ${v.sys}/${v.dia} reading.`, () => { S.hb.push(v); hlChanged(); sb.from('health_bp').upsert(row).then(() => {}); });
}
$('healthView').addEventListener('click', e => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.dataset.r != null) { HL.range = +t.dataset.r; cache.set('hlView', { range: HL.range }); renderHealth(); return; }
  if (t.dataset.more) { HL[t.dataset.more] += 30; renderHealth(); return; }
  if (t.dataset.hwEdit) { const v = S.hw.find(x => x.id === t.dataset.hwEdit); if (v) { $('hwDay').value = v.day; $('hwLbs').value = v.lbs; $('hwGo').textContent = 'Update'; $('hwLbs').focus(); $('hwForm').scrollIntoView({ block: 'center', behavior: 'smooth' }); } return; }
  if (t.dataset.hwDel) { hwDelete(t.dataset.hwDel); return; }
  if (t.dataset.hbEdit) { const v = S.hb.find(x => x.id === t.dataset.hbEdit); if (v) { hbEditing = v.id; $('hbAt').value = localDT(new Date(v.at)); $('hbSys').value = v.sys; $('hbDia').value = v.dia; $('hbPulse').value = v.pulse ?? ''; $('hbGo').textContent = 'Update'; $('hbSys').focus(); $('hbForm').scrollIntoView({ block: 'center', behavior: 'smooth' }); } return; }
  if (t.dataset.hbDel) { hbDelete(t.dataset.hbDel); return; }
  if (t.dataset.g) { openGoal(t.dataset.g); return; }
});

/* goals live in settings.prefs.health.goals */
let hgEditing = null;
async function saveHealthPrefs(goals) {
  S.prefs = { ...(S.prefs || {}), health: { ...hlPrefs(), goals } }; cache.set('prefs', S.prefs); renderHealth();
  if (S.prefsCol === false || !S.session) { banner('Goal saved on this device only. Run the one-time Supabase update for settings to keep it everywhere.'); return; }
  const { error } = await sb.from('settings').upsert({ user_id: S.session.user.id, prefs: S.prefs, updated_at: new Date().toISOString() });
  if (error) banner('Could not save the goal: ' + error.message);
}
function openGoal(id) {
  const g = (hlPrefs().goals || []).find(x => x.id === id); hgEditing = g ? g.id : null;
  const last = S.hw[S.hw.length - 1];
  $('hgLbs').value = g ? g.lbs : ''; $('hgBy').value = g ? g.by || '' : ''; $('hgName').value = g ? g.name || '' : '';
  $('hgStart').value = g ? (g.start ?? '') : last ? last.lbs : ''; $('hgDel').hidden = !g;
  $('hgOv').classList.add('open'); setTimeout(() => $('hgLbs').focus(), 0);
}
const closeGoal = () => { $('hgOv').classList.remove('open'); hgEditing = null; };
$('hgAdd').addEventListener('click', () => openGoal(null));
$('hgCancel').addEventListener('click', closeGoal);
$('hgDel').addEventListener('click', () => { const id = hgEditing, list = hlPrefs().goals || [], g = list.find(x => x.id === id); closeGoal(); saveHealthPrefs(list.filter(x => x.id !== id)); toast('Goal deleted.', () => saveHealthPrefs([...(hlPrefs().goals || []), g])); });
$('hgForm').addEventListener('submit', e => {
  e.preventDefault();
  const lbs = Math.round(+$('hgLbs').value * 10) / 10; if (!(lbs > 0)) return;
  const st = $('hgStart').value ? Math.round(+$('hgStart').value * 10) / 10 : null;
  const g = { id: hgEditing || crypto.randomUUID(), lbs, by: $('hgBy').value || null, name: $('hgName').value.trim(), start: st, set: todayK() };
  const list = (hlPrefs().goals || []).filter(x => x.id !== g.id).concat(g);
  closeGoal(); saveHealthPrefs(list);
});
let hlResizeT; window.addEventListener('resize', () => { clearTimeout(hlResizeT); hlResizeT = setTimeout(() => { if (!$('healthView').hidden) { drawWeight(); drawBP(); } }, 150); });

/* ---------- boot ---------- */
let started = false;
async function start(session) {
  S.session = session;
  if (!session) { $('app').hidden = true; $('login').hidden = false; return; }
  $('login').hidden = true; $('app').hidden = false;
  if (started) return; started = true;
  S.tasks = cache.get('tasks') || []; if (S.tasks.length) S.tasksState = 'cached';
  S.areas = cache.get('areas') || DEFAULT_AREAS;
  S.inboxes = cache.get('inboxes') || null;
  { const pc = (cache.get('prefs') || {}).personalColor; if (/^#[0-9a-f]{6}$/i.test(pc || '')) PERSONAL.color = pc; }
  S.sel = new Set(cache.get('todoFilter') || []);
  S.cals = cache.get('cals') || [];
  S.pev = cache.get('pev') || [];
  const ev = cache.get('events'); if (ev && ev.day === todayK()) { S.remote = ev.events; S.calAt = ev.at; S.calState = 'ready'; }
  rebuildEvents();
  renderAll();
  route();
  S.prayers = cache.get('prayers') || []; if (S.prayers.length) S.prState = 'cached';
  // older saved copies may lack newer fields; fill them in so the page never stalls on them
  S.rf = (cache.get('rf') || []).filter(v => v && v.id).map(v => ({ status: 'todo', pri: 3, cat: '', req: '', owner: '', notes: '', pid: '', aid: '', ...v, who: Array.isArray(v.who) ? v.who : [], checks: Array.isArray(v.checks) ? v.checks : [] }));
  if (S.rf.length) S.rfState = 'cached';
  try { renderRf(); } catch (e) { console.error(e); S.rf = []; cache.set('rf', []); }
  S.hw = (cache.get('hw') || []).filter(v => v && v.day && v.lbs > 0); S.hb = (cache.get('hb') || []).filter(v => v && v.at && v.sys);
  if (S.hw.length || S.hb.length) S.hlState = 'cached';
  renderHeader();
  loadVotd();
  await Promise.all([loadSettings(), loadTasks(), loadPersonal(), loadPrayers(), loadRf(), loadHealth()]);
  rebuildEvents();
  renderAll();
  if (!$('calView').hidden) cvLoad();
  refreshCalendars();
  sb.channel('tasks-live').on('postgres_changes', { event: '*', schema: 'public', table: 'tasks' }, p => {
    if (p.eventType === 'DELETE') S.tasks = S.tasks.filter(t => t.id !== p.old.id);
    else upsertLocal(fromRow(p.new));
    changed();
  }).on('postgres_changes', { event: '*', schema: 'public', table: 'prayers' }, p => {
    if (p.eventType === 'DELETE') S.prayers = S.prayers.filter(v => v.id !== p.old.id);
    else { const v = prFromRow(p.new), i = S.prayers.findIndex(x => x.id === v.id); if (i >= 0) S.prayers[i] = { ...v, prevLast: S.prayers[i].prevLast }; else S.prayers.push(v); }
    cache.set('prayers', S.prayers); renderPrayers();
  }).on('postgres_changes', { event: '*', schema: 'public', table: 'health_weights' }, p => {
    S.hw = S.hw.filter(v => v.id !== (p.old && p.old.id) && v.id !== (p.new && p.new.id));
    if (p.eventType !== 'DELETE') { S.hw = S.hw.filter(v => v.day !== p.new.day); S.hw.push(hwFromRow(p.new)); }
    hlChanged();
  }).on('postgres_changes', { event: '*', schema: 'public', table: 'health_bp' }, p => {
    S.hb = S.hb.filter(v => v.id !== (p.old && p.old.id) && v.id !== (p.new && p.new.id));
    if (p.eventType !== 'DELETE') S.hb.push(hbFromRow(p.new));
    hlChanged();
  }).on('postgres_changes', { event: '*', schema: 'public', table: 'client_tasks' }, p => {
    if (p.eventType === 'DELETE') S.rf = S.rf.filter(v => v.id !== p.old.id);
    else if (p.new.client === RF_CLIENT) { const v = rfFromRow(p.new), i = S.rf.findIndex(x => x.id === v.id); if (i >= 0) S.rf[i] = v; else S.rf.push(v); }
    rfChanged();
  }).on('postgres_changes', { event: '*', schema: 'public', table: 'personal_events' }, p => {
    if (p.eventType === 'DELETE') S.pev = S.pev.filter(v => v.id !== p.old.id);
    else { const v = pevFromRow(p.new), i = S.pev.findIndex(x => x.id === v.id); if (i >= 0) S.pev[i] = v; else S.pev.push(v); }
    personalChanged();
  }).subscribe();
  setInterval(() => { renderHeader(); renderAgenda(); renderCal(); if (!$('rfgView').hidden && !document.querySelector('#rfgView select:focus')) renderRf(); }, 60000);
  setInterval(() => refreshCalendars(), 15 * 60000);
  let lastDay = todayK();
  setInterval(() => { if (todayK() !== lastDay) { lastDay = todayK(); refreshCalendars(); loadVotd(); } }, 60000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { loadTasks(); loadPrayers(); loadRf(); loadHealth(); loadPersonal().then(personalChanged); if (Date.now() - (S.calAt || 0) > 5 * 60000) refreshCalendars(); } });
}

(async () => {
  try {
    let cfg;
    try {
      const r = await fetch('/api/config');
      cfg = await r.json();
      if (!r.ok) throw new Error(cfg.error || 'Config missing');
      cache.set('cfg', cfg);
    } catch (e) {
      cfg = cache.get('cfg'); // offline: reuse the last settings so cached to-dos and calendar still show
      if (!cfg) throw e;
    }
    sb = createClient(cfg.url, cfg.anonKey, { auth: { persistSession: true, autoRefreshToken: true } });
  } catch (e) {
    document.body.innerHTML = `<div class="login"><div><span class="tab">Day book</span><h1>Setup needed</h1><p>${esc(e.message)}</p></div></div>`;
    return;
  }
  const { data } = await sb.auth.getSession();
  start(data.session);
  sb.auth.onAuthStateChange((_ev, session) => start(session));
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
