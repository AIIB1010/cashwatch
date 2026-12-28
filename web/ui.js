export const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';

const nodes = (kids) => kids.flat(Infinity).filter((k) => k != null && k !== false && k !== '').map((k) => (k.nodeType ? k : document.createTextNode(String(k))));

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...nodes(kids));
  return el;
}
export function s(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...nodes(kids));
  return el;
}
/** מחליף את התוכן. בניגוד ל-replaceChildren, ערך ריק לא מוצג כמילה "null" */
export const fill = (el, ...kids) => { el.replaceChildren(...nodes(kids)); return el; };

// ---------- עיצוב ערכים ----------
export const ils = (n) => (Number.isFinite(n) ? '\u200E' + (n < 0 && Math.round(n) !== 0 ? '-' : '') + '₪' + Math.abs(Math.round(n)).toLocaleString('en-US') + '\u200E' : '—');
/** סכום מבודד מהטקסט שסביבו. tone: צביעה לפי סימן */
export const money = (n, tone) => h('bdi', { class: `money${tone && n < 0 ? ' neg' : tone && n > 0 ? ' pos' : ''}` }, ils(n));
export const dm = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
export const dmy = (d) => `${dm(d)}/${d.slice(2, 4)}`;
export const plural = (n, one, many) => (n === 1 ? one : `${n.toLocaleString('en-US')} ${many}`);
const rtf = new Intl.RelativeTimeFormat('he', { numeric: 'auto' });
export const ago = (iso) => {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (!iso || Number.isNaN(m)) return 'אף פעם';
  if (m < 1) return 'הרגע';
  if (m < 60) return rtf.format(-m, 'minute');
  if (m < 1440) return rtf.format(-Math.round(m / 60), 'hour');
  return rtf.format(-Math.round(m / 1440), 'day');
};
export const isFailed = (src) => !!src?.lastError && (!src.lastSuccessAt || src.lastAttemptAt > src.lastSuccessAt);

// ---------- שרת ----------
/** קריאה לשרת המקומי. שגיאה תמיד מגיעה עם הודעה בעברית; offline = לא התקבלה תשובה */
export async function api(path, opts = {}) {
  const read = !opts.method || opts.method === 'GET';
  const lost = (e) => Object.assign(new Error(e.name === 'TimeoutError' ? 'CashWatch לא הגיב בזמן. נסה שוב בעוד רגע.' : 'אין קשר לתוכנת CashWatch. ודא שהאייקון שלה מופיע ליד השעון, ונסה שוב.'), { offline: true, cause: e });
  let res, body;
  try {
    // הגבלת זמן רק לקריאות: פעולה שמשנה נתונים עלולה להצליח גם אחרי שהדפדפן ויתר
    res = await fetch(path, { ...opts, ...(read ? { signal: AbortSignal.timeout(30_000) } : {}), headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'cashwatch', ...(opts.headers || {}) } });
    body = await res.json().catch((e) => { if (res.ok) throw e; return {}; });
  } catch (e) { throw lost(e); }
  if (!res.ok) throw Object.assign(new Error(body.error || `הפעולה נכשלה (קוד ${res.status}). נסה שוב.`), { locked: res.status === 423, status: res.status, body });
  return body;
}
export const send = (method, path, body = {}) => api(path, { method, body: JSON.stringify(body) });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** ממתין לסיום משימת רקע. נתק רגעי לא מפיל את המעקב */
export async function waitJob(jobId, onUpdate) {
  for (let misses = 0; ;) {
    try {
      const j = await api(`/api/jobs/${jobId}`);
      misses = 0;
      onUpdate(j);
      if (j.state !== 'running') return j;
    } catch (e) { if (!e.offline || ++misses > 5) throw e; }
    await sleep(2000);
  }
}

// ---------- משוב למשתמש ----------
let toastBox = null;
/** הודעה צפה. שגיאה נשארת עד שסוגרים אותה, כדי שלא תיעלם לפני שקראו. undo: פעולה שמבטלת את מה שנעשה */
export function toast(text, kind = 'ok', undo) {
  toastBox ??= document.body.appendChild(h('div', { class: 'toasts', popover: 'manual' }));
  for (const t of [...toastBox.children]) if (t.dataset.text === text || toastBox.children.length > 2) t.remove();
  const close = () => { el.remove(); if (!toastBox.children.length && toastBox.matches(':popover-open')) toastBox.hidePopover(); };
  const el = h('div', { class: `toast ${kind}`, role: kind === 'bad' ? 'alert' : 'status', 'data-text': text }, h('p', {}, text),
    undo ? btn('ביטול פעולה', 'small', async () => { await undo(); close(); }) : null, h('button', { type: 'button', class: 'btn small ghost', onclick: close }, 'סגירה'));
  // פתיחה מחדש מעלה את ההודעה מעל דיאלוג שנפתח אחריה
  if (toastBox.matches(':popover-open')) toastBox.hidePopover();
  toastBox.showPopover();
  toastBox.append(el);
  if (kind !== 'bad') setTimeout(close, undo ? 12_000 : 5000);
}

/** שורת משוב ליד כפתור */
export function feedback() {
  const el = h('p', { class: 'msg', role: 'status', hidden: true });
  return { el, say(kind, text) { el.hidden = !text; el.className = `msg ${kind}`; el.textContent = text ?? ''; } };
}

/** מריץ פעולה מכפתור: חוסם לחיצה כפולה, מציג המתנה, ומציג כל שגיאה. לא disabled, כדי שהמיקוד לא יאבד */
export async function act(el, fn, fb) {
  if (el.getAttribute('aria-busy') === 'true') return;
  el.setAttribute('aria-busy', 'true');
  try { await fn(); } catch (e) { if (fb) fb.say('bad', e.message); else toast(e.message, 'bad'); } finally { el.removeAttribute('aria-busy'); }
}
export const btn = (text, cls, fn, { fb, ...attrs } = {}) => h('button', { type: 'button', class: `btn ${cls}`, onclick: (e) => act(e.currentTarget, fn, fb), ...attrs }, text);

/** שאלת אישור. מחזיר true רק בלחיצה מפורשת על כפתור האישור */
export function ask(title, text, ok, { danger = false } = {}) {
  return new Promise((resolve) => {
    const dlg = h('dialog', { class: 'compact', 'aria-label': title }, h('form', { method: 'dialog', class: 'stack' },
      h('h2', {}, title), text ? h('p', { style: 'white-space:pre-line' }, text) : null,
      h('div', { class: 'actions' }, h('span', { class: 'spacer' }),
        h('button', { class: 'btn', value: '', autofocus: danger }, 'ביטול'),
        h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, value: 'ok', autofocus: !danger }, ok))));
    dlg.addEventListener('close', () => { resolve(dlg.returnValue === 'ok'); dlg.remove(); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/** תמונה מהשרת בתוך התוכנה. קישור רגיל היה פותח חלון דפדפן נפרד */
export function showImage(title, src) {
  const box = h('div', {}, h('img', { src, alt: title, style: 'display:block;max-width:100%;height:auto', onerror: () => fill(box, h('p', {}, 'הצילום כבר לא זמין. ייתכן שהאיסוף הצליח מאז.')) }));
  const dlg = h('dialog', { 'aria-label': title, style: 'width:min(1100px,calc(100vw - 2*var(--s4)))' }, h('form', { method: 'dialog', class: 'stack' },
    h('h2', {}, title), box, h('div', { class: 'actions' }, h('span', { class: 'spacer' }), h('button', { class: 'btn primary', autofocus: true }, 'סגירה'))));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}
export const failureShot = (src, text = 'צילום מסך של הכשל') => btn(text, 'small', () => showImage(`${text}: ${src.label}`, `/api/failures/${src.id}`));

/** שומר קובץ ומחזיר הודעה, או null אם המשתמש ביטל. הצלחה מדווחת רק אחרי שהכתיבה הסתיימה */
export async function saveFile(fileName, content, { type, ext, text }) {
  if (window.showSaveFilePicker) {
    let handle;
    try { handle = await window.showSaveFilePicker({ suggestedName: fileName, types: [{ description: text, accept: { [type]: [ext] } }] }); }
    catch (e) { if (e.name === 'AbortError') return null; } // שגיאה אחרת: הורדה רגילה
    if (handle) {
      const w = await handle.createWritable();
      try { await w.write(content); await w.close(); } catch (e) { await w.abort().catch(() => {}); throw new Error('שמירת הקובץ נכשלה. בדוק שיש מקום פנוי והרשאת כתיבה, ושהקובץ לא פתוח בתוכנה אחרת.', { cause: e }); }
      if ((await handle.getFile()).size !== new Blob([content]).size) throw new Error('הקובץ לא נשמר במלואו. נסה שוב.');
      return `הקובץ נשמר בשם ${handle.name}.`;
    }
  }
  const url = URL.createObjectURL(new Blob([content], { type }));
  h('a', { href: url, download: fileName }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return `ההורדה של ${fileName} התחילה. כדאי לוודא שהקובץ הגיע לתיקיית ההורדות.`;
}
/** מעתיק ללוח. אם הדפדפן חוסם, השדה מסומן להעתקה ידנית */
export async function copy(text, fb, box) {
  try { await navigator.clipboard.writeText(text); fb.say('ok', 'הועתק.'); }
  catch { box?.focus(); box?.select(); fb.say('bad', box ? 'ההעתקה נחסמה. הטקסט מסומן, אפשר להעתיק אותו עם Ctrl+C.' : 'הדפדפן חסם את ההעתקה.'); }
}

// ---------- רכיבים ----------
let fieldId = 0;
/** תווית + שדה + הסבר, מקושרים לקורא מסך */
export function field(label, control, hint, attrs = {}) {
  const input = control.input ?? control;
  input.id ||= `f${++fieldId}`;
  if (hint) input.setAttribute('aria-describedby', `${input.id}h`);
  return h('div', { class: 'fld', ...attrs }, h('label', { for: input.id }, label), control, hint ? h('small', { id: `${input.id}h` }, hint) : null);
}

/** טבלה שבמסך צר הופכת לכרטיסים. התפקידים מפורשים כי display:block מוחק אותם */
export function table(el, columns, rows) {
  el.setAttribute('role', 'table');
  return fill(el,
    h('thead', { role: 'rowgroup' }, h('tr', { role: 'row' }, columns.map((c) => h('th', { role: 'columnheader', scope: 'col' }, c)))),
    h('tbody', { role: 'rowgroup' }, rows.map(({ cells, ...attrs }) => h('tr', { role: 'row', ...attrs }, cells.map((c, i) => {
      const td = h('td', { role: 'cell', 'data-label': columns[i] });
      const kids = nodes([c]);
      if (kids.length) td.append(h('div', {}, kids));
      return td;
    })))));
}
export const emptyTable = (el, text) => { el.setAttribute('role', 'presentation'); return fill(el, h('tbody', {}, h('tr', {}, h('td', { class: 'empty' }, h('div', {}, text))))); };

export function avatar(text) {
  let hash = 0;
  for (const ch of String(text)) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
  return h('span', { class: 'avatar', style: `--h:${hash}`, 'aria-hidden': 'true' }, String(text).trim().slice(0, 1) || '•');
}

/** אייקון לפי בנק/חברת אשראי: מונוגרמה בצבע מזהה (לא לוגו רשמי). בנק = ריבוע, כרטיס אשראי = כרטיס עם פס */
const BRANDS = {
  hapoalim: ['#d6212a', 'פ'], leumi: ['#1363d6', 'ל'], mizrahi: ['#b35f00', 'מ'], discount: ['#0b7a54', 'ד'], mercantile: ['#0b6aa8', 'מר'],
  otsarHahayal: ['#1f3f86', 'אה'], union: ['#7a3b9c', 'או'], beinleumi: ['#1870ad', 'בל'], massad: ['#c0392b', 'מס'], yahav: ['#0b7a70', 'יה'],
  oneZero: ['#151a27', '01'], pagi: ['#2e7d32', 'פג'],
  isracard: ['#2552a8', 'י'], amex: ['#0a6fab', 'AX'], max: ['#c2470a', 'M'], visaCal: ['#0b7d55', 'כ'], behatsdaa: ['#7c3aed', 'ב'], beyahadBishvilha: ['#b82c86', 'בי'],
};
const CARD_IDS = new Set(['isracard', 'amex', 'max', 'visaCal', 'behatsdaa', 'beyahadBishvilha']);
const noLogo = new Set(); // ספקים בלי לוגו: לא מבקשים שוב בכל ציור
let logoVersion = 0;
export const logosChanged = () => { noLogo.clear(); logoVersion++; };
export function providerIcon(provider, label = '') {
  const b = BRANDS[provider];
  if (!b) return avatar(label || provider || '?');
  const [color, glyph] = b;
  const card = CARD_IDS.has(provider);
  const el = h('span', { class: 'pico' + (card ? ' card' : ''), style: `--c:${color}`, 'aria-hidden': 'true' }, card ? h('i', { class: 'stripe' }) : null, h('b', {}, glyph));
  if (noLogo.has(provider)) return el;
  // הלוגו הרשמי (אם הצליח להיטען מהאתר של הספק) מחליף את המונוגרמה
  const img = h('img', { alt: '' });
  const drop = () => { noLogo.add(provider); img.remove(); };
  img.addEventListener('load', () => { if (img.naturalWidth > 8) el.classList.add('logo'); else drop(); });
  img.addEventListener('error', drop);
  img.src = `/api/logos/${encodeURIComponent(provider)}${logoVersion ? `?v=${logoVersion}` : ''}`;
  el.append(img);
  return el;
}

const ICONS = {
  wallet: ['M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1', 'M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4'],
  down: ['M16 17h6v-6', 'm22 17-8.5-8.5-5 5L2 7'],
  card: ['M3 5h18a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z', 'M2 10h20'],
  bell: ['M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9', 'M10.3 21a1.94 1.94 0 0 0 3.4 0'],
  repeat: ['m17 2 4 4-4 4', 'M3 11v-1a4 4 0 0 1 4-4h14', 'm7 22-4-4 4-4', 'M21 13v1a4 4 0 0 1-4 4H3'],
  shield: ['M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z', 'm8.5 12 2.5 2.5 4.5-5'],
};
export function icon(name) {
  return s('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, ICONS[name].map((d) => s('path', { d })));
}
