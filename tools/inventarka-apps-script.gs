/**
 * Инвентаризация Интроверт — общее хранилище для страницы инвентаризации (два телефона пишут в одну таблицу).
 * Установка: создать проект Apps Script → вставить код → в «Свойствах скрипта» задать PINS (PIN-коды через запятую)
 * → один раз запустить setup() → Deploy → New deployment → Web app → Execute as: Me, Who has access: Anyone.
 * Таблица «Инвентаризации Интроверт» создаётся сама; каждая инвентаризация — отдельный лист.
 */
const TZ = 'Asia/Yekaterinburg';
const MAX_FAILS = 30;   // неверных PIN за 10 минут → временный блок
const KEY_RE = /^(_tare\|[a-z0-9_]{1,30}|p\d{3}\|(bar|sklad|doma|sedova)\|[a-z0-9_]{1,30}\|[a-z]{1,10})$/;

function setup() {
  const P = PropertiesService.getScriptProperties();
  if (!P.getProperty('SHEET_ID')) P.setProperty('SHEET_ID', SpreadsheetApp.create('Инвентаризации Интроверт').getId());
  const ss = SpreadsheetApp.openById(P.getProperty('SHEET_ID'));
  if (!P.getProperty('CUR')) create(ss, P, '');
  Logger.log(ss.getUrl());
}
function doGet() { return out({ ok: false, err: 'pin' }); }
function doPost(e) {
  let p = {};
  try { p = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (x) {}
  const P = PropertiesService.getScriptProperties(), cache = CacheService.getScriptCache();
  const fails = Number(cache.get('fails') || 0);
  if (fails >= MAX_FAILS) return out({ ok: false, err: 'locked' });
  const pins = String(P.getProperty('PINS') || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!p.pin || pins.indexOf(String(p.pin)) < 0) { cache.put('fails', String(fails + 1), 600); return out({ ok: false, err: 'pin' }); }
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    const ss = SpreadsheetApp.openById(P.getProperty('SHEET_ID'));
    if (p.act === 'get') return out({ ok: true, inv: String(p.inv), rows: read(ss, String(p.inv)).rows });
    if (p.act === 'new') { if (String(p.from) === P.getProperty('CUR')) create(ss, P, P.getProperty('CUR')); }  // второй телефон не создаст дубль
    else if ((p.changes || []).length) write(ss, String(p.inv || P.getProperty('CUR')), p.changes);
    SpreadsheetApp.flush();
    const cur = P.getProperty('CUR');
    return out({ ok: true, inv: cur, list: ss.getSheets().map(s => s.getName()).filter(n => /^\d{4}-/.test(n)).sort().reverse(), rows: read(ss, cur).rows });
  } catch (err) {
    return out({ ok: false, err: 'script', msg: String(err && err.message || err).slice(0, 200) });
  } finally { lock.releaseLock(); }
}
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// Новая инвентаризация: лист с датой; вес тары переносится из прошлой
function create(ss, P, from) {
  const name = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH-mm-ss');
  const sh = ss.insertSheet(name, 0);
  sh.getRange('A:D').setNumberFormat('@');
  sh.getRange(1, 1, 1, 4).setValues([['ключ', 'значения', 'время', 'записано']]).setFontWeight('bold');
  sh.setFrozenRows(1);
  if (from) {
    const old = read(ss, from).rows, t = Object.keys(old).filter(k => k[0] === '_');
    if (t.length) write(ss, name, t.map(k => ({ k: k, v: old[k].v, t: old[k].t })));
  }
  P.setProperty('CUR', name);
  return name;
}
function read(ss, name) {
  const sh = ss.getSheetByName(name);
  if (!sh || !/^\d{4}-/.test(name)) throw new Error('нет такой инвентаризации');
  const n = sh.getLastRow() - 1, rows = {}, at = {};
  if (n > 0) sh.getRange(2, 1, n, 3).getValues().forEach((r, i) => { rows[r[0]] = { v: JSON.parse(r[1]), t: Number(r[2]) }; at[r[0]] = i + 2; });
  return { sh: sh, rows: rows, at: at, last: n + 1 };
}
function write(ss, name, changes) {
  const d = read(ss, name), stamp = Utilities.formatDate(new Date(), TZ, 'dd.MM HH:mm:ss'), add = [];
  changes.slice(0, 2000).forEach(c => {
    const v = c && c.v, ok = c && KEY_RE.test(c.k) && Array.isArray(v) && v.length <= 100 &&
      v.every(a => Array.isArray(a) && a.length <= 2 && a.every(x => x === null || (typeof x === 'number' && isFinite(x))));
    if (!ok) return;
    if (d.rows[c.k] && d.rows[c.k].t >= Number(c.t)) return;   // уже есть запись новее
    const row = [c.k, JSON.stringify(v), String(Number(c.t) || 0), stamp];
    if (d.at[c.k]) d.sh.getRange(d.at[c.k], 1, 1, 4).setValues([row]); else add.push(row);
  });
  if (add.length) d.sh.getRange(d.last + 1, 1, add.length, 4).setValues(add);
}
