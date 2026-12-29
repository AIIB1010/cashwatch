import { h, fill, money, ago, dmy, plural, isFailed, api, send, sleep, waitJob, toast, feedback, act, btn, ask, field, avatar, providerIcon, logosChanged, saveFile, copy, failureShot } from './ui.js';

let S = null;
let root = null;
const jobView = new Map(); // sourceId -> () => Node

const tag = (cls, text) => h('span', { class: `tag ${cls}` }, text);
const inp = (attrs = {}) => h('input', { autocomplete: 'off', ...attrs, placeholder: attrs.placeholder ?? ' ' });
/** שדה שלא מתמלא לבד מסיסמאות שמורות בדפדפן: ננעל עד שנכנסים אליו */
const plainInput = (attrs = {}) => inp({ readonly: true, onfocus: (e) => e.target.removeAttribute('readonly'), ...attrs });
function secretInput(attrs = {}) {
  const input = plainInput({ type: 'password', autocomplete: 'new-password', dir: 'ltr', ...attrs });
  const toggle = h('button', { type: 'button', 'aria-pressed': 'false', 'aria-label': 'הצגת הסיסמה', onclick: () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'הסתרה' : 'הצגה';
    toggle.setAttribute('aria-pressed', String(show));
  } }, 'הצגה');
  return Object.assign(h('span', { class: 'pwd' }, input, toggle), { input });
}
const KEEP = '•••••• שמורה. ריק = בלי שינוי';
const check = (input, ...text) => h('label', { class: 'check' }, input, h('span', {}, text));
const switchBox = (input, text, cls = '') => h('label', { class: `switch ${cls}` }, input, h('span', { class: 'slider' }), h('span', {}, text));
const options = (list, selected) => list.map(([value, text]) => h('option', { value, selected: value === selected }, text));
const actions = (...kids) => h('div', { class: 'actions' }, kids);
const external = (href, text, cls) => h('a', { class: cls, href, target: '_blank', rel: 'noopener noreferrer' }, text);
const providerName = (id) => S.providers.find((p) => p.id === id)?.name ?? id;
const PINGWA_JOIN_URL = 'https://wa.me/48697317731?text=join';

// ---------------------------------------------------------------- מבנה הדף
const SECTIONS = [
  ['banks', 'חשבונות בנק', () => sourcesSection('bank')],
  ['cards', 'כרטיסי אשראי', () => sourcesSection('card')],
  ['alerts', 'התראות', notificationsSection],
  ['general', 'כללי', generalSection],
  ['backup', 'גיבוי ושחזור', backupSection],
  ['security', 'אבטחה', securitySection],
  ['updates', 'עדכונים', updatesSection],
  ['api', 'חיבור לתוכנות אחרות', apiSection],
  ['log', 'יומן', logSection],
];
/** כל אזור בהגדרות נראה אותו דבר: כותרת, הסבר ופעולה בראש, ומתחתם כרטיס */
const section = (id, desc, action, ...kids) => h('section', { id: `s-${id}`, 'aria-labelledby': `t-${id}` },
  h('div', { class: 'between' }, h('div', { class: 'stack tight grow' }, h('h2', { id: `t-${id}` }, SECTIONS.find((x) => x[0] === id)[1]), desc ? h('p', { class: 'muted small' }, desc) : null), action), kids);
const duo = (...kids) => h('div', { class: 'duo' }, kids);
const card = (...kids) => h('div', { class: 'card stack' }, kids);

const scrollToSection = (target) => document.getElementById(`s-${target}`)?.scrollIntoView();

/** fresh = כניסה לדף (טוענים מחדש). אחרת רק עוברים לאזור, בלי למחוק מה שהוקלד */
export async function renderSettings(el, target, fresh, sourceId) {
  root = el;
  if (!fresh && S) { scrollToSection(target); return openById(sourceId); }
  if (!root.children.length) fill(root, h('div', { class: 'stack', 'aria-busy': 'true' }, h('span', { class: 'sr' }, 'טוען הגדרות…'), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton tall' })));
  try {
    await reload();
    if (target) scrollToSection(target);
    openById(sourceId);
  } catch (e) {
    S = null;
    if (e.locked) return void fill(root); // מסך הנעילה מוצג מעל
    fill(root, h('div', { class: 'note bad' }, h('div', { class: 'between' }, h('div', { class: 'grow' }, h('b', {}, 'ההגדרות לא נטענו'), h('p', { class: 'small' }, e.message)),
      btn('ניסיון חוזר', '', () => renderSettings(el, target, true)))));
  }
}

/** קישור ישיר לעריכה של חשבון: ‎#settings/banks/<מזהה>. הכתובת מתקצרת כדי שרענון לא יפתח שוב את החלון */
function openById(id) {
  const src = id && S?.sources.find((x) => x.id === id);
  if (!id) return;
  history.replaceState(null, '', location.hash.split('/').slice(0, 2).join('/'));
  if (src && S.editable && !document.querySelector('dialog[open]')) openSourceDialog(src.kind, src);
}

const refresh = async () => { S = await api('/api/settings'); };
async function reload() { await refresh(); draw(); }
/** מחליף אזורים בודדים, כדי שמה שהוקלד באזורים אחרים לא יימחק */
async function redraw(...ids) {
  await refresh();
  for (const id of ids) document.getElementById(`s-${id}`)?.replaceWith(SECTIONS.find((x) => x[0] === id)[2]());
  spy();
}

let observer = null;
/** מסמן בסרגל את האזור שנמצא עכשיו על המסך */
function spy() {
  observer?.disconnect();
  observer = new IntersectionObserver((entries) => {
    const hit = entries.find((e) => e.isIntersecting);
    if (!hit) return;
    for (const a of root.querySelectorAll('.tabs a')) {
      const on = `s-${a.dataset.section}` === hit.target.id;
      if (!on) { a.removeAttribute('aria-current'); continue; }
      a.setAttribute('aria-current', 'true');
      // במסך צר הסרגל נגלל לצדדים: מביאים את הפעיל למרכז, בלי להפריע לגלילה של הדף
      const nav = a.parentElement, [n, r] = [nav, a].map((x) => x.getBoundingClientRect());
      nav.scrollBy({ left: (r.left + r.right - n.left - n.right) / 2 });
    }
  }, { rootMargin: '-90px 0px -65% 0px' });
  root.querySelectorAll('section').forEach((x) => observer.observe(x));
}

function draw() {
  fill(root,
    h('nav', { class: 'tabs', 'aria-label': 'אזורים בהגדרות' }, SECTIONS.map(([id, title]) => h('a', { href: `#settings/${id}`, 'data-section': id, onclick: () => scrollToSection(id) }, title))),
    !S.editable ? h('div', { class: 'note' }, 'מצב הדגמה: ההגדרות מוצגות לקריאה בלבד.') : null,
    S.legacySecretsFile ? cleanupNote('נמצא קובץ secrets.yaml עם סיסמאות בטקסט גלוי',
      'הוא נשאר מהגרסאות הראשונות. הסיסמאות כבר שמורות מוצפנות, אז הקובץ מיותר, וכל מי שמגיע אליו יכול לקרוא אותן.', 'מחיקת הקובץ',
      ['למחוק לצמיתות את secrets.yaml?', 'הסיסמאות השמורות בתוכנה לא נפגעות.'], '/api/settings/legacy-secrets/delete') : null,
    S.legacyDiagnostics ? cleanupNote(`נמצאו ${plural(S.legacyDiagnostics, 'קובץ אבחון אחד', 'קובצי אבחון')} לא מוצפנים מגרסאות קודמות`,
      'אלה צילומי מסך של כשלים ונתוני אבחון, ויכולים להופיע בהם פרטי חשבון. קבצים חדשים נשמרים מוצפנים.', 'מחיקת הקבצים',
      ['למחוק לצמיתות את קובצי האבחון הישנים?', 'הנתונים וההגדרות לא נפגעים.'], '/api/settings/legacy-diagnostics/delete') : null,
    SECTIONS.map(([, , build]) => build()));
  spy();
}

function cleanupNote(title, text, action, [question, detail], path) {
  const box = h('div', { class: 'note warn' }, h('div', {}, h('b', {}, title), h('p', { class: 'small' }, text)),
    actions(btn(action, 'danger', async () => { if (!await ask(question, detail, 'מחיקה', { danger: true })) return; await send('POST', path); box.remove(); toast('נמחק.'); })));
  return box;
}

// ---------------------------------------------------------------- מקורות
function sourcesSection(kind) {
  const bank = kind === 'bank';
  const list = S.sources.filter((x) => x.kind === kind);
  const bankLabel = new Map(S.sources.filter((x) => x.kind === 'bank').map((b) => [b.id, b.label]));
  const noBank = !bank && !bankLabel.size;
  return section(bank ? 'banks' : 'cards',
    bank ? 'פרטי ההתחברות נשמרים מוצפנים במחשב הזה, ונשלחים רק לאתר הבנק או חברת האשראי.' : 'מספיק להוסיף כל חברת אשראי פעם אחת. כל הכרטיסים שלה יזוהו לבד.',
    h('button', { type: 'button', class: `btn${list.length || noBank ? '' : ' primary'}`, disabled: !S.editable || noBank, onclick: () => openSourceDialog(kind, null) }, bank ? 'הוספת בנק' : 'הוספת כרטיס אשראי'),
    card(list.length ? list.map((src) => sourceRow(src, bankLabel)) : h('p', { class: 'empty' }, bank ? 'עוד לא נוסף חשבון בנק.' : noBank ? 'קודם מוסיפים חשבון בנק, כי ממנו יורד החיוב של הכרטיס.' : 'עוד לא נוסף כרטיס אשראי.')));
}

function sourceRow(src, bankLabel) {
  const st = src.status;
  const failed = isFailed(st) && !src.paused;
  const pause = async () => {
    await send('PUT', `/api/settings/sources/${src.id}/paused`, { paused: !src.paused });
    toast(src.paused ? `${src.label} חזר לאיסוף האוטומטי.` : `${src.label} מושהה. הוא לא ייאסף עד שתחזיר אותו.`);
    await redraw('banks', 'cards');
  };
  const jobBox = h('div', { class: 'job', role: 'status', 'data-job': src.id }, jobView.get(src.id)?.());
  return h('div', { class: 'src-row' },
    h('div', { class: 'acc-id' }, providerIcon(src.provider, src.label),
      h('div', {},
        h('div', { class: 'cluster' }, h('h3', {}, src.label), h('span', { class: 'muted small' }, [providerName(src.provider), src.kind === 'card' ? `יורד מ${bankLabel.get(src.fundingAccount) ?? 'חשבון שלא נמצא'}` : null].filter(Boolean).join(' · ')),
          src.paused ? tag('warn', 'מושהה') : failed ? tag('bad', 'האיסוף האחרון נכשל') : st?.lastSuccessAt ? tag('ok', `נאסף ${ago(st.lastSuccessAt)}`) : tag('', 'עוד לא נאסף'),
          failed && st.failureScreenshotAvailable ? failureShot(src) : null))),
    h('div', { class: 'cluster' },
      btn('בדוק חיבור', failed || !st?.lastSuccessAt ? '' : 'small', () => startJob(src, 'test'), { title: 'אוסף עכשיו נתונים מהמקור הזה' }),
      btn(failed ? 'פתח אימות' : 'כניסה ראשונה', failed || !st?.lastSuccessAt ? 'primary' : 'small', () => startJob(src, 'browser-login'),
        { title: failed ? 'פותח בחלון דפדפן את הדף שבו האיסוף נכשל, כדי להשלים אימות או כניסה' : 'פותח חלון דפדפן להתחברות חד-פעמית, כולל קוד אימות. אחריה הבנק זוכר את המחשב' }),
      h('button', { type: 'button', class: `btn${failed || !st?.lastSuccessAt ? '' : ' small'}`, disabled: !S.editable, onclick: () => openSourceDialog(src.kind, src) }, 'עריכה'),
      src.provider === 'oneZero' ? btn(src.credentials.present.otpLongTermToken ? 'אימות מחדש ב-SMS' : 'אימות ב-SMS', src.credentials.present.otpLongTermToken ? 'small' : 'primary', () => otpDialog(src)) : null,
      S.editable ? btn(src.paused ? 'חידוש' : 'השהיה', 'small ghost', pause, { title: src.paused ? 'מחזיר לאיסוף האוטומטי' : 'מפסיק את האיסוף האוטומטי. הנתונים שנאספו נשארים' }) : null),
    failed && !jobView.has(src.id) ? h('div', { class: 'job note bad small', style: 'white-space:pre-line' }, st.lastError) : null,
    jobBox);
}

/** One Zero: שליחת קוד ואז הקלדה שלו. הקוד הופך לטוקן שנשמר מוצפן */
async function otpDialog(src) {
  await send('POST', `/api/settings/sources/${src.id}/otp`);
  const code = inp({ inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '\\d{4,8}', required: true, dir: 'ltr', autofocus: true });
  const fb = feedback();
  const ok = h('button', { type: 'submit', class: 'btn primary' }, 'אימות');
  const dlg = h('dialog', { class: 'compact', 'aria-labelledby': 'otpTitle' }, h('form', { method: 'dialog', class: 'stack', onsubmit: (e) => {
    e.preventDefault();
    act(ok, async () => {
      await send('POST', `/api/settings/sources/${src.id}/otp/verify`, { code: code.value.trim() });
      dlg.close();
      toast('האימות נשמר. מעכשיו הכניסה אוטומטית.');
      await redraw('banks', 'cards');
    }, fb);
  } },
    h('h2', { id: 'otpTitle' }, `אימות ${src.label}`), h('p', { class: 'small muted' }, 'הבנק שלח עכשיו קוד ב-SMS לטלפון ששמור בפרטי ההתחברות. הקוד תקף לכמה דקות.'), field('הקוד מההודעה', code), fb.el,
    h('div', { class: 'actions' }, btn('שליחת קוד חדש', 'ghost', async () => { await send('POST', `/api/settings/sources/${src.id}/otp`); code.value = ''; fb.say('ok', 'נשלח קוד חדש.'); }, { fb }), h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, 'ביטול'), ok)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

function setJob(id, build) {
  jobView.set(id, build);
  const box = document.querySelector(`[data-job="${CSS.escape(id)}"]`);
  if (box) fill(box, build());
}

async function startJob(src, what) {
  const waiting = (text) => () => h('div', { class: 'note small' }, h('span', { class: 'cluster' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), text));
  const failure = (text) => () => h('div', { class: 'note bad small', style: 'white-space:pre-line' }, text);
  try {
    setJob(src.id, waiting('מתחיל…'));
    const { jobId } = await send('POST', `/api/settings/sources/${src.id}/${what}`);
    const job = await waitJob(jobId, (j) => { if (j.state === 'running') setJob(src.id, waiting(j.message || (what === 'test' ? 'בודק חיבור. זה יכול לקחת כמה דקות.' : 'פותח חלון דפדפן…'))); });
    setJob(src.id, job.state === 'error' ? failure(job.error) : () => jobResult(job));
    await redraw('banks', 'cards');
  } catch (e) { setJob(src.id, failure(e.message)); }
}

function jobResult(j) {
  const r = j.result ?? {};
  const patterns = r.newPatterns ? h('p', {}, `זוהו ${plural(r.newPatterns, 'הוראה קבועה חדשה אחת', 'הוראות קבועות חדשות')}. אפשר לאשר אותן בלוח הבקרה.`) : null;
  if (j.kind === 'login') return h('div', { class: 'note ok small' }, h('b', {}, j.message), patterns);
  return h('div', { class: 'note ok small' }, h('b', {}, 'החיבור תקין והנתונים נשמרו.'),
    r.balanceMissing ? h('p', {}, 'הבנק לא החזיר יתרה. בלוח הבקרה, בכרטיס של החשבון, אפשר לבחור או להזין אותה פעם אחת. ', h('a', { href: '#' }, 'ללוח הבקרה')) : null,
    patterns,
    r.accounts.map((a) => h('div', {}, h('b', {}, a.account), a.balance != null ? [' · יתרה ', money(a.balance)] : null, ` · ${plural(a.txnCount, 'תנועה אחת', 'תנועות')}`, a.pending ? ` (מהן ${a.pending} ממתינות)` : null, a.from ? ` · ${dmy(a.from)} עד ${dmy(a.to)}` : null,
      a.latest.length ? h('ul', { class: 'muted' }, a.latest.map((t) => h('li', {}, `${dmy(t.date)} `, money(t.amount), ' ', h('bdi', {}, t.description)))) : null)));
}

function openSourceDialog(kind, src) {
  const bank = kind === 'bank';
  const banks = S.sources.filter((x) => x.kind === 'bank');
  const providers = S.providers.filter((p) => p.kind === kind);
  const dlg = h('dialog', { 'aria-labelledby': 'srcTitle' });
  const fb = feedback();
  fb.el.setAttribute('role', 'alert');
  const provSel = h('select', { disabled: !!src }, options(providers.map((p) => [p.id, p.name]), src?.provider));
  const label = inp({ value: src?.label ?? '', maxlength: 60, dir: 'auto', placeholder: bank ? 'הפועלים משותף' : 'ישראכרט שלי' });
  const credBox = h('div', { class: 'fields' });
  const note = h('p', { class: 'muted small' });
  let credInputs = {};

  const drawCreds = () => {
    const p = providers.find((x) => x.id === provSel.value);
    credInputs = {};
    fill(credBox, p.fields.map((f) => {
      const have = src?.credentials?.present?.[f.key];
      const attrs = { required: !f.optional && !have };
      const control = f.secret ? secretInput({ ...attrs, placeholder: have ? KEEP : null }) : plainInput({ ...attrs, dir: 'auto', value: src?.credentials?.values?.[f.key] ?? '', name: `cw-${f.key}` });
      credInputs[f.key] = control.input ?? control;
      return field(f.label + (f.optional ? ' (לא חובה)' : ''), control, f.hint);
    }));
    note.textContent = p.note ?? '';
    note.hidden = !p.note;
  };
  provSel.addEventListener('change', drawCreds);

  const alertBelow = inp({ type: 'number', step: 'any', value: src?.alertBelow ?? 0 });
  const overdraft = inp({ type: 'number', step: 'any', min: 0, value: src?.overdraftLimit ?? 0 });
  // חשבון למעקב מוצג רק כשהבנק החזיר כמה חשבונות באותה כניסה, או כשכבר נבחר אחד
  const numbers = [...new Set([...(src?.accounts ?? []), src?.accountNumber].filter(Boolean))];
  const digits = (n) => n.replace(/\D/g, '');
  const current = numbers.find((n) => src.accountNumber && digits(n).endsWith(digits(src.accountNumber))) ?? '';
  const account = bank && numbers.length && (numbers.length > 1 || src.accountNumber) ? h('select', {}, options([['', 'בחירה אוטומטית'], ...numbers.map((n) => [n, n])], current)) : null;
  const funding = h('select', { required: true }, options(banks.map((b) => [b.id, b.label]), src?.fundingAccount));
  const billingDay = inp({ type: 'number', inputmode: 'numeric', min: 1, max: 31, value: src?.billingDay ?? '', placeholder: 'מזוהה לבד' });
  const chargeMatch = inp({ value: src?.chargeMatch ?? '', maxlength: 120, dir: 'auto', placeholder: 'לפי שם החברה' });
  const detected = src?.detectedCards ?? [];
  const refs = [...new Set([...detected.map((d) => d.ref), ...Object.keys(src?.cardOverrides ?? {})])];
  const mapSelects = {};

  const extra = bank
    ? h('div', { class: 'fields' },
      field('להתריע כשהיתרה הצפויה יורדת מתחת ל-₪', alertBelow, '0 = התראה לפני כניסה למינוס'),
      field('מסגרת אוברדראפט (₪)', overdraft, 'להצגה בלבד'),
      account ? field('חשבון למעקב', account, 'הבנק החזיר כמה חשבונות באותה כניסה. כדי לעקוב אחרי שניים, מוסיפים את הבנק פעם נוספת') : null)
    : [h('div', { class: 'fields' },
      field('החיוב יורד מחשבון', funding, 'לכל הכרטיסים של החברה, אלא אם נקבע אחרת לכרטיס מסוים'),
      field('יום חיוב בחודש (לא חובה)', billingDay)),
    h('h4', {}, 'כרטיסים שזוהו'),
    refs.length ? h('div', { class: 'card-map stack tight' }, refs.map((ref) => {
      const count = detected.find((d) => d.ref === ref)?.count;
      mapSelects[ref] = h('select', { 'aria-label': `החשבון של כרטיס ${ref}` }, options([['', 'כמו למעלה'], ...banks.map((b) => [b.id, b.label])], src?.cardOverrides?.[ref] ?? ''));
      return h('div', { class: 'row' }, h('b', { class: 'ltr' }, `••${ref}`), h('span', { class: 'muted small' }, count != null ? plural(count, 'תנועה אחת', 'תנועות') : ''), mapSelects[ref]);
    })) : h('p', { class: 'muted small' }, 'אחרי האיסוף הראשון יופיעו כאן הכרטיסים, ואפשר יהיה לבחור לכל אחד מאיזה בנק הוא יורד.'),
    h('details', {}, h('summary', {}, 'הגדרות מתקדמות'), field('טקסט לזיהוי שורת החיוב בבנק', chargeMatch, 'למשל: ישראכרט. בין כמה אפשרויות מפרידים בסימן |'))];

  const autoLogin = h('input', { type: 'checkbox', checked: true });
  const firstLogin = src ? null : h('div', { class: 'note' },
    check(autoLogin, h('b', {}, 'להתחבר עכשיו בחלון דפדפן (מומלץ)')),
    h('ol', { class: 'small' },
      h('li', {}, 'מתחברים כרגיל, כולל קוד אימות אם הבנק מבקש.'),
      h('li', {}, 'אחרי הכניסה לחשבון לוחצים "יציאה" באתר הבנק, כדי לא להשאיר התחברות פתוחה.'),
      h('li', {}, 'סוגרים את החלון. מעכשיו CashWatch מתחבר לבד.')));

  const save = h('button', { class: 'btn primary', type: 'submit' }, 'שמירה');
  const form = h('form', { method: 'dialog', class: 'stack' },
    h('h2', { id: 'srcTitle' }, src ? `עריכת ${src.label}` : bank ? 'הוספת חשבון בנק' : 'הוספת כרטיס אשראי'),
    h('div', { class: 'fields' }, field(bank ? 'בנק' : 'חברת אשראי', provSel), field('שם להצגה (לא חובה)', label)),
    h('h4', {}, 'פרטי ההתחברות לאתר'), credBox, note, h('hr'), extra, src ? iconEditor(src) : null, firstLogin, fb.el,
    actions(src ? btn('מחיקה', 'danger', () => removeSource(src, dlg), { fb }) : null, h('span', { class: 'spacer' }), h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'ביטול'), save));
  form.addEventListener('invalid', (e) => { const d = e.target.closest('details'); if (d) d.open = true; }, true);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const filled = (o, get) => Object.fromEntries(Object.entries(o).map(([k, el]) => [k, get(el)]).filter(([, v]) => v));
    const body = { label: label.value, credentials: filled(credInputs, (el) => el.value.trim()) };
    if (!src) Object.assign(body, { kind, provider: provSel.value });
    if (bank) Object.assign(body, { alertBelow: Number(alertBelow.value || 0), overdraftLimit: Number(overdraft.value || 0) });
    else Object.assign(body, { fundingAccount: funding.value, billingDay: billingDay.value ? Number(billingDay.value) : null, chargeMatch: chargeMatch.value.trim() || null, cardOverrides: filled(mapSelects, (el) => el.value) });
    const switched = account && account.value !== current;
    if (switched) body.accountNumber = account.value;
    fb.say('', '');
    act(save, async () => {
      if (switched && src.status?.lastSuccessAt && !await ask('לעבור לחשבון אחר?', 'היתרה והתנועות שנאספו עד עכשיו שייכות לחשבון הקודם, ולכן יימחקו מהמחשב. אחרי המעבר צריך ללחוץ "בדוק חיבור" כדי לאסוף את החשבון החדש.', 'מעבר', { danger: true })) return;
      const saved = await send(src ? 'PUT' : 'POST', src ? `/api/settings/sources/${src.id}` : '/api/settings/sources', body);
      jobView.delete(saved.id);
      dlg.close();
      toast('נשמר.');
      await redraw('banks', 'cards');
      if (!src && autoLogin.checked) startJob({ id: saved.id }, 'browser-login');
    }, { say: (_k, text) => (dlg.isConnected ? fb.say('bad', text) : toast(text, 'bad')) });
  });
  dlg.append(form);
  document.body.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  drawCreds();
  dlg.showModal();
}

async function removeSource(src, dlg) {
  if (!await ask(`למחוק את "${src.label}"?`, 'כל הנתונים שנאספו ממנו ופרטי ההתחברות שלו יימחקו מהמחשב. אי אפשר לבטל את המחיקה.', 'מחיקה', { danger: true })) return;
  const remove = (body) => send('DELETE', `/api/settings/sources/${src.id}`, body);
  try { await remove({}); } catch (e) {
    if (!e.body?.recurring) throw e;
    if (!await ask('למחוק גם את ההוראות הקבועות?', `${e.message}\n\nבלי החשבון אין להן משמעות, והן יימחקו יחד איתו.`, 'מחיקת הכול', { danger: true })) return;
    await remove({ withRecurring: true });
  }
  jobView.delete(src.id);
  dlg.close();
  toast('נמחק.');
  await redraw('banks', 'cards');
}

/** אם האייקון שהורד מהאתר שגוי אפשר להחליף אותו בתמונה, או לאפס ולהוריד שוב */
function iconEditor(src) {
  const fb = feedback();
  const preview = h('span', {}, providerIcon(src.provider, src.label));
  const changed = (text) => { logosChanged(); fill(preview, providerIcon(src.provider, src.label)); fb.say('ok', text); };
  const file = h('input', { type: 'file', accept: 'image/png,image/x-icon,image/jpeg,image/gif', hidden: true });
  const path = `/api/logos/${encodeURIComponent(src.provider)}`;
  const pick = h('button', { type: 'button', class: 'btn small', onclick: () => file.click() }, 'החלפה');
  file.addEventListener('change', () => {
    const f = file.files[0];
    if (f) act(pick, async () => { await api(path, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: f }); file.value = ''; changed('האייקון הוחלף.'); }, fb);
  });
  return h('div', { class: 'cluster' }, h('span', { class: 'small' }, 'אייקון'), preview, pick,
    btn('איפוס', 'small ghost', async () => { await send('DELETE', path); changed('האייקון יורד שוב מהאתר הרשמי.'); }, { fb }), file, fb.el);
}

// ---------------------------------------------------------------- התראות
function notificationsSection() {
  const n = S.notifications;
  /** מוחק מהמחשב את הפרטים של הערוץ. בלי זה אפשר רק לכבות אותו, והסיסמה נשארת שמורה */
  const disconnect = (type, title, reauth) => async () => {
    if (!await ask(`לנתק את ${title}?`, 'הערוץ יכובה, והפרטים השמורים שלו יימחקו מהמחשב.', 'ניתוק', { danger: true })) return;
    await send('DELETE', `/api/settings/notifications/${type}`, reauth ? { lockPassphrase: reauth.input.value } : {});
    toast('הערוץ נותק.');
    await redraw('alerts');
  };
  const channel = (type, title, subtitle, enabled, body, collect, stored, reauth = null) => {
    const fb = feedback();
    const on = h('input', { type: 'checkbox', checked: enabled, disabled: !S.editable, 'aria-label': `${title}: פעיל` });
    const save = async () => {
      const result = await send('PUT', '/api/settings/notifications', { [type]: { enabled: on.checked, ...collect() }, ...(reauth ? { lockPassphrase: reauth.input.value } : {}) });
      if (reauth) reauth.input.value = '';
      return result;
    };
    // המתג נשמר מיד. אם השמירה נכשלה הוא חוזר למצב הקודם, כדי שלא יציג משהו לא נכון
    on.addEventListener('change', async () => {
      on.disabled = true;
      try { await save(); fb.say('ok', on.checked ? 'הערוץ פעיל.' : 'הערוץ כבוי.'); } catch (e) { on.checked = !on.checked; fb.say('bad', e.message); }
      on.disabled = false;
      on.focus();
    });
    const test = (sample, ok) => async () => {
      fb.say('', 'שולח…');
      await save();
      const r = await send('POST', '/api/settings/notifications/test', { channel: type, ...(sample ? { sample } : {}) });
      if (r.ok) fb.say('ok', ok); else fb.say('bad', r.error);
    };
    const buttons = actions(body ? btn('שמירה', 'primary', async () => { await save(); fb.say('ok', 'נשמר.'); }, { fb }) : null,
        btn('שליחת בדיקה', '', test(null, 'נשלחה הודעת בדיקה. כדאי לוודא שהיא הגיעה.'), { fb }),
        btn('דוגמה להתראת חריגה', 'ghost', test('overdraft', 'נשלחה התראת חריגה לדוגמה.'), { fb, title: 'נוסח של חריגה צפויה, בלי קשר למצב החשבון' }),
        stored && S.editable ? btn('ניתוק', 'small ghost', disconnect(type, title, reauth), { fb }) : null);
    return card(
      h('div', { class: 'between' }, h('div', { class: 'acc-id' }, avatar(title), h('div', {}, h('h3', {}, title), h('p', { class: 'muted small' }, subtitle))), body ? null : buttons, switchBox(on, 'פעיל')),
      body, body ? buttons : null, fb.el);
  };

  const desktop = channel('desktop', 'התראה על המסך', 'חלון קטן ליד השעון, בלי שום הגדרה', n.desktop.enabled, null, () => ({}));

  // מייל: כתובת וסיסמת אפליקציה בלבד; השאר מזוהה לפי הדומיין
  const adv = n.email.advanced;
  const eAddr = plainInput({ type: 'email', dir: 'ltr', value: n.email.address, placeholder: 'name@gmail.com', name: 'cw-email' });
  const ePass = secretInput({ placeholder: n.email.hasPassword ? KEEP : null });
  const emailLock = S.security.passphrase ? secretInput({ autocomplete: 'current-password', required: true }) : null;
  const eHint = h('p', { class: 'muted small', role: 'status' });
  const eHost = inp({ dir: 'ltr', value: adv.host, placeholder: 'smtp.example.com' });
  const ePort = inp({ type: 'number', min: 1, max: 65535, value: adv.port });
  const eSecure = h('input', { type: 'checkbox', checked: adv.secure });
  const eFrom = inp({ dir: 'ltr', value: adv.from });
  const eTo = inp({ dir: 'ltr', value: adv.to });
  let advTouched = false;
  [eHost, ePort, eSecure, eFrom, eTo].forEach((x) => x.addEventListener('input', () => { advTouched = true; }));
  const PRESETS = { 'gmail.com': 'Gmail', 'googlemail.com': 'Gmail', 'yahoo.com': 'Yahoo', 'icloud.com': 'iCloud', 'me.com': 'iCloud' };
  const showPreset = () => {
    const dom = eAddr.value.split('@')[1]?.toLowerCase();
    eHint.textContent = !dom ? 'ההתראות נשלחות מהכתובת הזו אל עצמה.' : PRESETS[dom] ? `זוהה ${PRESETS[dom]}, אין צורך בהגדרות נוספות.` : 'לכתובת הזו צריך למלא שרת SMTP ב"הגדרות מתקדמות".';
  };
  eAddr.addEventListener('input', showPreset); showPreset();
  const email = channel('email', 'מייל', 'כתובת וסיסמת אפליקציה, והשאר מזוהה לבד', n.email.enabled,
    h('div', { class: 'stack tight' },
      h('div', { class: 'fields' }, field('כתובת המייל', eAddr), field('סיסמת אפליקציה', ePass, 'לא הסיסמה הרגילה של המייל')), eHint,
      emailLock ? field('סיסמת הנעילה לאישור השינוי', emailLock) : null,
      h('details', {}, h('summary', {}, 'איך מקבלים סיסמת אפליקציה ב-Gmail'),
        h('ol', { class: 'small' },
          h('li', {}, 'מוודאים שהאימות הדו-שלבי פעיל בחשבון Google.'),
          h('li', {}, 'נכנסים לדף ', external('https://myaccount.google.com/apppasswords', 'סיסמאות לאפליקציות'), '.'),
          h('li', {}, 'נותנים שם, למשל CashWatch, ומקבלים קוד בן 16 אותיות.'),
          h('li', {}, 'מעתיקים אותו לשדה למעלה. אפשר לבטל אותו בכל רגע בחשבון Google.'))),
      h('details', {}, h('summary', {}, 'הגדרות מתקדמות'),
        h('div', { class: 'fields' }, field('שרת SMTP', eHost), field('פורט', ePort), field('שולח', eFrom), field('נמענים', eTo, 'כמה כתובות מפרידים בפסיק')),
        check(eSecure, 'חיבור מאובטח ישיר (SSL, פורט 465)'))),
    () => ({ address: eAddr.value.trim(), password: ePass.input.value || undefined, ...(advTouched ? { host: eHost.value.trim(), port: Number(ePort.value || 587), secure: eSecure.checked, from: eFrom.value.trim(), to: eTo.value.trim() } : {}) }), n.email.hasPassword || !!n.email.address, emailLock);

  const wKey = secretInput({ placeholder: n.whatsapp.hasKey ? KEEP : 'pw_…' });
  const whatsapp = channel('whatsapp', 'וואטסאפ (Pingwa)', 'הודעה אחת ביום לכל היותר, עד 30 בחודש', n.whatsapp.enabled,
    h('div', { class: 'stack tight' },
      h('div', { class: 'fields' }, field('מפתח API של Pingwa', wKey, 'גם הודעת בדיקה נספרת במכסה')),
      h('details', { open: !n.whatsapp.hasKey }, h('summary', {}, 'איך מחברים את Pingwa'),
        h('ol', { class: 'small' },
          h('li', {}, 'פותחים את ', external(PINGWA_JOIN_URL, 'Pingwa ב-WhatsApp'), ' ושולחים join.'),
          h('li', {}, 'מעתיקים מהתשובה את המפתח שמתחיל ב-', h('bdi', {}, 'pw_'), '.'),
          h('li', {}, 'מדביקים אותו כאן, שומרים ומפעילים את המתג.')))),
    () => ({ apiKey: wKey.input.value || undefined }), n.whatsapp.hasKey);

  return section('alerts', 'כל הערוצים חינמיים ואפשר להפעיל כמה יחד. אם ערוץ אחד נכשל, ההתראה עדיין נשלחת באחרים.', null, desktop, duo(email, whatsapp));
}

// ---------------------------------------------------------------- כללי
function themeField() {
  let theme = null;
  try { theme = localStorage.getItem('theme'); } catch { /* אחסון חסום */ }
  const sel = h('select', { onchange: () => {
    const value = sel.value;
    if (value) document.documentElement.dataset.theme = value; else delete document.documentElement.dataset.theme;
    try { if (value) localStorage.setItem('theme', value); else localStorage.removeItem('theme'); } catch { toast('המראה השתנה, אבל הדפדפן לא מאפשר לזכור את הבחירה.', 'bad'); }
  } }, options([['', 'לפי Windows'], ['light', 'בהיר'], ['dark', 'כהה']], theme ?? ''));
  return field('מראה', sel, 'משתנה מיד, במחשב הזה בלבד');
}

function generalSection() {
  const g = S.general;
  const fb = feedback();
  const times = inp({ dir: 'ltr', value: g.schedule.times.join(', '), placeholder: '07:00, 19:00' });
  const mode = h('select', {}, options([['auto', 'פעם ביום (מומלץ)'], ['fixed', 'בשעות קבועות']], g.schedule.mode));
  const timesField = field('שעות הבדיקה', times, 'עד 6 שעות, מופרדות בפסיק. אם המחשב כבוי, הבדיקה תרוץ כשיידלק');
  const syncMode = () => { const fixed = mode.value === 'fixed'; timesField.hidden = !fixed; times.disabled = !fixed; times.required = fixed; };
  mode.addEventListener('change', syncMode); syncMode();
  const horizon = inp({ type: 'number', min: 7, max: 120, required: true, value: g.horizonDays });
  const reminder = inp({ type: 'number', min: 1, max: 168, required: true, value: g.alerts.reminderHours });
  const digest = h('select', {}, options([['daily', 'כל יום'], ['weekly', 'פעם בשבוע, ביום ראשון'], ['never', 'רק כשיש התראה']], g.alerts.okDigest));
  const url = inp({ dir: 'ltr', maxlength: 200, value: g.publicUrl ?? '', placeholder: 'http://localhost:8080' });
  const autoDetect = h('input', { type: 'checkbox', checked: g.autoDetect });
  const hist = inp({ type: 'number', min: 60, max: 730, required: true, value: g.historyDays ?? 210 });
  const save = h('button', { type: 'submit', class: 'btn primary', disabled: !S.editable }, 'שמירה');
  return section('general', null, null, h('form', { class: 'card stack', onsubmit: (e) => {
    e.preventDefault();
    act(save, async () => {
      await send('PUT', '/api/settings/general', {
        schedule: { mode: mode.value, ...(mode.value === 'fixed' ? { times: times.value.split(/[,\s]+/).filter(Boolean) } : {}) }, horizonDays: Number(horizon.value),
        alerts: { reminderHours: Number(reminder.value), okDigest: digest.value }, publicUrl: url.value.trim() || null, autoDetect: autoDetect.checked, historyDays: Number(hist.value) });
      fb.say('ok', 'נשמר.');
    }, fb);
  } },
    h('div', { class: 'fields' }, themeField(), field('מתי לבדוק', mode, 'הבדיקה רצה רק כשהמחשב דלוק ומחובר לאינטרנט'), timesField,
      field('כמה ימים קדימה לחשב', horizon, 'בין 7 ל-120'),
      field('סיכום קבוע גם כשהכול תקין', digest, 'יתרות והירידות הקרובות'),
      field('תזכורת על התראה פתוחה, כל כמה שעות', reminder),
      field('כמה ימי היסטוריה למשוך', hist, 'באיסוף הראשון וב"סרוק היסטוריה". רוב הבנקים מגבילים ל-12 עד 18 חודשים'),
      field('כתובת לוח הבקרה בהודעות (לא חובה)', url)),
    h('div', { class: 'between' }, switchBox(autoDetect, 'לזהות לבד הוצאות והכנסות קבועות מההיסטוריה'),
      h('div', { class: 'cluster' }, g.dismissedPatterns ? btn(`החזרת הצעות שנדחו (${g.dismissedPatterns})`, '', async () => {
        await send('DELETE', '/api/recurring/dismiss');
        toast('ההצעות שנדחו יופיעו שוב בלוח הבקרה, גם אלה שנמחקו.');
        await redraw('general');
      }, { fb, title: 'הוצאות והכנסות שזוהו ובחרת להתעלם מהן או למחוק אותן' }) : null, save)), fb.el));
}

// ---------------------------------------------------------------- עדכונים
function updatesSection() {
  const box = h('div', { class: 'card stack' }, h('p', { class: 'muted small' }, 'טוען…'));
  const load = async () => {
    try { render(await api('/api/update')); } catch (e) { fill(box, h('p', { class: 'msg bad' }, e.message), actions(btn('ניסיון חוזר', '', load))); }
  };
  const render = (u) => {
    const info = u.info;
    const scraper = info?.scraper;
    const fb = feedback();
    const auto = h('input', { type: 'checkbox', checked: u.autoCheck, disabled: !S.editable, onchange: async () => {
      try { await send('PUT', '/api/update/settings', { autoCheck: auto.checked }); fb.say('ok', 'נשמר.'); } catch (e) { auto.checked = !auto.checked; fb.say('bad', e.message); }
    } });
    /** השרת נסגר באמצע העדכון, ולכן נתק הוא חלק מהתהליך: מחכים שיחזור */
    const follow = async () => {
      for (let down = 0; ;) {
        try {
          const v = await api('/api/update');
          if (down || v.current !== u.current) return location.reload();
          if (v.apply.state === 'error') throw Object.assign(new Error(v.apply.message || 'העדכון נכשל. אפשר לנסות שוב.'), { final: true });
          fb.say('', v.apply.message || 'מתעדכן…');
        } catch (e) {
          if (e.final || !e.offline) throw e;
          if (++down > 60) throw new Error('התוכנה לא נפתחה מחדש אחרי העדכון. אפשר לפתוח אותה מתפריט ההתחלה.');
          fb.say('', 'מתקין. התוכנה תיפתח מחדש בעוד רגע…');
        }
        await sleep(2500);
      }
    };
    const install = async () => {
      if (!await ask(`לעדכן לגרסה ${info.latest}?`, 'התוכנה תיסגר ותיפתח מחדש. ההגדרות, הנתונים והסיסמאות נשמרים.', 'עדכון')) return;
      await send('POST', '/api/update/apply');
      await follow();
    };
    fill(box,
      h('div', { class: 'between' }, h('div', { class: 'grow' }, h('h3', {}, `גרסה ${u.current}`), h('p', { class: 'muted small' }, info?.checkedAt ? `נבדק ${ago(info.checkedAt)}` : 'עוד לא נבדק אם יש גרסה חדשה')),
        info && !info.available && !info.error ? tag('ok', 'הגרסה העדכנית') : null,
        btn('בדוק עכשיו', '', async () => { fb.say('', 'בודק…'); render(await send('POST', '/api/update/check')); }, { fb })),
      info?.available ? h('div', { class: 'note' }, h('b', {}, `גרסה ${info.latest} זמינה`),
        info.notes ? h('pre', { class: 'scroll', tabindex: 0, dir: 'auto' }, info.notes) : null,
        u.canAutoInstall ? null : h('p', { class: 'small' }, 'עדכון אוטומטי עובד רק בהתקנה מקובץ ההתקנה של Windows. כאן מורידים ומתקינים ידנית, והנתונים בתיקיית data נשמרים.'),
        actions(u.canAutoInstall ? btn('עדכון עכשיו', 'primary', install, { fb }) : external(info.releaseUrl, 'לדף ההורדה', 'btn primary'))) : null,
      info?.error ? h('p', { class: 'msg bad' }, `בדיקת העדכון לא הצליחה: ${info.error}`) : null,
      scraper ? h('p', { class: 'small muted' }, scraper.available && scraper.latest === info.scraperBundledVersion ? `העדכון כולל את רכיב האיסוף ${scraper.latest}, אחרי שעבר בדיקות.`
        : scraper.available ? `יצאה גרסה חדשה של רכיב האיסוף (${scraper.latest}). היא תופיע כאן כעדכון אחרי שתעבור בדיקות.`
          : scraper.error ? `בדיקת רכיב האיסוף לא הצליחה: ${scraper.error}` : scraper.current ? `רכיב האיסוף: ${scraper.current}` : '') : null,
      check(auto, 'לבדוק לבד פעם ביום. הבדיקה פונה ל-GitHub בלבד, בלי נתונים אישיים.'), fb.el);
  };
  load();
  return section('updates', null, null, box);
}

// ---------------------------------------------------------------- אבטחה
function securitySection() {
  const sec = S.security;
  const fb = feedback();
  const idle = h('select', { disabled: !S.editable, 'aria-label': 'זמן עד נעילה אוטומטית' },
    ...options([[0, 'כבויה'], [5, '5 דקות'], [15, '15 דקות'], [30, '30 דקות'], [60, 'שעה'], [120, 'שעתיים'], [240, '4 שעות'], [480, '8 שעות']], sec.autoLockMinutes ?? 0));
  idle.addEventListener('change', async () => {
    const previous = sec.autoLockMinutes ?? 0;
    try { await send('PUT', '/api/settings/general', { autoLockMinutes: Number(idle.value) }); sec.autoLockMinutes = Number(idle.value); toast('הגדרת הנעילה נשמרה.'); }
    catch (e) { idle.value = String(previous); toast(e.message, 'bad'); }
  });
  const p1 = secretInput({ minlength: sec.minPassphrase, required: true });
  const p2 = secretInput({ required: true });
  const cur = secretInput({ autocomplete: 'current-password', required: true });
  const submit = h('button', { type: 'submit', class: `btn ${sec.passphrase ? 'danger' : 'primary'}`, disabled: !S.editable }, sec.passphrase ? 'ביטול הנעילה' : 'הפעלת נעילה');
  const enable = async () => {
    if (p1.input.value !== p2.input.value) throw new Error('הסיסמאות לא זהות.');
    if (!await ask('להפעיל נעילה בסיסמה?', 'אחרי כל הפעלה של המחשב צריך להזין את הסיסמה פעם אחת. עד אז לא יהיו בדיקות ולא יוצגו נתונים.\n\nאי אפשר לשחזר סיסמה שנשכחה: פרטי ההתחברות, ההיסטוריה וההוראות הקבועות יאבדו.', 'הפעלה')) return;
    await send('POST', '/api/settings/security/passphrase', { passphrase: p1.input.value });
    toast('הנעילה פעילה.');
    await redraw('security', 'backup');
  };
  const disable = async () => {
    await send('DELETE', '/api/settings/security/passphrase', { passphrase: cur.input.value });
    toast('הנעילה בוטלה.');
    await redraw('security', 'backup');
  };
  return section('security', sec.platform === 'win32'
    ? 'הנתונים מוצפנים, והמפתח קשור למשתמש ה-Windows שלך. במחשב אחר אי אפשר לפענח אותם. מומלץ גם לקבוע סיסמה ל-Windows ולהצפין את הדיסק (BitLocker).'
    : 'הנתונים מוצפנים, והמפתח נשמר בקובץ מוגן במחשב. מומלץ גם להצפין את הדיסק.', null,
    sec.warnings.map((w) => h('div', { class: 'note warn small' }, w)),
    card(h('div', { class: 'stack tight' }, h('h3', {}, 'נעילה אוטומטית'),
      h('p', { class: 'small muted' }, 'אחרי זמן ללא שימוש בדשבורד, CashWatch ינעל ויבקש שוב את סיסמת הנעילה. ההגדרה פעילה רק לאחר הפעלת נעילה בסיסמה; בזמן איסוף נתונים פעיל הנעילה תמתין לסיום.'),
      field('לנעול אחרי חוסר פעילות', idle))),
    h('form', { class: 'card stack', onsubmit: (e) => { e.preventDefault(); fb.say('', ''); act(submit, sec.passphrase ? disable : enable, fb); } },
      h('div', { class: 'between' }, h('h3', {}, 'נעילה בסיסמה'), tag(sec.passphrase ? 'ok' : '', sec.passphrase ? 'פעילה' : 'כבויה')),
      h('p', { class: 'small' }, sec.passphrase ? 'המפתח לא נשמר במחשב. מי שמוצא את המחשב לא יכול לקרוא את הנתונים.' : 'לאבטחה חזקה יותר: גם מי שנכנס ל-Windows שלך לא יוכל לפתוח את הנתונים. מזינים את הסיסמה פעם אחת אחרי כל הפעלה של המחשב.'),
      h('div', { class: 'fields' }, sec.passphrase ? field('הסיסמה הנוכחית', cur) : [field('סיסמת נעילה', p1, `לפחות ${sec.minPassphrase} תווים`), field('אותה סיסמה שוב', p2)]),
      actions(submit), fb.el));
}

// ---------------------------------------------------------------- גיבוי ושחזור
const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
const backupText = (x) => [
  plural(x.sources, 'מקור אחד', 'מקורות'),
  !x.txns ? 'אין תנועות' : `${plural(x.txns, 'תנועה אחת', 'תנועות')} (${x.from === x.to ? dmy(x.from) : `${dmy(x.from)} עד ${dmy(x.to)}`})`,
  plural(x.recurring, 'הוראה קבועה אחת', 'הוראות קבועות'),
].join(', ');

function backupSection() {
  if (!S.editable) return null;
  const min = S.security.minPassphrase;
  const p1 = secretInput({ minlength: min, required: true });
  const p2 = secretInput({ required: true });
  const lock = S.security.passphrase ? secretInput({ autocomplete: 'current-password', required: true }) : null;
  const file = h('input', { type: 'file', accept: '.enc', required: true });
  const pass = secretInput({ required: true });
  const autoBox = h('div', { class: 'stack tight' });
  const outSay = feedback(), inSay = feedback(), autoSay = feedback();

  const exportBackup = async (skipUnreadable = false) => {
    if (p1.input.value !== p2.input.value) throw new Error('הסיסמאות לא זהות.');
    outSay.say('', 'מכין את הגיבוי…');
    let r;
    try { r = await send('POST', '/api/backup/export', { passphrase: p1.input.value, skipUnreadable, lockPassphrase: lock?.input.value }); }
    catch (e) {
      if (!e.body?.unreadable || skipUnreadable) throw e;
      if (await ask('לשמור גיבוי חלקי?', `${e.message}\n\nהגיבוי יישמר בלי הרשומות האלה.`, 'שמירה חלקית')) return exportBackup(true);
      throw e;
    }
    const saved = await saveFile(r.fileName, r.content, { type: 'application/octet-stream', ext: '.enc', text: 'קובץ גיבוי מוצפן' });
    if (!saved) return outSay.say('', 'השמירה בוטלה.');
    for (const x of [p1, p2, lock]) if (x) x.input.value = '';
    outSay.say('ok', saved);
  };
  const restore = async (body, fb) => {
    fb.say('', 'קורא את הגיבוי…');
    const i = await send('POST', '/api/backup/inspect', body);
    const ok = await ask('להחליף את כל הנתונים בנתוני הגיבוי?', [
      `בגיבוי מ-${dmy(i.exportDate.slice(0, 10))}: ${backupText(i.file)}.`,
      `עכשיו בתוכנה: ${backupText(i.current)}.`,
      'החשבונות, פרטי ההתחברות, התנועות, ההוראות הקבועות וההגדרות יוחלפו. אי אפשר לבטל את הפעולה.',
      ...(i.losesNewer ? ['בתוכנה יש תנועות מאוחרות יותר מאלה שבגיבוי, והן יימחקו.'] : []),
    ].join('\n\n'), 'שחזור', { danger: true });
    if (!ok) return fb.say('', 'השחזור בוטל. הנתונים לא השתנו.');
    fb.say('', 'משחזר…');
    const r = await send('POST', '/api/backup/restore', body);
    jobView.clear();
    toast(`השחזור הושלם: ${backupText(r)}.`);
    await reload();
  };
  const restoreFile = async () => {
    const f = file.files[0];
    if (f.size > MAX_BACKUP_BYTES) throw new Error('הקובץ גדול מדי ואינו נראה כמו קובץ גיבוי של CashWatch.');
    let content;
    try { content = await f.text(); } catch (e) { throw new Error('קריאת הקובץ נכשלה. ודא שהוא עדיין קיים ונסה שוב.', { cause: e }); }
    await restore({ content, passphrase: pass.input.value }, inSay);
  };
  const form = (title, text, fields, label, cls, run, fb) => {
    const submit = h('button', { type: 'submit', class: `btn ${cls}` }, label);
    return h('form', { class: 'card stack', onsubmit: (e) => { e.preventDefault(); act(submit, run, fb); } },
      h('div', { class: 'stack tight' }, h('h3', {}, title), h('p', { class: 'muted small' }, text)), h('div', { class: 'fields' }, fields), actions(submit), fb.el);
  };

  const loadAuto = async () => {
    try {
      const { auto } = await api('/api/backup/auto');
      fill(autoBox, h('h3', {}, 'גיבוי אוטומטי'), h('p', { class: 'small muted' }, auto
        ? `נשמר במחשב הזה ${ago(auto.exportDate)}: ${backupText(auto)}. הוא מגן מתקלה בנתונים, אבל לא מאובדן המחשב.`
        : 'פעם ביום נשמר גם גיבוי מוצפן במחשב הזה. עדיין לא נוצר גיבוי כזה.'),
      auto ? actions(btn('שחזור מהגיבוי האוטומטי', '', () => restore({}, autoSay), { fb: autoSay })) : null, autoSay.el);
    } catch (e) { fill(autoBox, h('h3', {}, 'גיבוי אוטומטי'), h('p', { class: 'msg bad' }, e.message), actions(btn('ניסיון חוזר', 'small', loadAuto))); }
  };
  loadAuto();

  return section('backup', 'קובץ אחד מוצפן עם כל הנתונים, כולל פרטי ההתחברות לבנקים. כדאי לשמור אותו מחוץ למחשב.', null, duo(
    form('שמירת קובץ גיבוי', 'בלי הסיסמה אי אפשר לפתוח את הקובץ, וגם אי אפשר לשחזר אותה.',
      [field('סיסמה לקובץ', p1, `לפחות ${min} תווים`), field('אותה סיסמה שוב', p2), lock ? field('סיסמת הנעילה של CashWatch', lock, 'כי הקובץ מכיל את סיסמאות הבנק') : null],
      'שמירת גיבוי', 'primary', () => exportBackup(), outSay),
    form('שחזור מקובץ', 'השחזור מחליף את כל הנתונים. לפני ההחלפה יוצג מה יש בגיבוי ומה יש עכשיו. במחשב חדש הבנק עשוי לבקש אימות, וכדאי להפסיק להשתמש ב-CashWatch במחשב הישן.',
      [field('קובץ הגיבוי', file), field('סיסמת הקובץ', pass)], 'שחזור מהקובץ', '', restoreFile, inSay)),
    card(autoBox));
}

// ---------------------------------------------------------------- API ואינטגרציות
function apiSection() {
  const a = S.api;
  const base = `http://127.0.0.1:${a.port}`;
  const tokenSay = feedback(), hookSay = feedback();
  const tokenBox = h('div', { hidden: true, class: 'note warn' });
  const state = tag('', '');
  const create = btn('', '', async () => {
    if (a.hasToken && !await ask('ליצור טוקן חדש?', 'הטוקן הקודם יפסיק לעבוד.', 'יצירה')) return;
    const { token } = await send('POST', '/api/settings/api/token');
    const box = inp({ readonly: true, value: token, class: 'code', 'aria-label': 'הטוקן', onfocus: (e) => e.target.select() });
    fill(tokenBox, h('b', {}, 'הטוקן מוצג פעם אחת בלבד. כדאי להעתיק אותו עכשיו למקום בטוח.'), box, h('p', { class: 'small' }, 'הוא נותן גישת קריאה לכל הנתונים הפיננסיים שלך. לא לשתף.'),
      actions(btn('העתקה', '', () => copy(token, tokenSay, box))));
    tokenBox.hidden = false;
    tokenSay.say('', '');
    a.hasToken = true; sync();
  }, { fb: tokenSay });
  const revoke = btn('ביטול הטוקן', 'danger', async () => {
    if (!await ask('לבטל את הטוקן?', 'כל מה שמשתמש בו יאבד גישה.', 'ביטול הטוקן', { danger: true })) return;
    await send('DELETE', '/api/settings/api/token');
    tokenBox.hidden = true;
    a.hasToken = false; sync();
    tokenSay.say('ok', 'הטוקן בוטל.');
  }, { fb: tokenSay });
  const sync = () => {
    create.textContent = a.hasToken ? 'יצירת טוקן חדש' : 'יצירת טוקן והפעלה';
    revoke.hidden = !a.hasToken;
    state.className = `tag ${a.hasToken ? 'ok' : ''}`;
    state.textContent = a.hasToken ? 'פעיל' : 'כבוי';
  };
  sync();

  const url = inp({ type: 'url', dir: 'ltr', maxlength: 500, value: a.webhookUrl, placeholder: 'https://example.com/hooks/cashwatch' });
  const secret = secretInput({ maxlength: 200, placeholder: a.hasWebhookSecret ? KEEP : null });
  const hookLock = S.security.passphrase ? secretInput({ autocomplete: 'current-password', required: true }) : null;
  const ping = inp({ type: 'url', dir: 'ltr', maxlength: 500, value: a.healthcheckUrl, placeholder: 'https://hc-ping.com/…' });
  const headless = h('input', { type: 'checkbox', checked: a.headless });
  const allowLan = h('input', { type: 'checkbox', checked: a.allowLan });
  const hosts = inp({ dir: 'ltr', value: a.allowedHosts.join(', '), placeholder: 'mypc.local' });
  const saveHook = async () => {
    const result = await send('PUT', '/api/settings/api', { webhookUrl: url.value.trim(), healthcheckUrl: ping.value.trim(), headless: headless.checked, allowLan: allowLan.checked,
      allowedHosts: hosts.value.split(/[,\s]+/).filter(Boolean), ...(secret.input.value ? { webhookSecret: secret.input.value } : {}), ...(hookLock ? { lockPassphrase: hookLock.input.value } : {}) });
    if (hookLock) hookLock.input.value = '';
    return result;
  };
  const save = h('button', { type: 'submit', class: 'btn primary', disabled: !S.editable }, 'שמירה');
  const mcpCfg = JSON.stringify({ mcpServers: { cashwatch: { command: 'node', args: ['node_modules/tsx/dist/cli.mjs', 'src/cli.ts', 'mcp'], cwd: '<תיקיית CashWatch>', env: { CASHWATCH_URL: base, CASHWATCH_TOKEN: '<הטוקן>' } } } }, null, 2);

  const mcpBox = h('textarea', { readonly: true, rows: 14, class: 'code', 'aria-label': 'הגדרות MCP להעתקה' }, mcpCfg), mcpSay = feedback();

  return section('api', 'למתקדמים: העברת הנתונים לכלי אחר, כמו Excel, Home Assistant או סקריפט. הכול נשאר במחשב ומוגן בטוקן.', null,
    card(h('div', { class: 'between' }, h('h3', {}, 'API לקריאה'), state),
      h('div', { class: 'code' }, `${base}/api/v1/`, h('br'), 'accounts · transactions · forecast · recurring · alerts · status'),
      tokenBox, S.editable ? actions(create, revoke) : null, tokenSay.el,
      h('details', {}, h('summary', {}, 'חיבור לסוכני AI (MCP)'),
        h('p', { class: 'small muted' }, 'מדביקים בהגדרות של לקוח MCP, למשל Claude Desktop. צריך טוקן פעיל. הסוכן יוכל לקרוא את הנתונים הפיננסיים שלך.'),
        mcpBox, actions(btn('העתקה', 'small', () => copy(mcpCfg, mcpSay, mcpBox))), mcpSay.el)),
    h('form', { class: 'card stack', onsubmit: (e) => { e.preventDefault(); act(save, async () => { await saveHook(); hookSay.say('ok', 'נשמר.'); }, hookSay); } },
      h('div', { class: 'stack tight' }, h('h3', {}, 'שליחת תנועות החוצה (Webhook)'), h('p', { class: 'muted small' }, 'אחרי כל איסוף נשלחים התנועות החדשות וסיכום הריצה.')),
      h('div', { class: 'fields' },
        field('כתובת היעד', url, 'כתובת באינטרנט חייבת להתחיל ב-https'),
        field('סוד לחתימה (לא חובה)', secret, 'החתימה נשלחת בכותרת X-CashWatch-Signature'),
        field('שמות מחשב מורשים (לא חובה)', hosts, 'שמות שדרכם פונים ל-CashWatch, מופרדים בפסיק. localhost וכתובות IP מורשים תמיד'),
        field('כתובת ניטור (לא חובה)', ping, 'שירות כמו healthchecks.io שולח מייל אם CashWatch הפסיק לרוץ. לא נשלחים אליו נתונים'),
        hookLock ? field('סיסמת הנעילה לאישור השינוי', hookLock) : null),
      check(allowLan, 'לאפשר יעד ברשת הביתית, למשל Home Assistant'),
      check(headless, 'לעבוד בלי לוח בקרה, רק עם API. נכנס לתוקף אחרי הפעלה מחדש.'),
      actions(save, a.hasWebhookSecret && S.editable ? btn('מחיקת הסוד', 'ghost', async () => { await send('PUT', '/api/settings/api', { webhookSecret: null, ...(hookLock ? { lockPassphrase: hookLock.input.value } : {}) }); if (hookLock) hookLock.input.value = ''; toast('הסוד נמחק. ההודעות יישלחו בלי חתימה.'); await redraw('api'); }, { fb: hookSay }) : null, btn('שליחת אירוע בדיקה', '', async () => {
        hookSay.say('', 'שולח…');
        await saveHook();
        const r = await send('POST', '/api/settings/api/webhook-test');
        if (r.ok) hookSay.say('ok', 'אירוע הבדיקה נשלח.'); else hookSay.say('bad', r.error);
      }, { fb: hookSay })), hookSay.el));
}

// ---------------------------------------------------------------- יומן
function logSection() {
  const fb = feedback();
  const box = h('pre', { class: 'code log', tabindex: 0, 'aria-label': 'יומן הפעילות', hidden: true });
  let lines = [];
  const load = async () => { ({ lines } = await api('/api/log')); };
  const show = btn('הצגה', '', async () => {
    await load();
    fb.say('', lines.length ? '' : 'היומן ריק.');
    box.hidden = !lines.length;
    box.textContent = lines.join('\n');
    box.scrollTop = box.scrollHeight;
    show.textContent = 'רענון';
  }, { fb });
  return section('log', 'מה התוכנה עשתה ומתי, לאיתור תקלות. אין בו סיסמאות, אבל כן שמות חשבונות. כדאי לעבור עליו לפני ששולחים אותו למישהו.', null, card(actions(show,
    btn('העתקה', '', async () => { await load(); if (!lines.length) return fb.say('', 'היומן ריק.'); await copy(lines.join('\n'), fb); }, { fb }),
    btn('שמירה לקובץ', '', async () => {
      await load();
      if (!lines.length) return fb.say('', 'היומן ריק.');
      const saved = await saveFile('cashwatch-log.txt', lines.join('\r\n'), { type: 'text/plain', ext: '.txt', text: 'קובץ טקסט' });
      fb.say(saved ? 'ok' : '', saved ?? 'השמירה בוטלה.');
    }, { fb })), box, fb.el));
}
