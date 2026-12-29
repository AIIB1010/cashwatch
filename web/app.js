import { $, s, h, fill, ils, money, dm, dmy, ago, plural, isFailed, api, send, waitJob, toast, feedback, act, btn, ask, table, emptyTable, icon, providerIcon, failureShot } from './ui.js';
import { renderSettings } from './settings.js';
import { renderTxns, refreshTxns } from './txns.js';

let state = null;
let sig = '';
const inSettings = () => location.hash.startsWith('#settings');
const inTxns = () => location.hash.startsWith('#txns');
const inDash = () => !inSettings() && !inTxns();
const failing = (src) => isFailed(src) && !src.paused;

// ---------- נעילה ----------
let lockDlg = null;
/** מסך נעילה: מוצג כשהמערכת נעולה בסיסמה (פרטי ההתחברות לא נגישים עד שמזינים אותה) */
function showLock() {
  if (lockDlg) return;
  const input = h('input', { id: 'lockPass', type: 'password', autocomplete: 'current-password', required: true, autofocus: true });
  const fb = feedback();
  const open = h('button', { class: 'btn primary', type: 'submit' }, 'פתיחה');
  lockDlg = h('dialog', { class: 'compact', closedby: 'none', 'aria-labelledby': 'lockTitle' }, h('form', { method: 'dialog', class: 'stack', onsubmit: (ev) => {
    ev.preventDefault();
    act(open, async () => {
      fb.say('', '');
      try { await send('POST', '/api/unlock', { passphrase: input.value }); } catch (e) { input.select(); throw e; }
      lockDlg.remove(); lockDlg = null;
      route();
    }, fb);
  } },
    h('h2', { id: 'lockTitle' }, 'CashWatch נעול'),
    h('p', { class: 'muted small' }, 'הנתונים מוצפנים, והבדיקות האוטומטיות יחזרו לרוץ אחרי הזנת סיסמת הנעילה.'),
    h('div', { class: 'fld' }, h('label', { for: 'lockPass' }, 'סיסמת הנעילה'), input), fb.el,
    h('div', { class: 'actions' }, h('span', { class: 'spacer' }), open)));
  lockDlg.addEventListener('cancel', (e) => e.preventDefault());
  // Esc חוזר סוגר דיאלוג גם כשחוסמים את cancel
  lockDlg.addEventListener('close', () => lockDlg?.showModal());
  document.body.append(lockDlg);
  lockDlg.showModal();
}

// ---------- טעינה ורענון ----------
/** ציור מחדש מוחק הקלדה ומזיז מיקוד, ולכן מחכים כשיש דיאלוג פתוח או שדה מלא. שדה סינון (data-keep) לא מצויר מחדש */
const userBusy = () => !!document.querySelector('dialog[open]') || [...$('dashView').querySelectorAll('input:not([data-keep])')].some((i) => i.value !== '');

/** טוען מצב ומצייר רק כשהנתונים השתנו (מונע הבהוב) */
async function load(force = false) {
  let next;
  try { next = await api('/api/state'); } catch (e) {
    if (e.body?.login) location.reload(); // הכניסה פגה: השרת מציג איך נכנסים, והנתונים יורדים מהמסך
    showOffline(e); throw e;
  }
  $('offline').hidden = true;
  if (next.locked) {
    if (state) location.reload(); // השרת ננעל מחדש: מנקים מהמסך את הנתונים הקודמים
    else showLock();
    return next;
  }
  const prev = state;
  state = next;
  updateChrome();
  // לפי מספר הריצה ולא רק לפי running: ריצה שכולה דילוגים נגמרת בין שתי בדיקות, והלחיצה הייתה נשארת בלי תשובה
  const finished = (st) => st.runs.find((r) => r.finishedAt)?.id;
  if (prev && !next.running && (prev.running || finished(prev) !== finished(next))) announceRun(prev);
  // דלי של 5 דקות בחתימה: כך הטקסטים היחסיים ("לפני X") מתעדכנים גם כשהנתונים עצמם לא השתנו
  const nextSig = JSON.stringify(next, (k, v) => (k === 'now' || k === 'progress' ? undefined : v)) + Math.floor(Date.now() / 300_000);
  if (inDash() && (force || (nextSig !== sig && !userBusy()))) { sig = nextSig; renderDash(); }
  if (inTxns() && dataKey() !== txnsKey) { if (txnsKey) { txnsKey = dataKey(); refreshTxns(); } else showTxns(); }
  return next;
}

/** מסך התנועות נטען מחדש רק כשנאספו נתונים או השתנו ההוראות הקבועות, לא בכל רענון */
const dataKey = () => JSON.stringify([state.sources.map((s) => [s.id, s.label, s.lastSuccessAt]), state.recurring]);
let txnsKey = '';
function showTxns() {
  renderTxns($('txnsView'), { state: () => state, addRecurring, removeRecurring });
  txnsKey = state ? dataKey() : '';
}
/** תנועה אחת מהבנק הופכת להצעה להוראה קבועה. המשתמש מאשר בטופס */
function addRecurring(t) {
  const text = t.description.trim();
  openForm({ name: text.slice(0, 80), kind: t.amount > 0 ? 'income' : 'expense', accountId: t.sourceId, amount: Math.abs(t.amount), dayOfMonth: Number(t.date.slice(8, 10)), intervalMonths: 1,
    match: text.slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), tolerancePct: 10, graceDays: 4, active: true, note: '' }, { fresh: true });
}

function showOffline(e) {
  const box = $('offline');
  if (box.hidden) {
    fill(box, h('div', { class: 'between' }, h('div', { class: 'grow' }, h('b', {}, e.message), state ? h('p', { class: 'small' }, `מוצגים הנתונים מ${ago(state.now)}.`) : null),
      btn('ניסיון חוזר', 'small', () => tick(true))));
    box.hidden = false;
  }
  $('statusPill').className = 'pill bad';
  $('statusPill').textContent = 'אין קשר לתוכנה';
}

function announceRun(prev) {
  if (prev.progress?.canceling) return toast('האיסוף נעצר.');
  const done = state.runs[0]?.finishedAt ? state.runs[0].summary?.sources : null;
  if (!done) return toast('האיסוף נפסק לפני שהסתיים. הסיבה מופיעה ביומן שבהגדרות.', 'bad');
  if (done.length && done.every((x) => x.ok && x.skipped)) return toast('הנתונים כבר עדכניים. הם נאספו לפני פחות מ-20 דקות, והבנק מנתק מי שמתחבר שוב מהר מדי.');
  const failed = done.filter((x) => !x.ok && !x.skipped).map((x) => state.sources.find((y) => y.id === x.sourceId)).filter(Boolean);
  if (failed.length) toast(`האיסוף הסתיים, אבל לא הצליח אצל: ${failed.map((x) => x.label).join(', ')}. הסיבה מופיעה ב"מצב איסוף הנתונים".`, 'bad');
  else toast('הנתונים עודכנו.');
}

let timer;
/** לולאת רענון אחת: מהירה בזמן איסוף, איטית בשאר הזמן, ועוצרת כשהחלון מוסתר */
async function tick(force = false) {
  clearTimeout(timer);
  if (document.hidden && state) return;
  let wait = 60_000;
  try { if ((await load(force)).running) wait = 3000; } catch { wait = 5000; }
  clearTimeout(timer);
  timer = setTimeout(tick, wait);
}
document.addEventListener('visibilitychange', () => tick());
addEventListener('pageshow', (e) => { if (e.persisted) tick(); });

function updateChrome() {
  const { alerts, running, progress: prog } = state;
  const crit = alerts.filter((a) => a.severity === 'critical').length;
  $('statusPill').className = `pill ${crit ? 'bad' : alerts.length ? 'warn' : 'ok'}`;
  $('statusPill').textContent = crit ? plural(crit, 'התראה דחופה', 'התראות דחופות') : alerts.length ? plural(alerts.length, 'התראה אחת', 'התראות') : 'הכול תקין';
  $('version').textContent = state.version ? `גרסה ${state.version}` : '';
  $('bellBadge').hidden = !alerts.length;
  $('bellBadge').textContent = alerts.length > 99 ? '99+' : String(alerts.length);
  $('bellBtn').setAttribute('aria-label', alerts.length ? `התראות, ${alerts.length} פעילות` : 'התראות');
  $('bellBtn').classList.toggle('has-alerts', crit > 0);
  $('updateLink').hidden = !state.update;
  if (state.update) $('updateLink').textContent = `גרסה ${state.update.latest} זמינה`;

  const live = state.sources.filter((x) => !x.paused);
  $('runBtn').hidden = inSettings() || running || !live.length;
  $('runFailedBtn').hidden = $('runBtn').hidden || !live.some(isFailed) || live.every(isFailed);
  $('runBar').hidden = !running;
  if (running) {
    const items = Object.values(prog?.items ?? {});
    const active = items.find((i) => ['running', 'retry-wait', 'waiting'].includes(i.state));
    const done = items.filter((i) => ['done', 'skipped', 'failed'].includes(i.state)).length;
    const text = prog?.canceling ? 'עוצר. מקור שכבר התחיל יסתיים קודם.'
      : active ? `${active.label}: ${active.message ?? 'אוסף נתונים'}${done ? ` (${done} מתוך ${state.sources.length} הסתיימו)` : ''}` : 'מתחיל לאסוף נתונים…';
    if ($('runInfo').textContent !== text) $('runInfo').textContent = text;
    $('cancelRunBtn').hidden = !!prog?.canceling;
  }
  updateSubtitle();
}
function updateSubtitle() {
  const run = state?.runs[0];
  $('pageSub').textContent = inSettings() ? 'בנקים, כרטיסי אשראי, התראות והעדפות' : inTxns() ? 'כל מה שנאסף מהבנקים ומכרטיסי האשראי'
    : !state ? '' : state.running ? 'אוסף נתונים עכשיו' : run ? `עודכן ${ago(run.finishedAt || run.startedAt)}` : 'עוד לא נאספו נתונים';
}

// ---------- התראות ----------
let pendingJump = null;
/** מעבר לאזור בלוח הבקרה, גם ממסך אחר */
function jump(id) {
  $('alertsDlg').close();
  if (inDash()) return void document.getElementById(id)?.scrollIntoView();
  pendingJump = id;
  location.hash = '#';
}
/** מועד אחד של הוראה קבועה שלא צריך לחכות לו: יוצא מהתחזית ומההתראות */
async function settle(id, date, on = true) {
  await send(on ? 'POST' : 'DELETE', `/api/recurring/${id}/settle`, { date });
  await load(true);
  if (on) toast(`המועד ${dm(date)} סומן כטופל, ולא ייספר בתחזית.`, 'ok', () => settle(id, date, false));
}
const badPassword = (src) => /^(INVALID_PASSWORD|CHANGE_PASSWORD|ACCOUNT_BLOCKED)/.test(src?.lastError ?? '');
const editLink = (src, text = 'עריכה') => h('a', { class: 'btn small', href: `#settings/${state.banks.some((b) => b.id === src.id) ? 'banks' : 'cards'}/${src.id}`, onclick: () => $('alertsDlg').close() }, text);
/** רענון של מקור אחד. אחרי סיסמה שגויה אין רענון: ניסיון נוסף עלול לנעול את החשבון בבנק */
const refreshSource = (src) => (!src || state.running || badPassword(src) ? null
  : btn('רענון', 'small', async () => { $('alertsDlg').close(); await startRun({ source: src.id })(); }, { title: `אוסף עכשיו נתונים רק מ${src.label}` }));
function alertActions(a) {
  const [kind, id, date] = a.key.split(':');
  if (kind === 'low-balance' || kind === 'no-balance') return btn('לחשבון', 'small', () => jump(`acc-${id}`));
  if (kind === 'card-not-charged' || kind === 'card-mismatch') return btn('לחיובי האשראי', 'small', () => jump('cards'));
  if (kind === 'stale-data') return refreshSource(state.sources.find((x) => x.id === id));
  const it = kind.endsWith('-missing') && state.recurring.find((r) => String(r.id) === id);
  return it ? [btn('סימון כטופל', 'small', async () => { await settle(it.id, date); renderAlertsList(); $('alertsClose').focus(); }, { title: 'מפסיק לחכות לתנועה הזו החודש. החודש הבא יחושב כרגיל' }),
    btn('עריכת ההוראה', 'small', () => { $('alertsDlg').close(); openForm(it); })] : null;
}
function alertCard(a) {
  const [first, ...rest] = a.body.split('\n');
  const failedSource = a.key.startsWith('scrape-failed:') ? state.sources.find((x) => x.id === a.key.slice('scrape-failed:'.length)) : null;
  return h('div', { class: `alert ${a.severity}` }, h('span', { class: 'alert-ico', 'aria-hidden': 'true' }, a.severity === 'info' ? 'i' : '!'),
    h('div', { class: 'alert-body' }, h('b', {}, a.title), h('p', { class: 'small' }, first),
      rest.length ? h('details', {}, h('summary', {}, 'פרטים'), h('pre', {}, rest.join('\n'))) : null,
      h('div', { class: 'cluster' },
        failedSource ? editLink(failedSource, 'לטיפול בהגדרות') : alertActions(a),
        failedSource?.failureScreenshotAvailable ? failureShot(failedSource) : null,
        btn('התעלמות', 'small', async () => {
          await send('POST', `/api/alerts/${encodeURIComponent(a.key)}/ignore`);
          await load(true);
          renderAlertsList();
          $('alertsClose').focus();
          toast('ההתראה הוסתרה.', 'ok', () => restoreAlert(a.key));
        }, { title: 'ההתראה תחזור רק אם המצב ישתנה' }))));
}
function renderAlertsList() {
  fill($('alertsList'), state.alerts.length ? state.alerts.map(alertCard) : h('p', { class: 'empty' }, 'אין התראות פעילות. הכול תקין.'));
  const ignored = state.ignoredAlerts;
  const past = h('div', { class: 'stack tight' });
  const history = h('details', { ontoggle: async () => {
    if (!history.open || past.children.length) return;
    try {
      const { alerts } = await api('/api/alerts/history');
      fill(past, alerts.length ? h('ul', { class: 'plain small' }, alerts.map((x) => h('li', {}, h('b', {}, x.title), h('p', { class: 'muted' }, `הופיעה ${ago(x.firstSeen)}, נסגרה ${ago(x.resolvedAt)}`)))) : h('p', { class: 'muted small' }, 'עוד לא נסגרו התראות.'));
    } catch (e) { history.open = false; toast(e.message, 'bad'); }
  } }, h('summary', {}, 'התראות שנסגרו'), past);
  fill($('alertsMore'), ignored.length ? h('details', keepOpen('ignored'), h('summary', {}, `התראות שהוסתרו (${ignored.length})`),
    h('ul', { class: 'plain small' }, ignored.map((x) => h('li', { class: 'between' }, h('span', { class: 'grow' }, x.title), btn('החזרה', 'small', () => restoreAlert(x.key)))))) : null, history);
}
async function restoreAlert(key) {
  await send('DELETE', `/api/alerts/${encodeURIComponent(key)}/ignore`);
  await load(true);
  renderAlertsList();
}
function openAlerts() {
  if (!state) return;
  renderAlertsList();
  $('alertsDlg').showModal();
}

// ---------- לוח הבקרה ----------
/** אזורים שהמשתמש פתח נשארים פתוחים גם אחרי ציור מחדש */
const opened = new Set();
const keepOpen = (key) => ({ open: opened.has(key), ontoggle: (e) => { if (e.target.open) opened.add(key); else opened.delete(key); } });

function renderDash() {
  const empty = !state.banks.length && !state.cards.length;
  $('boot').hidden = true;
  $('onboard').hidden = !empty;
  $('dashBody').hidden = empty;
  if (empty) return;
  $('horizonNote').textContent = `תחזית ל-${state.analysis.horizonDays} הימים הקרובים, לכל חשבון בנפרד. ${state.schedule.mode === 'auto' ? 'הבדיקה רצה לבד פעם ביום, כשהמחשב דלוק.' : `הבדיקה רצה לבד בשעות ${state.schedule.times.join(', ')}.`}`;
  renderHero();
  renderAccounts();
  renderCards();
  renderRecurring();
  renderSources();
  if (pendingJump) { document.getElementById(pendingJump)?.scrollIntoView(); pendingJump = null; }
}

function tile(cls, ico, label, value, sub, onclick) {
  return h(onclick ? 'button' : 'div', { type: onclick ? 'button' : null, class: `card tile ${cls}`, onclick },
    h('span', { class: 'ico' }, icon(ico)), h('span', {}, h('span', { class: 'lbl' }, label), h('span', { class: 'val' }, value), h('span', { class: 'sub' }, sub)));
}

function renderHero() {
  const accs = state.analysis.accounts.filter((a) => a.startBalance != null);
  const showTotal = () => { location.hash = '#txns?source=banks'; };
  const n = state.alerts.length;
  const crit = state.alerts.some((a) => a.severity === 'critical');
  const alertsTile = tile(n ? (crit ? 'bad' : 'warn') : 'good', 'bell', 'התראות פעילות', n ? String(n) : 'אין', n ? 'לצפייה ברשימה' : 'הכול תקין', openAlerts);
  if (!accs.length) return void fill($('hero'), alertsTile);
  const next = accs.flatMap((a) => a.events.filter((e) => e.amount < 0)).sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.amount - y.amount))[0];
  const breach = accs.filter((a) => a.firstBreachDate).sort((a, b) => (a.firstBreachDate < b.firstBreachDate ? -1 : 1))[0];
  const lowest = accs.reduce((w, a) => (a.minBalance - a.alertBelow < w.minBalance - w.alertBelow ? a : w));
  const missing = state.analysis.accounts.length - accs.length;
  const goTo = (a) => () => document.getElementById(`acc-${a.accountId}`)?.scrollIntoView();
  fill($('hero'),
    tile('', 'wallet', 'סך יתרות בנק', money(accs.reduce((t, a) => t + a.startBalance, 0)), missing ? `ועוד ${plural(missing, 'חשבון אחד', 'חשבונות')} בלי יתרה` : plural(accs.length, 'חשבון אחד', 'חשבונות'), showTotal),
    tile('', 'card', 'הירידה הקרובה', next ? money(Math.abs(next.amount)) : 'אין', next ? `${dm(next.date)} · ${next.name}` : 'אין ירידות צפויות', next ? goTo(next) : null),
    breach ? tile('bad', 'down', 'מינוס צפוי', dm(breach.firstBreachDate), [`${breach.label}, חסרים `, money(breach.shortfall)], goTo(breach))
      : tile('good', 'shield', 'היתרה הנמוכה הצפויה', money(lowest.minBalance), `${lowest.label}, ב-${dm(lowest.minDate)}`, goTo(lowest)),
    alertsTile);
}

function balanceEntry(a) {
  const src = state.sources.find((x) => x.id === a.accountId);
  if (!src?.lastSuccessAt) {
    return h('div', { class: 'note' }, h('div', { class: 'between' },
      h('div', { class: 'grow' }, h('b', {}, 'עדיין לא נאספו נתונים מהחשבון הזה'), h('p', { class: 'small' }, 'בהגדרות, לחיצה על "בדוק חיבור" תמשוך אותם.')),
      h('a', { class: 'btn primary', href: '#settings/banks' }, 'להגדרות')));
  }
  const fb = feedback();
  const amount = h('input', { id: `bal-${a.accountId}`, type: 'number', inputmode: 'decimal', step: '0.01', required: true });
  const saveBalance = async (val) => { await send('PUT', `/api/settings/sources/${a.accountId}/balance`, { amount: Number(val) }); toast('היתרה נשמרה.'); await load(true); };
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'שמירה');
  const hints = (src.balanceHints ?? []).filter((x, i, arr) => arr.findIndex((y) => y.value === x.value) === i);
  return h('div', { class: 'note' },
    h('div', {}, h('b', {}, 'הבנק לא החזיר יתרה'), h('p', { class: 'small' }, 'מזינים פעם אחת את היתרה שמופיעה באפליקציית הבנק, ומכאן היא תתעדכן לפי התנועות.')),
    h('form', { class: 'cluster', onsubmit: (e) => { e.preventDefault(); act(save, () => saveBalance(amount.value), fb); } },
      h('label', { for: amount.id, class: 'small' }, 'היתרה הנוכחית (₪)'), h('div', { style: 'flex:1 1 140px' }, amount), save),
    hints.length ? h('div', { class: 'stack tight' }, h('p', { class: 'small' }, 'אלה הערכים שהבנק כן החזיר. אם אחד מהם הוא היתרה שלך, אפשר לבחור אותו:'),
      h('div', { class: 'cluster' }, hints.map((x) => btn(ils(x.value), 'small', () => saveBalance(x.value), { title: x.from, fb })))) : null,
    fb.el);
}

function renderAccounts() {
  fill($('accounts'), state.analysis.accounts.map((a) => {
    const known = a.startBalance != null;
    const risky = (e) => e.balanceAfter != null && e.balanceAfter < a.alertBelow;
    const outs = a.events.filter((e) => e.amount < 0).slice(0, 4);
    const bank = state.banks.find((b) => b.id === a.accountId), src = state.sources.find((x) => x.id === a.accountId);
    return h('article', { class: 'card acc', id: `acc-${a.accountId}`, 'aria-label': a.label },
      h('div', { class: 'between' },
        h('div', { class: 'acc-id' }, providerIcon(bank?.provider, a.label),
          h('div', {}, h('h3', {}, a.label), h('p', { class: 'muted small' }, bank?.paused ? 'איסוף מושהה · ' : null, bank?.manualBalance ? 'יתרה ידנית · ' : null, a.balanceAt ? `עודכן ${ago(a.balanceAt)}` : 'אין נתוני יתרה'))),
        h('div', { class: 'acc-sum' }, known ? h('div', { class: `bal${a.startBalance < 0 ? ' neg' : ''}` }, money(a.startBalance)) : null, h('span', { class: `tag ${!known ? '' : a.firstBreachDate ? 'bad' : 'ok'}` }, !known ? 'חסרה יתרה' : a.firstBreachDate ? `מינוס צפוי ב-${dm(a.firstBreachDate)}` : 'אין מינוס צפוי'))),
      !known ? balanceEntry(a) : [
        h('dl', { class: 'kv' },
          h('div', {}, h('dt', {}, 'היתרה הנמוכה'), h('dd', { class: a.minBalance < a.alertBelow ? 'neg' : '' }, money(a.minBalance), h('span', { class: 'when' }, ` ב-${dm(a.minDate)}`))),
          a.firstBreachDate ? h('div', {}, h('dt', {}, 'להפקיד לפחות'), h('dd', {}, money(a.shortfall))) : null,
          a.overdraftLimit ? h('div', {}, h('dt', {}, 'מסגרת אוברדראפט'), h('dd', {}, money(a.overdraftLimit))) : null),
        outs.length ? h('div', { class: 'debits' }, h('h4', {}, 'הירידות הקרובות'),
          outs.map((e) => h('div', { class: `debit${risky(e) ? ' risk' : ''}` },
            h('span', { class: 'd' }, dm(e.date)), h('span', {}, e.name, e.certainty === 'estimated' ? [' ', h('span', { class: 'tag warn' }, 'הערכה')] : null),
            money(e.amount, true), h('span', { class: 'after' }, e.balanceAfter != null ? ['נשאר ', money(e.balanceAfter)] : null)))) : null,
        chartBox(a)],
      a.events.length ? h('details', keepOpen(`events:${a.accountId}`), h('summary', {}, `כל האירועים הצפויים (${a.events.length})`),
        h('div', { class: 'table-wrap' }, table(h('table'), ['אירוע', 'תאריך', 'סכום', 'יתרה אחרי'], a.events.map((e) => ({ cells: [
          h('span', { class: 'cluster' }, e.name, e.certainty === 'estimated' ? h('span', { class: 'tag warn' }, 'הערכה') : e.certainty === 'assumed' && !e.name.includes('טרם') ? h('span', { class: 'tag bad' }, 'טרם ירד') : null),
          dmy(e.date), money(e.amount, true), e.balanceAfter != null ? h('span', { class: risky(e) ? 'neg' : '' }, money(e.balanceAfter)) : null] })))))
        : known ? h('p', { class: 'muted small' }, 'אין אירועים צפויים בתקופה הזו.') : null,
      h('div', { class: 'actions' }, h('a', { class: 'btn small', href: `#txns?source=${a.accountId}` }, 'תנועות'), refreshSource(src),
        bank?.manualBalance ? btn('עדכון יתרה', 'small', () => openBalance(a)) : null, src ? editLink(src) : null));
  }));
}

// ---------- תיקון יתרה שהוזנה ידנית ----------
function openBalance(a) {
  $('balForm').dataset.id = a.accountId;
  $('balTitle').textContent = `עדכון היתרה של ${a.label}`;
  $('balInput').value = a.startBalance ?? '';
  $('balErr').hidden = true;
  $('balDlg').showModal();
  $('balInput').select();
}
$('balForm').addEventListener('submit', (e) => {
  e.preventDefault();
  $('balErr').hidden = true;
  act($('balSave'), async () => {
    await send('PUT', `/api/settings/sources/${$('balForm').dataset.id}/balance`, { amount: Number($('balInput').value) });
    $('balDlg').close();
    toast('היתרה עודכנה.');
    await load(true);
  }, { say: (_k, text) => { if (!$('balDlg').open) return toast(text, 'bad'); $('balErr').textContent = text; $('balErr').hidden = false; } });
});
$('balCancel').onclick = () => $('balDlg').close();

/** הגרף מצויר ברוחב האמיתי של המקום שלו, כדי שהטקסט לא יוקטן */
function chartBox(a) {
  if (a.timeline.length < 2) return null;
  const box = h('div', { class: 'chart-box' });
  let drawn = 0;
  new ResizeObserver(([entry]) => {
    const w = Math.round(entry.contentRect.width);
    if (w && w !== drawn) { drawn = w; fill(box, chart(a, w)); }
  }).observe(box);
  return box;
}

let uid = 0;
function chart(a, W) {
  const H = 150, pl = 8, pr = 8, pt = 14, pb = 24;
  const pts = a.timeline;
  const last = pts.length - 1;
  const vals = pts.map((p) => p.balance).concat([a.alertBelow]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo) * 0.12 || 500;
  lo -= pad; hi += pad;
  const x = (i) => pl + (i / last) * (W - pl - pr); // ציר זמן משמאל לימין, כמקובל בתרשימים
  const y = (v) => pt + (1 - (v - lo) / (hi - lo)) * (H - pt - pb);
  // קו מדרגות
  let d = `M${x(0)},${y(pts[0].balance)}`;
  for (let i = 1; i <= last; i++) d += ` H${x(i)} V${y(pts[i].balance)}`;
  const area = d + ` V${y(lo)} H${x(0)} Z`;
  const id = `c${++uid}`;
  const yT = y(a.alertBelow);
  const svg = s('svg', { class: 'chart', viewBox: `0 0 ${W} ${H}`, style: 'direction:ltr', role: 'img', 'aria-label': `תחזית היתרה של ${a.label}: היום ${ils(a.startBalance)}, הנמוכה ביותר ${ils(a.minBalance)} ב-${dm(a.minDate)}` },
    s('defs', {},
      s('clipPath', { id: `${id}a` }, s('rect', { x: 0, y: 0, width: W, height: yT })),
      s('clipPath', { id: `${id}b` }, s('rect', { x: 0, y: yT, width: W, height: H - yT })),
      s('linearGradient', { id: `${id}g`, x1: 0, y1: 0, x2: 0, y2: 1 }, s('stop', { offset: '0%', style: 'stop-color:var(--accent);stop-opacity:.24' }), s('stop', { offset: '100%', style: 'stop-color:var(--accent);stop-opacity:0' }))));
  for (let k = 0; k <= 3; k++) {
    const gy = y(lo + ((hi - lo) * k) / 3);
    svg.append(s('line', { x1: pl, x2: W - pr, y1: gy, y2: gy, stroke: 'var(--grid)' }));
  }
  const halo = 'paint-order:stroke;stroke:var(--surface);stroke-width:5px;stroke-linejoin:round';
  svg.append(
    s('path', { d: area, fill: `url(#${id}g)`, 'clip-path': `url(#${id}a)` }),
    s('path', { d, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2, 'clip-path': `url(#${id}a)`, 'stroke-linejoin': 'round' }),
    s('path', { d, fill: 'none', stroke: 'var(--bad)', 'stroke-width': 2, 'clip-path': `url(#${id}b)`, 'stroke-linejoin': 'round' }),
    s('line', { x1: pl, x2: W - pr, y1: yT, y2: yT, stroke: 'var(--bad)', 'stroke-dasharray': '4 4' }));
  pts.forEach((p, i) => { if (p.delta !== 0) svg.append(s('circle', { cx: x(i), cy: y(p.balance), r: 3, fill: p.delta < 0 ? 'var(--bad)' : 'var(--good)' })); });
  // ההילה בשכבה נפרדת: בטקסט אחד היא מכסה אותיות כשהכיוון מתחלף באמצע
  for (const style of [halo, '']) svg.append(s('text', { x: W - pr, y: yT - 6, 'text-anchor': 'start', style: `direction:rtl;${style}` }, `גבול: ${ils(a.alertBelow)}`));
  // תוויות ציר X: כמה שנכנס בלי חפיפה
  const step = Math.max(1, Math.ceil(last / Math.max(1, Math.floor(W / 80))));
  for (let i = 0; i <= last; i += step) {
    if (i && i !== last && last - i < step * 0.8) break;
    svg.append(s('text', { x: x(i), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === last ? 'end' : 'middle' }, i === 0 ? 'היום' : dm(pts[i].date)));
  }
  if (last % step) svg.append(s('text', { x: x(last), y: H - 6, 'text-anchor': 'end' }, dm(pts[last].date)));
  const mi = pts.findIndex((p) => p.date === a.minDate);
  if (mi >= 0) svg.append(s('circle', { cx: x(mi), cy: y(a.minBalance), r: 6, fill: 'none', stroke: a.minBalance < a.alertBelow ? 'var(--bad)' : 'var(--accent)', 'stroke-width': 2 }));
  const cross = s('line', { y1: pt, y2: H - pb, stroke: 'var(--muted)', visibility: 'hidden' });
  const tip = s('text', { y: pt + 4, 'text-anchor': 'middle', style: `fill:var(--text);font-size:13px;font-weight:700;${halo}`, visibility: 'hidden' });
  svg.append(cross, tip);
  svg.addEventListener('pointermove', (ev) => {
    const r = svg.getBoundingClientRect();
    const vx = ((ev.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(last, Math.round(((vx - pl) / (W - pl - pr)) * last)));
    const cx = x(i);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    tip.textContent = `${dm(pts[i].date)}: ${ils(pts[i].balance)}`;
    tip.setAttribute('x', Math.min(W - 64, Math.max(64, cx))); tip.setAttribute('visibility', 'visible');
  });
  svg.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); tip.setAttribute('visibility', 'hidden'); });
  return svg;
}

const CARD_STATE = {
  upcoming: ['', 'צפוי'], due: ['warn', 'אמור לרדת'], matched: ['ok', 'ירד'], missing: ['bad', 'לא ירד'], mismatch: ['warn', 'סכום שונה'],
};
function chargeActions(c) {
  const mark = (value) => async () => { await send('POST', '/api/card-charges/confirm', { ...c, state: value }); await load(true); };
  if (c.manualConfirmed || c.manualNotPaid) {
    return btn('ביטול הסימון', 'small', async () => { await send('DELETE', '/api/card-charges/confirm', c); await load(true); }, { title: 'החיוב יחזור לבדיקה אוטומטית' });
  }
  if (!['due', 'missing', 'mismatch'].includes(c.state)) return null;
  return h('div', { class: 'cluster' },
    btn('כבר ירד', 'small', mark('paid'), { title: 'רק אם ראית באתר הבנק שהחיוב ירד. אפשר לבטל.' }),
    btn('לא ירד', 'small', mark('not-paid'), { title: 'אם בדקת באתר הבנק והחיוב עוד לא ירד. אפשר לבטל.' }));
}
function renderCards() {
  const rows = state.analysis.cardCharges;
  if (!rows.length) return void emptyTable($('cardsTable'), state.cards.length ? 'אין חיובי אשראי קרובים.' : 'עוד לא נוספו כרטיסי אשראי. אפשר להוסיף אותם בהגדרות.');
  const bankLabel = new Map(state.banks.map((b) => [b.id, b.label]));
  const actions = rows.map(chargeActions);
  const withActions = actions.some(Boolean);
  table($('cardsTable'), ['כרטיס', 'תאריך חיוב', 'סכום', 'מצב', 'יורד מחשבון', 'עסקאות', ...(withActions ? ['פעולה'] : [])], rows.map((c, i) => {
    const [cls, label] = CARD_STATE[c.state] ?? ['', c.state];
    const ref = c.cardRef && !c.label.includes(c.cardRef) ? h('span', { class: 'muted' }, ' ', h('span', { class: 'ltr' }, `••${c.cardRef}`)) : null;
    return { cells: [h('span', {}, h('b', {}, c.label), ref), dmy(c.date), money(c.amount, true),
      h('div', { class: 'cluster' }, h('span', { class: `tag ${cls}` }, label),
        c.estimated ? h('span', { class: 'tag warn', title: 'כולל עסקאות שעדיין ממתינות לחיוב' }, 'הערכה') : null,
        c.state === 'mismatch' ? h('span', { class: 'muted small' }, 'בבנק: ', money(c.bankAmount)) : null,
        c.matchedByAmount ? h('span', { class: 'muted small', title: 'שם החיוב בבנק היה שונה, וההתאמה נעשתה לפי סכום ותאריך' }, 'זוהה לפי סכום') : null),
      bankLabel.get(c.fundingAccount) || c.fundingAccount,
      h('a', { href: `#txns?${new URLSearchParams({ source: c.sourceId, ref: c.cardRef ?? '', charge: c.date, ...(c.estimated ? { pending: '1' } : {}) })}` }, plural(c.txnCount, 'עסקה אחת', 'עסקאות')), ...(withActions ? [actions[i]] : [])] };
  }));
}

function renderReviewBanner() {
  const pending = state.recurring.filter((r) => r.auto && !r.reviewed);
  const b = $('reviewBanner');
  b.hidden = !pending.length;
  if (!pending.length) return;
  fill(b, h('div', { class: 'between' }, h('div', { class: 'grow' }, h('b', {}, pending.length === 1 ? 'זוהתה הוראה קבועה חדשה' : `זוהו ${pending.length} הוראות קבועות חדשות`), h('p', { class: 'small' }, 'הן כבר נכללות בתחזית. כדי לתקן או למחוק אחת מהן, לוחצים על השם שלה בטבלה.')),
    btn('אישור הכול', 'primary', async () => { await send('POST', '/api/recurring/approve-all'); toast('ההוראות אושרו.'); await load(true); })));
}

function renderDetectInfo() {
  const d = state.detection;
  const box = $('detectInfo');
  const noAuto = !state.recurring.some((r) => r.auto);
  box.hidden = !d?.accounts.length || (!d.needsHistory && !d.nearMisses.length && !noAuto);
  if (box.hidden) return;
  const dismiss = async (body) => { await send('POST', '/api/recurring/dismiss', body); await load(true); };
  const lines = d.accounts.filter((a) => a.txnCount > 0).map((a) => `${a.label}: ${plural(a.txnCount, 'תנועה אחת', 'תנועות')} מתוך ${plural(a.historyDays, 'יום אחד', 'ימים')}`);
  fill(box,
    h('div', {}, h('b', {}, d.needsHistory ? 'צריך עוד היסטוריה כדי לזהות מה חוזר כל חודש' : d.nearMisses.length ? 'יש תנועות שאולי חוזרות, אבל לא בוודאות' : 'לא נמצאו עוד הוצאות והכנסות שחוזרות'),
      h('p', { class: 'small', title: lines.join(' · ') || null }, d.needsHistory ? 'צריך לפחות 3 חודשים. "סרוק היסטוריה" ימשוך אותם מהבנק.' : lines.join(' · '))),
    d.nearMisses.length ? h('details', keepOpen('near'), h('summary', {}, `הצעות להוספה (${d.nearMisses.length})`),
      h('div', { class: 'between' }, h('p', { class: 'small grow' }, 'אפשר להוסיף הצעה כהוראה קבועה ולתקן בה יום וסכום, או להתעלם ממנה.'),
        btn('התעלמות מהכול', 'small', async () => {
          if (await ask('להתעלם מכל ההצעות?', `${plural(d.nearMisses.length, 'הצעה אחת', 'הצעות')} לא יוצגו שוב.`, 'התעלמות')) await dismiss({ keys: d.nearMisses.map((m) => m.key) });
        })),
      h('ul', { class: 'small nearmiss' }, d.nearMisses.map((m) => h('li', {},
        h('div', {}, h('b', {}, m.name), ` · ${m.kind === 'income' ? 'הכנסה' : 'הוצאה'} · בערך `, money(m.amount), ` · ${plural(m.occurrences, 'הופעה אחת', 'הופעות')} ב-${plural(m.months, 'חודש אחד', 'חודשים')}`, h('p', { class: 'muted' }, m.reason)),
        h('div', { class: 'cluster' },
          btn('הוספה', 'small', () => openForm({ name: m.name.replace(/\s*\(כ-.*$/, ''), kind: m.kind, accountId: m.accountId, amount: m.amount, dayOfMonth: m.day, intervalMonths: 1, match: m.match, tolerancePct: 40, graceDays: 4, active: true, note: 'נוספה ידנית מרשימת ההצעות' }, { dismissKey: m.key })),
          btn('התעלמות', 'small ghost', () => dismiss({ key: m.key }))))))) : null);
}

const recFilter = h('input', { type: 'search', 'data-keep': true, 'aria-label': 'חיפוש בהוראות הקבועות', placeholder: 'חיפוש לפי שם או חשבון', oninput: () => renderRecurring() });
const recSum = h('p', { class: 'small grow', role: 'status' });
$('recTools').append(recSum, h('div', { class: 'search' }, recFilter));
const HE_MONTH_LABEL = { tishrei: 'תשרי', heshvan: 'חשוון', kislev: 'כסלו', tevet: 'טבת', shevat: 'שבט', adar1: 'אדר א׳', adar: 'אדר/ב׳', nisan: 'ניסן', iyar: 'אייר', sivan: 'סיוון', tammuz: 'תמוז', av: 'אב', elul: 'אלול' };
function renderRecurring() {
  renderReviewBanner();
  renderDetectInfo();
  const el = $('recTable');
  // בחודש רגיל: הוראה דו-חודשית נספרת בחציה, וחד-פעמית לא נספרת
  const monthly = (kind) => state.recurring.filter((r) => r.active && r.kind === kind && !(r.startDate && r.startDate === r.endDate) && !(r.endDate && r.endDate < state.today)).reduce((t, r) => t + r.amount / r.intervalMonths, 0);
  $('recTools').hidden = !state.recurring.length;
  fill(recSum, 'ממוצע לחודש: נכנסים ', money(monthly('income')), ', יוצאים ', money(monthly('expense')));
  recFilter.parentElement.hidden = state.recurring.length < 8 && !recFilter.value;
  if (!state.recurring.length) return void emptyTable(el, 'עוד אין הכנסות והוצאות קבועות. אפשר לסרוק את ההיסטוריה או להוסיף ידנית.');
  const bankLabel = new Map(state.banks.map((b) => [b.id, b.label]));
  const today = state.today;
  const info = (it) => {
    const occ = state.analysis.occurrences.filter((o) => o.itemId === it.id).sort((a, b) => (a.date < b.date ? -1 : 1));
    return { past: occ.filter((o) => o.date <= today).pop(), next: occ.find((o) => o.date > today && o.state !== 'matched') || occ.find((o) => o.date > today) };
  };
  const words = recFilter.value.toLowerCase().split(/\s+/).filter(Boolean);
  const items = state.recurring.filter((it) => { const text = `${it.name} ${bankLabel.get(it.accountId) ?? ''} ${it.kind === 'income' ? 'הכנסה' : 'הוצאה'} ${it.note}`.toLowerCase(); return words.every((w) => text.includes(w)); });
  if (!items.length) return void emptyTable(el, 'אין הוראה קבועה שמתאימה לחיפוש.');
  const stateTag = (o, kind) => {
    if (!o) return null;
    const map = { matched: ['ok', kind === 'income' ? 'נכנס' : 'ירד'], due: ['warn', 'ממתין'], missing: ['bad', kind === 'income' ? 'לא נכנס' : 'לא ירד'], upcoming: ['', 'צפוי'] };
    const [cls, label] = o.manual ? ['', 'טופל'] : map[o.state] ?? ['', o.state];
    return h('span', { class: 'cluster' }, h('span', { class: `tag ${cls}` }, label), h('span', { class: 'muted small' }, dm(o.date)),
      ['due', 'missing'].includes(o.state) ? btn('סימון כטופל', 'small ghost', () => settle(o.itemId, o.date), { title: 'מפסיק לחכות לתנועה הזו החודש. החודש הבא יחושב כרגיל' }) : null);
  };
  table(el, ['שם', 'סכום', 'סוג', 'חשבון', 'תאריך / יום', 'מחזור אחרון', 'הבא'], items.map((it) => {
    const { past, next } = info(it);
    const once = it.startDate && it.startDate === it.endDate;
    const income = it.kind === 'income';
    return { class: `clickable${it.active ? '' : ' inactive'}`, onclick: (e) => { if (!e.target.closest('button')) openForm(it); }, cells: [
      h('div', { class: 'cluster' }, h('button', { type: 'button', class: 'link', title: 'עריכה', onclick: () => openForm(it) }, it.name),
        once ? h('span', { class: 'tag' }, 'חד-פעמי') : it.intervalMonths > 1 ? h('span', { class: 'muted small' }, it.calendar === 'hebrew' ? (it.intervalMonths === 12 ? 'פעם בשנה עברית' : `כל ${it.intervalMonths} חודשים עבריים`) : it.intervalMonths === 2 ? 'כל חודשיים' : `כל ${it.intervalMonths} חודשים`) : null,
        !it.active ? h('span', { class: 'tag' }, 'לא פעיל') : it.auto && !it.reviewed ? [h('span', { class: 'tag warn' }, 'חדש'), btn('אישור', 'small ghost', async () => { await send('PUT', `/api/recurring/${it.id}`, it); await load(true); })] : null,
        it.endDate && !once ? h('span', { class: 'muted small' }, `${it.endDate < today ? 'הסתיימה' : 'עד'} ${dmy(it.endDate)}`) : null),
      money(income ? it.amount : -it.amount, true), income ? 'הכנסה' : 'הוצאה', bankLabel.get(it.accountId) || it.accountId,
      once ? dmy(it.startDate) : it.calendar === 'hebrew' ? `${it.dayOfMonth} ${HE_MONTH_LABEL[it.hebrewMonth] ?? ''}` : it.dayOfMonth, stateTag(past, it.kind), next ? dm(next.date) : null] };
  }));
}

function renderSources() {
  table($('srcTable'), ['מקור', 'מצב', 'הצלחה אחרונה', 'ניסיון אחרון', 'ניסיונות אחרונים', 'פעולות'], state.sources.map((src) => {
    const tries = src.attempts || [];
    const good = tries.filter((a) => a.ok).length;
    return { cells: [h('span', { class: 'src-name' }, providerIcon(src.provider, src.label), h('b', {}, src.label)),
      src.paused ? h('span', { class: 'tag' }, 'מושהה')
        : isFailed(src) ? h('div', { class: 'stack tight', style: 'justify-items:start' }, h('span', { class: 'tag bad' }, 'נכשל'), h('p', { class: 'small muted', style: 'white-space:pre-line;max-width:52ch' }, src.lastError))
        : src.lastSuccessAt ? h('span', { class: 'tag ok' }, 'תקין') : h('span', { class: 'tag' }, 'עוד לא נאסף'),
      ago(src.lastSuccessAt), ago(src.lastAttemptAt),
      tries.length ? h('span', { class: 'dots', role: 'img', 'aria-label': `${good} מתוך ${tries.length} הצליחו` }, tries.map((a) => h('span', { class: `dot ${a.ok ? 'ok' : 'bad'}`, title: `${ago(a.at)}: ${a.ok ? 'הצליח' : `נכשל (${a.errorType})`}` }))) : null,
      h('div', { class: 'cluster' }, refreshSource(src), src.failureScreenshotAvailable && failing(src) ? failureShot(src, 'צילום הכשל') : null, editLink(src))] };
  }));
  renderRuns();
}

const TRIGGERS = { auto: 'אוטומטי', manual: 'ידני', 'manual-one': 'רענון של מקור אחד', 'manual-failed': 'ניסיון חוזר', 'pre-debit': 'לפני חיוב אשראי', api: 'תוכנה אחרת', cli: 'שורת פקודה', demo: 'הדגמה' };
const CHANNELS = { desktop: 'המסך', email: 'המייל', whatsapp: 'הוואטסאפ' };
/** מה קרה בכל איסוף, כולל הודעות שלא יצאו. בלי זה כשל בשליחה נראה רק ביומן */
function renderRuns() {
  const label = new Map(state.sources.map((x) => [x.id, x.label]));
  fill($('runsBox'), state.runs.length ? h('details', keepOpen('runs'), h('summary', {}, 'האיסופים האחרונים'), h('div', { class: 'card' }, h('div', { class: 'table-wrap' },
    table(h('table'), ['מתי', 'סוג', 'תוצאה', 'הודעות'], state.runs.map((r) => {
      const src = r.summary?.sources ?? [], bad = src.filter((x) => !x.ok && !x.skipped), ch = r.summary?.channels;
      const lost = (ch?.failed ?? []).filter((x) => CHANNELS[x.name]);
      return { cells: [h('span', { title: new Date(r.startedAt).toLocaleString('he-IL') }, ago(r.startedAt)), TRIGGERS[r.trigger] ?? r.trigger,
        !r.finishedAt ? h('span', { class: 'tag' }, 'לא הסתיים') : bad.length ? h('span', { class: 'cluster' }, h('span', { class: 'tag bad' }, 'נכשל חלקית'), h('span', { class: 'small' }, bad.map((x) => label.get(x.sourceId) ?? x.sourceId).join(', ')))
          : r.ok ? h('span', { class: 'tag ok' }, src.length && src.every((x) => x.skipped) ? 'כבר היה עדכני' : 'הצליח') : h('span', { class: 'tag bad' }, 'נכשל'),
        lost.length ? h('span', { class: 'small neg' }, lost.map((x) => `ההודעה ל${CHANNELS[x.name]} לא נשלחה: ${x.error}`).join('\n')) : r.summary?.notified ? plural(r.summary.notified, 'נשלחה התראה אחת', 'התראות נשלחו') : null] };
    }))))) : null);
}

// ---------- טופס הוראה קבועה ----------
const dlg = $('dlg'), form = $('form');
function syncOneTime() {
  const once = form.elements.oneTime.checked;
  const hebrew = form.elements.calendar.value === 'hebrew';
  const months = !once && Number(form.elements.intervalMonths.value) > 1;
  $('oneTimeBox').hidden = !once || hebrew; $('hebrewBox').hidden = !hebrew; $('anchorBox').hidden = !months || hebrew;
  $('dayBox').hidden = once || hebrew; $('freqBox').hidden = once; $('startBox').hidden = once; $('endBox').hidden = once;
  form.elements.oneTimeDate.disabled = !once || hebrew; form.elements.oneTimeDate.required = once && !hebrew;
  for (const n of ['hebrewDay', 'hebrewMonth', 'hebrewYear']) { form.elements[n].disabled = !hebrew; form.elements[n].required = hebrew; }
  form.elements.anchorMonth.disabled = !months || hebrew; form.elements.anchorMonth.required = months && !hebrew;
  if (months && !hebrew && !form.elements.anchorMonth.value) form.elements.anchorMonth.value = state.today.slice(0, 7);
  // שדה מוסתר ולא תקין חוסם שליחה בלי הסבר, ולכן הוא כבוי ולא רק מוסתר
  form.elements.dayOfMonth.disabled = once || hebrew;
  for (const [v, label] of [['1', 'כל חודש'], ['2', 'כל חודשיים'], ['3', 'כל 3 חודשים'], ['6', 'כל חצי שנה'], ['12', 'פעם בשנה']]) {
    const option = [...form.elements.intervalMonths.options].find((o) => o.value === v);
    if (option) option.textContent = hebrew ? `${label} עבריים` : label;
  }
}
form.elements.oneTime.addEventListener('change', syncOneTime);
form.elements.intervalMonths.addEventListener('change', syncOneTime);
form.elements.calendar.addEventListener('change', syncOneTime);
// שדה לא תקין בתוך אזור סגור: פותחים אותו כדי שהדפדפן יוכל להצביע עליו
form.addEventListener('invalid', (e) => { const d = e.target.closest('details'); if (d) d.open = true; }, true);

/** המועד הקרוב של ההוראה, ומועדים שסומנו כטופלו, עם אפשרות לדלג או לבטל */
function renderSkips(id) {
  const occ = state.analysis.occurrences.filter((o) => o.itemId === id).sort((a, b) => (a.date < b.date ? -1 : 1));
  const next = occ.find((o) => o.state !== 'matched'), done = occ.filter((o) => o.manual);
  const change = (o, on) => async () => { await send(on ? 'POST' : 'DELETE', `/api/recurring/${id}/settle`, { date: o.date }); await load(true); renderSkips(id); };
  const row = (text, action) => h('div', { class: 'between' }, h('span', { class: 'grow' }, text), action);
  $('skipBox').hidden = !next && !done.length;
  fill($('skipBox'), next ? row(`המועד הקרוב: ${dmy(next.date)}`, btn(next.date > state.today ? 'דילוג על המועד הזה' : 'סימון כטופל', 'small', change(next, true), { title: 'לא ייספר בתחזית. המועדים הבאים לא משתנים' })) : null,
    done.map((o) => row(`${dmy(o.date)}: ${o.date > state.today ? 'דילוג' : 'טופל'}`, btn('ביטול הסימון', 'small', change(o, false)))));
}

/** fresh = הוראה חדשה שהטופס שלה מלא מראש. dismissKey = הצעה שתוסר מהרשימה אחרי השמירה */
function openForm(it, { dismissKey, fresh = !!dismissKey } = {}) {
  if (!state.banks.length) return toast('כדי להוסיף הוראה קבועה צריך קודם חשבון בנק.', 'bad');
  form.reset();
  form.querySelectorAll('[data-extra]').forEach((o) => o.remove());
  form.dataset.dismissKey = dismissKey || '';
  $('formErr').hidden = true;
  $('recMore').open = false;
  const known = !it || state.banks.some((b) => b.id === it.accountId);
  fill(form.elements.accountId, known ? null : h('option', { value: '' }, 'בחירת חשבון'), state.banks.map((b) => h('option', { value: b.id }, b.label)));
  const edit = it && !fresh;
  $('dlgTitle').textContent = edit ? 'עריכת הוראה קבועה' : 'הוראה קבועה חדשה';
  form.dataset.id = edit ? it.id : '';
  $('delBtn').hidden = $('dupBtn').hidden = !edit;
  $('skipBox').hidden = true;
  if (edit) renderSkips(it.id);
  if (it) {
    for (const k of ['name', 'kind', 'amount', 'dayOfMonth', 'match', 'graceDays', 'note']) form.elements[k].value = it[k] ?? '';
    form.elements.accountId.value = known ? it.accountId : '';
    // ערך שלא ברשימה (נקבע בזיהוי אוטומטי) נוסף אליה, אחרת השמירה הייתה מאפסת אותו
    for (const [k, text] of [['intervalMonths', (v) => `כל ${v} חודשים`], ['tolerancePct', (v) => `עד ${v}%`]]) {
      const sel = form.elements[k];
      if (![...sel.options].some((o) => o.value === String(it[k]))) sel.append(h('option', { value: it[k], 'data-extra': true }, text(it[k])));
      sel.value = String(it[k]);
    }
    form.elements.active.checked = it.active;
    const once = !!(it.startDate && it.startDate === it.endDate);
    form.elements.oneTime.checked = once;
    form.elements.oneTimeDate.value = once ? it.startDate : '';
    form.elements.startDate.value = once ? '' : it.startDate ?? '';
    form.elements.endDate.value = once ? '' : it.endDate ?? '';
    form.elements.anchorMonth.value = it.anchorMonth ?? '';
    form.elements.calendar.value = it.calendar ?? 'gregorian';
    form.elements.hebrewDay.value = String(it.dayOfMonth ?? '');
    form.elements.hebrewMonth.value = it.hebrewMonth ?? 'tishrei';
    form.elements.hebrewYear.value = String(it.hebrewYear ?? '');
  }
  if (!it?.hebrewYear) {
    const now = new Date(`${state.today}T12:00:00Z`);
    form.elements.hebrewYear.value = new Intl.DateTimeFormat('en-u-ca-hebrew-nu-latn', { timeZone: 'UTC', year: 'numeric' }).formatToParts(now).find((p) => p.type === 'year')?.value ?? '';
  }
  syncOneTime();
  dlg.showModal();
}
form.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = form.elements;
  const body = {
    name: f.name.value, kind: f.kind.value, accountId: f.accountId.value, amount: Number(f.amount.value), dayOfMonth: f.calendar.value === 'hebrew' ? Number(f.hebrewDay.value) : Number(f.dayOfMonth.value),
    calendar: f.calendar.value, hebrewMonth: f.calendar.value === 'hebrew' ? f.hebrewMonth.value : null, hebrewYear: f.calendar.value === 'hebrew' ? Number(f.hebrewYear.value) : null, oneTime: f.oneTime.checked,
    intervalMonths: Number(f.intervalMonths.value), anchorMonth: Number(f.intervalMonths.value) > 1 ? f.anchorMonth.value : null, match: f.match.value.trim() || null,
    tolerancePct: Number(f.tolerancePct.value), graceDays: Number(f.graceDays.value), active: f.active.checked, startDate: f.startDate.value || null, endDate: f.endDate.value || null, note: f.note.value,
  };
  if (f.oneTime.checked && f.calendar.value === 'gregorian') {
    // חד-פעמי = אירוע אחד בדיוק: תאריך התחלה = תאריך סיום = התאריך שנבחר
    const d = f.oneTimeDate.value;
    Object.assign(body, { startDate: d, endDate: d, dayOfMonth: Number(d.slice(8, 10)), intervalMonths: 1, anchorMonth: null });
  }
  $('formErr').hidden = true;
  act($('saveBtn'), async () => {
    const { id, dismissKey } = form.dataset;
    await send(id ? 'PUT' : 'POST', id ? `/api/recurring/${id}` : '/api/recurring', body);
    dlg.close();
    toast('נשמר.');
    if (dismissKey) await send('POST', '/api/recurring/dismiss', { key: dismissKey });
    await load(true);
  }, { say: (_kind, text) => { if (!dlg.open) return toast(text, 'bad'); $('formErr').textContent = text; $('formErr').hidden = false; } });
});
$('cancelBtn').onclick = () => dlg.close();
$('addBtn').onclick = () => openForm(null);
$('dupBtn').onclick = () => {
  const it = state.recurring.find((r) => String(r.id) === form.dataset.id);
  dlg.close();
  if (it) openForm({ ...it, name: `${it.name.slice(0, 73)} (עותק)` }, { fresh: true });
};
// מחיקה שאפשר לבטל לא צריכה שאלת אישור
async function removeRecurring(it) {
  await send('DELETE', `/api/recurring/${it.id}`);
  dlg.close();
  toast(`"${it.name}" הוסרה מההוראות הקבועות.`, 'ok', async () => { await send('POST', '/api/recurring', it); await load(true); });
  await load(true);
}
$('delBtn').onclick = (e) => act(e.currentTarget, () => removeRecurring(state.recurring.find((r) => String(r.id) === form.dataset.id) ?? { id: form.dataset.id, name: 'ההוראה' }));

// ---------- פעולות ----------
const startRun = (body) => async () => { await send('POST', '/api/run', body); await tick(); };
$('runBtn').onclick = (e) => act(e.currentTarget, startRun({}));
$('runFailedBtn').onclick = (e) => act(e.currentTarget, startRun({ failedOnly: true }));
$('cancelRunBtn').onclick = (e) => act(e.currentTarget, async () => { await send('POST', '/api/run/cancel'); await tick(); });

$('detectBtn').onclick = (e) => act(e.currentTarget, async () => {
  const say = (kind, text) => { const m = $('detectMsg'); m.hidden = !text; m.className = `msg ${kind}`; m.textContent = text; };
  const found = (n) => (n ? `נמצאו ${plural(n, 'הוראה קבועה חדשה אחת', 'הוראות קבועות חדשות')}.` : 'לא נמצאו הוראות קבועות חדשות.');
  try {
    if (state.detection?.needsHistory) {
      // אין מספיק היסטוריה: מושכים אותה מהבנקים (כמה דקות), ואז מזהים
      say('', 'מושך היסטוריה מהבנקים. זה יכול לקחת כמה דקות.');
      const { jobId } = await send('POST', '/api/recurring/backfill');
      const j = await waitJob(jobId, (x) => { if (x.message) say('', x.message); });
      if (j.state === 'error') throw new Error(j.error);
      const partial = j.result.failed + j.result.skipped;
      say(partial ? '' : 'ok', found(j.result.added) + (partial ? ` ${plural(partial, 'בנק אחד', 'בנקים')} לא נסרקו, והסיבה מופיעה ב"מצב איסוף הנתונים".` : ''));
    } else {
      say('', 'סורק…');
      say('ok', found((await send('POST', '/api/recurring/detect')).added));
    }
    await load(true);
  } catch (err) { say('bad', err.message); }
});

$('bellBtn').onclick = openAlerts;
$('statusPill').onclick = openAlerts;
$('alertsClose').onclick = () => $('alertsDlg').close();
$('skip').onclick = () => $('pageTitle').focus();

// ---------- ניווט ----------
let shown = null;
function route() {
  const settings = inSettings(), txns = inTxns();
  const view = settings ? 'settings' : txns ? 'txns' : 'dash';
  const moved = shown !== view;
  $('dashView').hidden = view !== 'dash';
  $('txnsView').hidden = !txns;
  $('settingsView').hidden = !settings;
  for (const [id, on] of [['navDash', view === 'dash'], ['navTxns', txns], ['navSettings', settings]]) { if (on) $(id).setAttribute('aria-current', 'page'); else $(id).removeAttribute('aria-current'); }
  $('pageTitle').textContent = settings ? 'הגדרות' : txns ? 'תנועות' : 'לוח בקרה';
  document.title = `${$('pageTitle').textContent} · CashWatch`;
  if (moved && shown) { scrollTo({ top: 0, behavior: 'instant' }); $('pageTitle').focus({ preventScroll: true }); }
  const first = !shown;
  shown = view;
  if (settings) renderSettings($('settingsView'), location.hash.split('/')[1], moved, location.hash.split('/')[2]);
  if (txns) showTxns();
  updateSubtitle();
  if (!moved && !first && settings) return;
  tick(true);
}
addEventListener('hashchange', route);
route();

// פעילות ממשית בדשבורד מאריכה את טיימר הנעילה; polling תקופתי לא נחשב שימוש.
let lastActivitySent = 0;
const reportActivity = () => {
  if (!state || state.locked || Date.now() - lastActivitySent < 30_000) return;
  lastActivitySent = Date.now();
  void send('POST', '/api/activity').catch(() => {});
};
for (const type of ['pointerdown', 'keydown', 'touchstart', 'wheel']) document.addEventListener(type, reportActivity, { passive: true });
