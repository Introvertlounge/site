/**
 * Выручка Интроверт — прокси между закрытой страницей выручки и Saby.
 * Ключи Saby и PIN-коды хранятся ТОЛЬКО в «Свойствах скрипта» (Project Settings → Script properties):
 *   APP_CLIENT_ID  — ID подключения «Выручка Интро»
 *   APP_SECRET     — защищённый ключ
 *   SECRET_KEY     — сервисный ключ
 *   PINS           — PIN-коды через запятую, например 123456,654321 (Владимир, Ксения)
 *   POINT_ID       — 317 (точка «Интроверт»)
 * Развернуть: Deploy → New deployment → Web app → Execute as: Me, Who has access: Anyone.
 */
const TZ = 'Asia/Yekaterinburg';
const AUTH_URL = 'https://online.sbis.ru/oauth/service/';
const API = 'https://api.sbis.ru';
const RPC = 'https://online.sbis.ru/service/';
const MAX_FAILS = 30;          // неверных PIN за 10 минут → временный блок
const SNAP_SEC = 30;           // кэш итогов, чтобы не долбить Saby

// PIN приходит в теле POST (text/plain JSON), чтобы не светиться в адресах и логах
function doPost(e) {
  let p = {};
  try { p = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (x) {}
  return handle(p);
}
function doGet() { return out({ ok: false, err: 'pin' }); }
function handle(p) {
  const props = PropertiesService.getScriptProperties();
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('fails') || 0);
  if (fails >= MAX_FAILS) return out({ ok: false, err: 'locked' });
  const pins = String(props.getProperty('PINS') || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!p.pin || pins.indexOf(String(p.pin)) < 0) {
    cache.put('fails', String(fails + 1), 600);
    return out({ ok: false, err: 'pin' });
  }
  try {
    const back = Math.max(0, Math.min(60, Math.floor(Number(p.back) || 0)));
    const key = 'snap' + back;
    const hit = cache.get(key);
    if (hit) return ContentService.createTextOutput(hit).setMimeType(ContentService.MimeType.JSON);
    const res = JSON.stringify(build(props, back));
    cache.put(key, res, back ? 600 : SNAP_SEC);
    return ContentService.createTextOutput(res).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return out({ ok: false, err: 'saby', msg: String(err && err.message || err).slice(0, 200) });
  }
}
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

/* ---------- авторизация ---------- */
function auth(props, force) {
  const cache = CacheService.getScriptCache();
  if (!force) { const t = cache.get('tok'), s = cache.get('sid'); if (t) return { token: t, sid: s }; }
  const r = UrlFetchApp.fetch(AUTH_URL, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ app_client_id: props.getProperty('APP_CLIENT_ID'), app_secret: props.getProperty('APP_SECRET'), secret_key: props.getProperty('SECRET_KEY') })
  });
  if (r.getResponseCode() !== 200) throw new Error('Saby auth ' + r.getResponseCode());
  const j = JSON.parse(r.getContentText());
  cache.put('tok', j.token, 1200); cache.put('sid', j.sid || '', 1200);
  return { token: j.token, sid: j.sid };
}
function call(props, fn) {
  let a = auth(props, false), r = fn(a);
  if (r.getResponseCode() === 401 || r.getResponseCode() === 403) { a = auth(props, true); r = fn(a); }
  if (r.getResponseCode() !== 200) throw new Error('Saby ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 120));
  return JSON.parse(r.getContentText());
}

/* ---------- даты ---------- */
const fmt = (d, f) => Utilities.formatDate(d, TZ, f);
const parse = s => s ? new Date(String(s).slice(0, 19).replace(' ', 'T') + '+05:00') : null;
const hm = s => s ? String(s).slice(11, 16) : '';

/* ---------- закрытые продажи (официальный API) ---------- */
function sales(props, from, to) {
  const point = props.getProperty('POINT_ID') || '317';
  let all = [], page = 0;
  while (page < 20) {
    const url = API + '/retail/order/list?pointId=' + point + '&fromDateTime=' + encodeURIComponent(fmt(from, 'yyyy-MM-dd HH:mm:ss')) +
      (to ? '&toDateTime=' + encodeURIComponent(fmt(to, 'yyyy-MM-dd HH:mm:ss')) : '') + '&pageSize=100&needDiscountInfo=true&page=' + page;
    const j = call(props, a => UrlFetchApp.fetch(url, { headers: { 'X-SBISAccessToken': a.token }, muteHttpExceptions: true }));
    const o = j.orders || [];
    all = all.concat(o);
    if (o.length < 100) break;
    page++;
  }
  return all.filter(o => !o.Deleted);
}
const shiftOf = o => { const p = (o.Payments || [])[0]; return p ? String(p.ShiftNumber || p.Shift || '') : ''; };
const num = x => Number(x) || 0;
// Скидки чека по видам: бонусы (списание бонусов гостем) прибавляем к выручке, психологов — нет
function discOf(o) {
  const r = { bonus: 0, psych: 0, other: 0 };
  (o.DiscountInfo || []).forEach(d => {
    const v = num(d.Value), n = String(d.Name || '').toLowerCase();
    if (n.indexOf('бонус') >= 0) r.bonus += v; else if (n.indexOf('психолог') >= 0) r.psych += v; else r.other += v;
  });
  if (!(o.DiscountInfo || []).length) r.other = num(o.TotalDiscount);
  return r;
}
const revOf = o => num(o.TotalPrice) + discOf(o).bonus; // выручка для ЗП

/* ---------- открытые столы (внутренний метод SaleOrder.List) ---------- */
function openOrders(props) {
  const point = String(props.getProperty('POINT_ID') || '317');
  const pos = fmt(new Date(Date.now() + 2 * 864e5), 'yyyy-MM-dd') + ' 00:00:00.000000';
  const body = {
    jsonrpc: '2.0', protocol: 7, method: 'SaleOrder.List', id: 1, params: {
      'Фильтр': { d: ['P1002', true, true, false], s: [{ t: 'Строка', n: 'ProductStateId' }, { t: 'Логическое', n: 'ShowPayments' }, { t: 'Логическое', n: 'ShowSaleNomenclature' }, { t: 'Логическое', n: 'HasDeleted' }], _type: 'record', f: 0 },
      'Сортировка': { d: [[false, 'NextDateWTZText', true]], s: [{ t: 'Логическое', n: 'l' }, { t: 'Строка', n: 'n' }, { t: 'Логическое', n: 'o' }], _type: 'recordset', f: 0 },
      'Навигация': { d: ['bothways', true, 100, { d: [pos], s: [{ t: 'Строка', n: 'NextDateWTZText' }], _type: 'record', f: 1 }], s: [{ t: 'Строка', n: 'Direction' }, { t: 'Логическое', n: 'HasMore' }, { t: 'Число целое', n: 'Limit' }, { t: 'Запись', n: 'Position' }], _type: 'record', f: 0 },
      'ДопПоля': ['Reglament']
    }
  };
  const j = call(props, a => UrlFetchApp.fetch(RPC, { method: 'post', contentType: 'application/json; charset=utf-8', headers: { 'X-SBISAccessToken': a.token }, payload: JSON.stringify(body), muteHttpExceptions: true }));
  if (j.error) throw new Error('SaleOrder.List: ' + (j.error.message || JSON.stringify(j.error)).slice(0, 150));
  const rows = rs(j.result);
  const openRows = rows.filter(r => !r.ClosedWTZ);
  const mine = openRows.filter(r => r.Company == null || String(r.Company) === point);
  // Saby присылает описание полей вложенной записи (s) один раз, дальше только {f:N, d:…}
  const F = {}, sch = x => { if (x && typeof x === 'object' && !Array.isArray(x)) { if (x.s && x.f != null) F[x.f] = x.s; return x.s || F[x.f]; } return null; };
  return (mine.length ? mine : openRows).map(r => {
    const loc = rec(r.LocationInfo, sch(r.LocationInfo)) || {};
    const items = rs(r.SaleNomenclatures, sch(r.SaleNomenclatures)).map(i => ({ n: i.Name, q: num(i.Quantity) || 1, p: num(i.TotalPrice) / (num(i.Quantity) || 1) }));
    return { no: r.Number, at: String(r.DateWTZ || r.OpenedWTZ || ''), opened: hm(r.DateWTZ || r.OpenedWTZ), table: loc.name || '', waiter: r.SellerName || '', guest: r.CustomerName || '', sum: num(r.TotalPrice), items: items };
  });
}
// recordset {s:[{n}],d:[[...]]} → массив объектов
function rs(x, fallbackS) {
  if (!x) return [];
  if (Array.isArray(x)) return x;
  const S = x.s || fallbackS;
  if (!S || !x.d) return [];
  const names = S.map(f => f.n);
  return x.d.map(row => { const o = {}; names.forEach((n, i) => o[n] = row[i]); return o; });
}
function rec(x, fallbackS) {
  if (!x) return null;
  if (typeof x === 'string') { try { x = JSON.parse(x); } catch (e) { return null; } }
  const S = x.s || (x.d && fallbackS);
  if (S && x.d && !Array.isArray(x.d[0])) { const o = {}; S.forEach((f, i) => o[f.n] = x.d[i]); return o; }
  return x;
}

/* ---------- итог ---------- */
function build(props, back) {
  back = back || 0; const d0 = back;
  const now = new Date();
  // последняя смена: максимальный номер смены с вчерашнего полудня
  const y = new Date(now.getTime() - 864e5);
  const recent = sales(props, parse(fmt(y, 'yyyy-MM-dd') + ' 12:00:00'), null);
  let last = 0;
  recent.forEach(o => { const s = Number(shiftOf(o)); if (s > last) last = s; });
  const firstOpen = l => l.length ? l.map(o => o.OpenedWTZ || o.DateWTZ).sort()[0] : null;
  let list = recent, target = String(last), anchor = null;
  // открытые столы (только для текущей смены)
  let open = [], openErr = '';
  { try { open = openOrders(props); } catch (e) { openErr = String(e.message || e).slice(0, 150); } }
  // новая смена уже открыла столы, но ещё не закрыла ни одного чека:
  // первый открытый стол позже последнего чека прошлой смены больше чем на 3 часа
  // или уже 12:00, а последний чек прошлой смены закрыт до 12:00 сегодня (новая смена с нулём)
  let fresh = null;
  const lastEnd = recent.filter(o => shiftOf(o) === target).map(o => String(o.ClosedWTZ)).sort().pop();
  if (open.length) {
    const t0 = open.map(x => x.at).filter(Boolean).sort()[0];
    if (t0 && (!lastEnd || parse(t0) - parse(lastEnd) > 3 * 36e5)) fresh = t0;
  }
  const noon = parse(fmt(now, 'yyyy-MM-dd') + ' 12:00:00');
  if (!fresh && now >= noon && (!lastEnd || parse(lastEnd) < noon)) fresh = 'clock';
  if (fresh && back > 0) back--; // «‹» с новой смены ведёт сначала на последнюю закрытую
  else if (fresh) target = String(last + 1);
  if (d0 > 0) { open = []; fresh = null; }
  if (back > 0) {
    const ls = firstOpen(recent.filter(o => shiftOf(o) === String(last)));
    anchor = new Date((ls ? parse(ls).getTime() : now.getTime()) - back * 864e5);
    list = sales(props, new Date(anchor.getTime() - 8 * 36e5), new Date(anchor.getTime() + 20 * 36e5));
    // номер смены: самая частая в окне вокруг того дня
    const cnt = {}; list.forEach(o => { const s = shiftOf(o); if (s) cnt[s] = (cnt[s] || 0) + 1; });
    target = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || '';
  }
  const all = fresh ? [] : list.filter(o => shiftOf(o) === target);
  const returns = all.filter(o => o.Return).map(o => ({ no: o.Number, closed: hm(o.ClosedWTZ), sum: num(o.TotalPrice), waiter: o.SellerName || '' }));
  const cur = all.filter(o => !o.Return).sort((a, b) => String(a.ClosedWTZ).localeCompare(String(b.ClosedWTZ)));

  const closed = { sum: 0, count: cur.length, bank: 0, cash: 0, discount: 0, bonus: 0, psych: 0, otherDisc: 0 };
  const hours = {}, checks = [];
  cur.forEach(o => {
    const s = num(o.TotalPrice), dc = discOf(o), rv = s + dc.bonus; closed.sum += s; closed.discount += num(o.TotalDiscount);
    closed.bonus += dc.bonus; closed.psych += dc.psych; closed.otherDisc += dc.other;
    let b = 0, c = 0; (o.Payments || []).forEach(p => { b += num(p.BankSum); c += num(p.CashSum); });
    closed.bank += b; closed.cash += c;
    const h = Number(String(o.ClosedWTZ).slice(11, 13)); hours[h] = (hours[h] || 0) + rv;
    checks.push({ no: o.Number, closed: hm(o.ClosedWTZ), table: '', waiter: o.SellerName || '', guest: o.CustomerName || '', sum: s, bonus: dc.bonus, psych: dc.psych, pay: b && c ? 'mix' : (c ? 'cash' : 'bank') });
  });
  const start = fresh && fresh !== 'clock' ? fresh : firstOpen(cur);
  const end = cur.length ? String(cur[cur.length - 1].ClosedWTZ) : null;

  // неделю назад: та же смена (по дню недели); для текущей — к этому же времени
  let prev = null;
  try {
    if (start) {
      const s0 = new Date(parse(start).getTime() - 7 * 864e5);
      const pl = sales(props, new Date(s0.getTime() - 3 * 36e5), new Date(s0.getTime() + 18 * 36e5)).filter(o => !o.Return);
      const cnt = {}; pl.forEach(o => { const s = shiftOf(o); cnt[s] = (cnt[s] || 0) + 1; });
      const ps = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0];
      const ws = pl.filter(o => shiftOf(o) === ps);
      const cut = new Date((d0 && end ? parse(end).getTime() : now.getTime()) - 7 * 864e5);
      prev = { total: 0, sameTime: 0, hours: {} };
      ws.forEach(o => {
        const v = revOf(o), t = parse(o.ClosedWTZ); prev.total += v;
        if (t && t <= cut) prev.sameTime += v;
        const h = Number(String(o.ClosedWTZ).slice(11, 13)); prev.hours[h] = (prev.hours[h] || 0) + v;
      });
    }
  } catch (e) { prev = null; }

  // смена закончилась: прошлый день или нет открытых столов и последний чек больше часа назад
  const ended = d0 > 0 || (!open.length && end && (now - parse(end)) > 36e5);

  return {
    ok: true, updated: now.toISOString(), back: d0,
    shift: { no: target, opened: start ? hm(start) : '', date: start ? start.slice(8, 10) + '.' + start.slice(5, 7) : (fresh ? fmt(now, 'dd.MM') : ''), closedAt: end ? hm(end) : '', ended: !!ended },
    closed: closed, open: { sum: open.reduce((a, b) => a + b.sum, 0), list: open, err: openErr },
    checks: checks, returns: returns, hours: hours, prev: prev
  };
}

/* Проверка из редактора: Run → test (смотреть Execution log). PIN не нужен. */
function test() { const P = PropertiesService.getScriptProperties(); Logger.log(JSON.stringify(build(P, 0)).slice(0, 2000)); Logger.log(JSON.stringify(build(P, 1)).slice(0, 1500)); }

/* ---------- Telegram: утренний отчёт по прошлой смене ----------
 * Свойства скрипта: TG_TOKEN (токен от @BotFather), TG_CHAT (заполнится сам в tgSetup).
 * Один раз: написать боту «Старт», затем в редакторе запустить tgSetup —
 * он найдёт чат, поставит ежедневный запуск в 8:00 (часовой пояс проекта) и пришлёт пробный отчёт.
 */
const PLAN = 64516;
const PAGE_URL = 'https://introvertlounge.ru/v-yzlbno3/';

function tgSend(text) {
  const P = PropertiesService.getScriptProperties();
  const r = UrlFetchApp.fetch('https://api.telegram.org/bot' + P.getProperty('TG_TOKEN') + '/sendMessage', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ chat_id: P.getProperty('TG_CHAT'), text: text, parse_mode: 'HTML', disable_web_page_preview: true })
  });
  if (r.getResponseCode() !== 200) throw new Error('Telegram ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 150));
}

function tgSetup() {
  const P = PropertiesService.getScriptProperties();
  const tok = P.getProperty('TG_TOKEN');
  if (!tok) throw new Error('Нет свойства TG_TOKEN');
  const u = JSON.parse(UrlFetchApp.fetch('https://api.telegram.org/bot' + tok + '/getUpdates', { muteHttpExceptions: true }).getContentText());
  const chats = (u.result || []).map(x => (x.message || x.my_chat_member || {}).chat).filter(c => c && c.type === 'private');
  if (!chats.length && !P.getProperty('TG_CHAT')) throw new Error('Напишите боту «Старт» и запустите tgSetup ещё раз');
  if (chats.length) P.setProperty('TG_CHAT', String(chats[chats.length - 1].id));
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'dailyReport').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('dailyReport').timeBased().everyDays(1).atHour(8).nearMinute(0).inTimezone(TZ).create();
  dailyReport(true);
}

function dailyReport(force) {
  const P = PropertiesService.getScriptProperties();
  const d = build(P, 0);
  const sh = d.shift || {};
  if (!sh.no) return;
  if (!force && P.getProperty('TG_LAST') === String(sh.no)) return; // эту смену уже присылали
  tgSend(reportText(d));
  P.setProperty('TG_LAST', String(sh.no));
}

function reportText(d) {
  const f = x => Math.round(x).toLocaleString('ru-RU').replace(/[\u00a0,]/g, ' ');
  const c = d.closed, sh = d.shift, rev = c.sum + c.bonus;
  const pct = Math.round(rev / PLAN * 100);
  let peakH = null, peakV = 0; Object.keys(d.hours || {}).forEach(h => { if (d.hours[h] > peakV) { peakV = d.hours[h]; peakH = Number(h); } });
  const L = [];
  L.push('<b>Интроверт · смена №' + sh.no + ' · ' + sh.date + '</b>');
  L.push(sh.opened + '–' + sh.closedAt + (sh.ended ? '' : ' (смена ещё идёт)'));
  L.push('');
  L.push('💰 <b>Выручка: ' + f(rev) + ' ₽</b>');
  L.push('касса ' + f(c.sum) + ' + бонусы ' + f(c.bonus));
  L.push('план ' + f(PLAN) + ' — ' + pct + '% ' + (pct >= 100 ? '✅' : '⚠️'));
  if (d.prev && d.prev.total) { const p = Math.round((rev - d.prev.total) / d.prev.total * 100); L.push('неделю назад: ' + f(d.prev.total) + ' (' + (p >= 0 ? '+' : '') + p + '%)'); }
  L.push('');
  L.push('💳 безнал ' + f(c.bank) + ' · 💵 нал ' + f(c.cash));
  L.push('🧾 ' + c.count + ' чеков · средний ' + (c.count ? f(rev / c.count) : 0) + ' ₽');
  L.push('🎁 бонусы ' + f(c.bonus) + (c.psych ? ' · психологам ' + f(c.psych) : '') + (c.otherDisc ? ' · другие скидки ' + f(c.otherDisc) : ''));
  if (peakH != null) L.push('⏰ пик: ' + peakH + ':00–' + ((peakH + 1) % 24) + ':00, ' + f(peakV) + ' ₽');
  if ((d.returns || []).length) L.push('↩️ возвраты: ' + d.returns.length + ' на ' + f(d.returns.reduce((a, b) => a + b.sum, 0)) + ' ₽ (в сумму не входят)');
  if ((d.open && d.open.list || []).length) L.push('🍽 открыто столов: ' + d.open.list.length + ' на ' + f(d.open.sum) + ' ₽');
  L.push('');
  L.push('<a href="' + PAGE_URL + '">Открыть страницу</a>');
  return L.join('\n');
}
