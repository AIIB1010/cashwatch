import { h, fill, money, dm, dmy, plural, api, btn, field, feedback, table, icon, providerIcon, saveFile } from './ui.js';

const PAGE = 100;
const DEFAULTS = { source: 'all', period: '90', type: 'all', sort: 'new', from: '', to: '', charge: '', ref: '', pending: '' };
let env = null; // { state(), addRecurring(txn), removeRecurring(item) }
let root = null, ui = null, filters = null;
let shownCount = 0, seq = 0, timer;

const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** טווח התאריכים של בחירת התקופה, לפי התאריך של השרת ולא של הדפדפן */
function range(f, today) {
  const month = `${today.slice(0, 7)}-01`;
  if (f.period === 'custom') return { from: f.from, to: f.to };
  if (f.period === 'month') return { from: month, to: '' };
  if (f.period === 'prev') { const end = addDays(month, -1); return { from: `${end.slice(0, 7)}-01`, to: end }; }
  return f.period === 'all' ? { from: '', to: '' } : { from: addDays(today, -Number(f.period)), to: '' };
}
const params = (extra = {}) => {
  const f = filters;
  const dates = f.charge ? { charge: f.charge, ref: f.ref, pending: f.pending } : range(f, env.state().today);
  const all = { source: f.source, type: f.type, sort: f.sort, q: ui.q.value.trim(), ...dates, ...extra };
  return new URLSearchParams(Object.entries(all).filter(([, v]) => v !== '' && v != null));
};
/** הסינון נשמר בכתובת כדי ש"אחורה" ורענון יחזרו לאותו מקום. טקסט החיפוש לא נשמר שם */
const saveHash = () => {
  const p = new URLSearchParams(Object.entries(filters).filter(([k, v]) => v !== DEFAULTS[k]));
  history.replaceState(null, '', `#txns${p.size ? `?${p}` : ''}`);
};
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v ?? '') && !Number.isNaN(Date.parse(v));
const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

export function renderTxns(el, context) {
  root = el; env = context;
  const st = env.state();
  if (!st) return; // הנתונים עוד לא נטענו. הלוח קורא שוב אחרי הטעינה
  const p = Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] ?? ''));
  const sources = [...st.banks, ...st.cards];
  filters = { ...DEFAULTS,
    source: pick(p.source, ['banks', 'cards', ...sources.map((s) => s.id)], 'all'), period: pick(p.period, PERIODS.map((x) => x[0]), '90'),
    type: pick(p.type, TYPES.map((x) => x[0]), 'all'), sort: pick(p.sort, SORTS.map((x) => x[0]), 'new'),
    from: isDay(p.from) ? p.from : '', to: isDay(p.to) ? p.to : '',
    ...(isDay(p.charge) ? { charge: p.charge, ref: (p.ref ?? '').slice(0, 40), pending: p.pending === '1' ? '1' : '' } : {}) };
  build();
  load();
}
/** אחרי איסוף חדש: אותו סינון ואותה כמות שורות */
export const refreshTxns = () => { if (ui) load(Math.max(PAGE, shownCount)); };

const PERIODS = [['30', '30 הימים האחרונים'], ['month', 'החודש'], ['prev', 'החודש הקודם'], ['90', '3 חודשים'], ['365', 'שנה'], ['all', 'כל התקופה'], ['custom', 'תאריכים אחרים']];
const TYPES = [['all', 'הכול'], ['in', 'נכנס'], ['out', 'יצא'], ['pending', 'ממתינות']];
const SORTS = [['new', 'חדשות קודם'], ['old', 'ישנות קודם'], ['big', 'סכום גבוה קודם'], ['small', 'סכום נמוך קודם']];

function build() {
  const st = env.state();
  const option = (current) => ([value, text]) => h('option', { value, selected: value === current }, text);
  const select = (key, list) => {
    const sel = h('select', { onchange: () => { filters[key] = sel.value; if (key === 'period') dates.hidden = sel.value !== 'custom'; changed(); } }, list.map(option(filters[key])));
    return sel;
  };
  const q = h('input', { type: 'search', maxlength: 100, placeholder: 'עסק או סכום', autocomplete: 'off', enterkeyhint: 'search', value: ui?.q.value ?? '',
    oninput: () => { clearTimeout(timer); timer = setTimeout(() => load(), 250); } });
  const source = h('select', { onchange: () => { filters.source = source.value; changed(); } },
    [['all', 'הכול'], ['banks', 'כל הבנקים'], ['cards', 'כל הכרטיסים']].map(option(filters.source)),
    [...st.banks, ...st.cards].map((s) => option(filters.source)([s.id, s.label])));
  const day = (key) => { const i = h('input', { type: 'date', value: filters[key], max: key === 'from' ? null : '2100-01-01', onchange: () => { filters[key] = i.value; changed(); } }); return i; };
  const dates = h('div', { class: 'fields full', hidden: filters.period !== 'custom' }, field('מתאריך', day('from')), field('עד תאריך', day('to')));
  const status = h('p', { class: 'small grow', role: 'status' });
  const say = feedback();
  const list = h('div', { class: 'table-wrap' }), more = h('div', { class: 'actions center' });
  const charge = filters.charge ? h('div', { class: 'note' }, h('div', { class: 'between' },
    h('p', { class: 'grow' }, h('b', {}, `העסקאות שבחיוב מ-${dmy(filters.charge)}`), filters.ref ? [' · כרטיס ', h('span', { class: 'ltr' }, `••${filters.ref}`)] : null, filters.pending ? ' · כולל עסקאות שעוד ממתינות' : null),
    btn('לכל התנועות', 'small', () => { Object.assign(filters, { charge: '', ref: '', pending: '' }); build(); changed(); }))) : null;
  ui = { q, status, say, list, more };
  fill(root, charge,
    h('div', { class: 'card stack' },
      h('form', { class: 'fields filters', role: 'search', onsubmit: (e) => { e.preventDefault(); clearTimeout(timer); load(); } },
        field('חיפוש', q), field('חשבון', source), filters.charge ? null : field('תקופה', select('period', PERIODS)), field('סוג', select('type', TYPES)), field('סדר', select('sort', SORTS)), filters.charge ? null : dates),
      h('div', { class: 'between' }, status, btn('ייצוא ל-Excel', 'small', exportCsv, { title: 'קובץ CSV עם כל התנועות שבסינון הנוכחי', fb: say })), say.el),
    h('div', { class: 'card' }, list), more);
}
function changed() { saveHash(); load(); }

async function load(limit = PAGE) {
  const mine = ++seq;
  ui.list.setAttribute('aria-busy', 'true');
  try {
    const r = await api(`/api/transactions?${params({ limit: Math.min(limit, 1000) })}`);
    if (mine !== seq) return; // בינתיים נשלח חיפוש חדש יותר
    ui.say.say('', '');
    draw(r, r.transactions);
  } catch (e) {
    if (mine !== seq || e.locked) return;
    if (ui.say.el.hidden) ui.say.say('bad', e.message);
    if (!ui.list.children.length) fill(ui.list, h('div', { class: 'empty stack' }, h('p', {}, 'התנועות לא נטענו.'), h('div', { class: 'actions center' }, btn('ניסיון חוזר', '', () => load()))));
  } finally { if (mine === seq) ui.list.removeAttribute('aria-busy'); }
}

const isDefault = () => !ui.q.value.trim() && Object.keys(DEFAULTS).every((k) => filters[k] === DEFAULTS[k]);
function reset() { filters = { ...DEFAULTS }; ui.q.value = ''; build(); changed(); ui.q.focus(); }

function draw(r, rows) {
  shownCount = rows.length;
  const { bank, card } = r.totals;
  const flow = (g) => [g.in ? ['נכנסו ', money(g.in)] : null, g.in && g.out ? ', ' : null, g.out ? ['יצאו ', money(Math.abs(g.out))] : null];
  fill(ui.status, h('b', {}, r.count ? plural(r.count, 'תנועה אחת', 'תנועות') : 'לא נמצאו תנועות'),
    bank.count ? [' · בבנק: ', flow(bank)] : null, card.count ? [' · בכרטיסים: ', flow(card)] : null,
    r.partial ? h('span', { class: 'neg' }, ' · חלק מהרשומות לא נקראו, ולכן הסיכום חלקי') : null);
  if (!rows.length) {
    fill(ui.more);
    const collected = env.state().sources.some((s) => s.lastSuccessAt);
    return void fill(ui.list, h('div', { class: 'empty stack' },
      h('p', {}, !collected ? 'עוד לא נאספו תנועות. אפשר לאסוף אותן עם "רענן נתונים עכשיו".' : isDefault() ? 'אין תנועות ב-3 החודשים האחרונים.' : 'אין תנועות שמתאימות לסינון.'),
      collected && !isDefault() ? h('div', { class: 'actions center' }, btn('ניקוי הסינון', '', reset)) : null));
  }
  const src = new Map([...env.state().banks, ...env.state().cards].map((s) => [s.id, s]));
  const row = (t) => {
    const from = src.get(t.sourceId), bankRow = t.kind === 'bank';
    const foreign = t.originalCurrency && !['ILS', '₪', 'NIS'].includes(t.originalCurrency) && Number.isFinite(t.originalAmount);
    const item = t.recurringId && env.state().recurring.find((r) => r.id === t.recurringId);
    const memo = t.memo && t.memo !== t.description ? t.memo : '';
    return { cells: [
      h('div', { class: 'cluster' }, h('b', {}, h('bdi', {}, t.description || 'בלי תיאור')), t.status === 'pending' ? h('span', { class: 'tag warn' }, 'ממתינה') : null,
        t.installmentTotal > 1 ? h('span', { class: 'tag' }, `תשלום ${t.installmentNo} מתוך ${t.installmentTotal}`) : null,
        memo || t.category ? h('span', { class: 'muted small line' }, h('bdi', {}, [memo, t.category].filter(Boolean).join(' · '))) : null),
      h('span', {}, dmy(t.date), !bankRow && t.status !== 'pending' && t.processedDate !== t.date ? h('span', { class: 'muted small' }, ` · חיוב ${dm(t.processedDate)}`) : null),
      h('span', { class: 'src-name' }, providerIcon(from?.provider, from?.label), h('span', {}, from?.label ?? t.sourceId, !bankRow && !from?.label.includes(t.accountRef) ? h('span', { class: 'muted ltr' }, ` ••${t.accountRef}`) : null)),
      h('div', { class: 'stack tight' }, money(t.amount, true), foreign ? h('span', { class: 'muted small' }, h('bdi', {}, `${Math.abs(t.originalAmount).toLocaleString('en-US')} ${t.originalCurrency}`)) : null),
      // עסקה בכרטיס, וגם שורת החיוב החודשי בבנק, כבר נספרות בתחזית. כהוראה קבועה הן היו נספרות פעמיים
      item ? h('div', { class: 'cluster' }, h('span', { class: 'tag', title: item.name }, 'קבועה'),
        btn('ביטול', 'small ghost', () => env.removeRecurring(item), { 'aria-label': `ביטול ההוראה הקבועה ${item.name}`, title: 'התחזית תפסיק לצפות לתנועה הזו. התנועות עצמן נשארות', fb: ui.say }))
      : bankRow && t.status !== 'pending' && !t.cardCharge ? h('button', { type: 'button', class: 'btn small ghost', 'aria-label': `הוספת ${t.description} להוראות הקבועות`, title: 'התחזית תצפה לתנועה הזו בכל חודש', onclick: () => env.addRecurring(t) }, icon('repeat'), 'הוספה כקבועה') : null] };
  };
  fill(ui.list, table(h('table', { class: 'txns' }), ['תיאור', 'תאריך', 'חשבון', 'סכום', 'הוראה קבועה'], rows.map(row)));
  const left = r.count - rows.length;
  fill(ui.more, left > 0 ? btn(`הצגת עוד ${Math.min(left, PAGE).toLocaleString('en-US')} (נשארו ${left.toLocaleString('en-US')})`, '', () => (rows.length >= 1000 ? next(rows) : load(rows.length + PAGE)), { fb: ui.say }) : null);
}
/** מעבר ל-1,000 שורות מוסיפים עמודים במקום לבקש הכול מחדש */
async function next(rows) {
  const mine = ++seq;
  const r = await api(`/api/transactions?${params({ limit: PAGE, offset: rows.length })}`);
  if (mine === seq) draw(r, [...rows, ...r.transactions]);
}

async function exportCsv() {
  ui.say.say('', 'מכין קובץ…');
  const r = await api(`/api/transactions/csv?${params()}`);
  if (!r.count) return ui.say.say('bad', 'אין תנועות לייצוא בסינון הזה.');
  const name = await saveFile(r.fileName, r.content, { type: 'text/csv', ext: '.csv', text: 'קובץ CSV' });
  ui.say.say(name ? 'ok' : '', name ? `${plural(r.count, 'תנועה אחת', 'תנועות')} יוצאו. ${name} הקובץ אינו מוצפן.` : 'השמירה בוטלה.');
}
