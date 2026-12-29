import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import https from 'node:https';
import { hostAllowed, listenPlan, loadTls } from '../src/access.ts';
import { createApiToken } from '../src/apiV1.ts';
import { createContext, type AppContext } from '../src/app.ts';
import { configSchema } from '../src/config.ts';
import { restrictDataDir } from '../src/dataAcl.ts';
import { makeLogger, redact, safeExternalError } from '../src/logger.ts';
import { smtpOptions } from '../src/notify/channels.ts';
import { MockScrapeProvider } from '../src/scrape/mock.ts';
import { createApp, startTls } from '../src/server.ts';
import { ensureAccessKey, mintTicket, Sessions } from '../src/session.ts';
import { openSettings } from '../src/settings.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cw-sec-'));
interface Res { status: number; headers: http.IncomingHttpHeaders; text: string; json: any }
type Call = (method: string, url: string, headers?: Record<string, string>, body?: unknown) => Promise<Res>;
const PASS = 'correct horse battery';
/** בלי כניסה: ברירת המחדל של call היא המשתמש שהתוכנה שלו */
const anon = { authorization: 'none' };
const basic = (p: string) =>({ authorization: `Basic ${Buffer.from(`u:${p}`).toString('base64')}` });

async function withServer(o: { locked?: boolean; password?: string }, fn: (call: Call, ctx: AppContext, port: number) => Promise<void>) {
  const dir = tmp();
  const opts = { dataDir: dir, configPath: path.join(dir, 'x.yaml'), secretsPath: path.join(dir, 'y.yaml') };
  const prev = process.env.DASHBOARD_PASSWORD;
  if (o.password) process.env.DASHBOARD_PASSWORD = o.password; else delete process.env.DASHBOARD_PASSWORD;
  let { settings, store } = openSettings(opts);
  settings.updateConfig((c) => { c.banks.push({ id: 'b1', provider: 'leumi', label: 'PRIVATE-LABEL', alertBelow: 0, overdraftLimit: 0 }); });
  store.setBalance('b1', 'x', 7777.77, new Date().toISOString());
  if (o.locked) { await settings.enablePassphrase(PASS); store.close(); ({ settings, store } = openSettings(opts)); }
  const ctx = createContext({ settings, store, provider: new MockScrapeProvider('2026-01-01'), dataDir: dir, log: () => {} });
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  const call: Call = (method, url, headers = {}, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const q = http.request({ host: '127.0.0.1', port, method, path: url, headers: { authorization: `CashWatch ${mintTicket(dir)}`, ...(method === 'GET' ? {} : { 'x-requested-with': 'cashwatch', 'content-type': 'application/json' }), ...headers } }, (res) => {
      let text = ''; res.setEncoding('utf8').on('data', (c) => { text += c; }).on('end', () => { let json: any = null; try { json = JSON.parse(text); } catch { /* לא JSON */ } resolve({ status: res.statusCode!, headers: res.headers, text, json }); });
    });
    q.on('error', reject); q.end(data);
  });
  try { await fn(call, ctx, port); } finally {
    server.close(); server.closeAllConnections(); store.close();
    if (prev === undefined) delete process.env.DASHBOARD_PASSWORD; else process.env.DASHBOARD_PASSWORD = prev;
  }
}

test('ארבעת המצבים: סיסמת דשבורד × נעילה', async () => {
  await withServer({}, async (call) => {
    assert.equal((await call('GET', '/api/health')).json.service, 'CashWatch');
    const s = await call('GET', '/api/state');
    assert.equal(s.status, 200); assert.equal(s.json.locked, false); assert.ok(s.text.includes('7777.77'));
  });
  await withServer({ locked: true }, async (call, ctx) => {
    const s = await call('GET', '/api/state');
    assert.deepEqual(Object.keys(s.json).sort(), ['locked', 'version'], 'נעול: שום נתון לא יוצא');
    for (const u of ['/api/settings', '/api/update', '/api/failures/b1', '/api/jobs/x', '/api/logos/leumi']) assert.equal((await call('GET', u)).status, 423, u);
    assert.equal((await call('POST', '/api/run', {}, {})).status, 423);
    assert.equal((await call('GET', '/')).status, 200, 'מסך הנעילה עצמו נטען');
    const token = createApiToken(ctx.store);
    for (const u of ['accounts', 'transactions', 'forecast']) assert.equal((await call('GET', `/api/v1/${u}`, { authorization: `Bearer ${token}` })).status, 423);
    assert.equal((await call('GET', '/api/v1/accounts', { authorization: 'Bearer x' })).status, 401);
  });
  await withServer({ password: 'dash-pass' }, async (call) => {
    assert.equal((await call('GET', '/api/state', anon)).status, 401);
    assert.equal((await call('GET', '/', anon)).status, 401);
    assert.equal((await call('GET', '/api/state', basic('dash-pass'))).status, 200);
    assert.equal((await call('GET', '/api/state')).status, 200, 'כניסה מהאייקון לא דורשת גם סיסמה');
  });
  await withServer({ locked: true, password: 'dash-pass' }, async (call) => {
    assert.equal((await call('GET', '/api/state', anon)).status, 401, 'הסיסמה נאכפת גם כשנעול');
    assert.equal((await call('POST', '/api/unlock', anon, { passphrase: PASS })).status, 401);
    assert.equal((await call('GET', '/api/state', basic('dash-pass'))).json.locked, true);
    assert.equal((await call('POST', '/api/unlock', basic('dash-pass'), { passphrase: PASS })).status, 200);
    assert.equal((await call('GET', '/api/state', anon)).status, 401, 'וגם אחרי הפתיחה');
    assert.ok((await call('GET', '/api/state', basic('dash-pass'))).text.includes('7777.77'));
  });
});

test('נעילה אוטומטית: ננעל אחרי חוסר פעילות ונפתח בסיסמה; עדכוני מייל ו-Webhook דורשים אימות מחדש', async () => {
  await withServer({}, async (call, ctx) => {
    await ctx.settings!.enablePassphrase(PASS);
    ctx.settings!.updateConfig((c) => { c.security.autoLockMinutes = 5; });
    ctx.settings!.recordActivity(1000);
    assert.equal(ctx.settings!.lockIfIdle(1000 + 4 * 60_000), false);
    assert.equal(ctx.settings!.lockIfIdle(1000 + 5 * 60_000), true);
    assert.equal((await call('GET', '/api/state')).json.locked, true);
    await ctx.settings!.unlock(PASS);
    assert.equal((await call('PUT', '/api/settings/notifications', {}, { email: { enabled: false, address: 'a@example.com' } })).status, 400);
    assert.equal((await call('PUT', '/api/settings/notifications', {}, { email: { enabled: false, address: 'a@example.com' }, lockPassphrase: 'wrong' })).status, 400);
    assert.equal((await call('PUT', '/api/settings/notifications', {}, { email: { enabled: false, address: 'a@example.com' }, lockPassphrase: PASS })).status, 200);
    assert.equal((await call('PUT', '/api/settings/api', {}, { webhookUrl: '', lockPassphrase: PASS })).status, 200);
    assert.equal((await call('PUT', '/api/settings/api', {}, { webhookUrl: '' })).status, 400);
  });
});

test('סיסמת דשבורד ששמורה רק בסודות מתחילה לחול מיד אחרי פתיחת הנעילה', async () => {
  await withServer({}, async (call, ctx) => {
    ctx.settings!.updateSecrets((s) => { s.dashboardPassword = 'stored-pass'; });
    assert.equal((await call('GET', '/api/state', anon)).status, 401);
    assert.equal((await call('GET', '/api/state', basic('stored-pass'))).status, 200);
  });
});

test('משתמש אחר במחשב: בלי כניסה שום נתון או פעולה, גם כשאין סיסמת דשבורד', async () => {
  for (const locked of [false, true]) await withServer({ locked }, async (call, _ctx, port) => {
    for (const u of ['/api/state', '/api/settings', '/api/transactions', '/api/transactions/csv', '/api/log', '/api/backup/auto', '/api/failures/b1', '/api/nope']) {
      const r = await call('GET', u, anon);
      assert.equal(r.status, 401, u); assert.equal(r.json.login, true, u); assert.ok(!r.text.includes('PRIVATE-LABEL') && !r.text.includes('7777'), u);
    }
    for (const u of ['/api/backup/export', '/api/settings/api/token', '/api/run', '/api/unlock', '/api/update/apply']) assert.equal((await call('POST', u, anon, { passphrase: PASS })).status, 401, u);
    for (const u of ['/', '/app.js', '/open', '/open?ticket=x', '/open?ticket=a&ticket=b']) { const r = await call('GET', u, anon); assert.equal(r.status, 401, u); assert.match(r.text, /האייקון/); }
    const old = await call('GET', '/', { ...anon, host: `localhost:${port}` });
    assert.equal(old.headers.location, `http://127.0.0.1:${port}/`, 'סימנייה ישנה');
  });
});

test('כרטיס כניסה: פעם אחת, לזמן קצר, ורק עם המפתח של התיקייה הזו', async () => {
  await withServer({}, async (call, ctx) => {
    const open = (t: string, h: Record<string, string> = anon) => call('GET', `/open?ticket=${t}`, h);
    const ticket = mintTicket(ctx.dataDir);
    const first = await open(ticket);
    assert.equal(first.status, 303); assert.equal(first.headers.location, '/');
    const set = first.headers['set-cookie']![0]!;
    assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/);
    const cookie = { ...anon, cookie: `other=1; ${set.split(';')[0]}` };
    assert.equal((await call('GET', '/api/state', cookie)).status, 200);
    assert.equal((await open(ticket)).status, 401, 'כרטיס שמומש');
    assert.equal((await open(ticket, cookie)).status, 303, 'רענון של חלון שכבר נכנס');
    const again = mintTicket(ctx.dataDir);
    assert.equal((await open(again, cookie)).status, 303);
    assert.equal((await open(again)).status, 401, 'גם כרטיס שנפתח בחלון מחובר מומש');
    assert.equal((await open(mintTicket(ctx.dataDir, Date.now() - 6 * 60_000))).status, 401, 'ישן');
    assert.equal((await open(mintTicket(ctx.dataDir, Date.now() + 60_000))).status, 401, 'עתידי');
    const other = tmp(); ensureAccessKey(other);
    assert.equal((await open(mintTicket(other))).status, 401, 'מפתח של משתמש אחר');
    const t = mintTicket(ctx.dataDir);
    assert.equal((await open(t.slice(0, -1) + (t.endsWith('0') ? '1' : '0'))).status, 401, 'חתימה ששונתה');
    assert.equal((await call('GET', '/api/state', { ...anon, cookie: `${set.split('=')[0]}=forged` })).status, 401);
    const raw = ctx.store.getKv('sessions')!;
    assert.ok(!raw.includes(set.split(';')[0]!.split('=')[1]!), 'נשמר רק גיבוב');
    ctx.store.setKv('sessions', '{broken');
    assert.equal((await call('GET', '/api/state', cookie)).status, 401, 'רשימה פגומה לא מכניסה אף אחד');
  });
});

test('כניסה נשמרת 30 יום מהשימוש האחרון, גם אחרי הפעלה מחדש; מפתח פגום מתחדש', () => {
  const dir = tmp();
  const { store } = openSettings({ dataDir: dir, configPath: path.join(dir, 'x.yaml') });
  let now = Date.now(), jar = '';
  const DAY = 86_400_000;
  const req = () => ({ headers: { cookie: jar }, socket: { localPort: 1 }, secure: false }) as any;
  const res = { cookie: (n: string, v: string) => { jar = `${n}=${v}`; } } as any;
  const mk = () => new Sessions(store, dir, () => now);
  mk().start(req(), res);
  now += 20 * DAY; assert.equal(mk().valid(req(), res), true);
  now += 20 * DAY; assert.equal(mk().valid(req(), res), true, 'הוארך בשימוש');
  now += 31 * DAY; assert.equal(mk().valid(req(), res), false);
  store.close();
  fs.writeFileSync(path.join(dir, '.access-key'), 'junk');
  ensureAccessKey(dir);
  assert.match(fs.readFileSync(path.join(dir, '.access-key'), 'utf8'), /^[0-9a-f]{64}$/);
});

test('המגש ב-PowerShell חותם כרטיס שהשרת מקבל', { skip: process.platform !== 'win32' }, async () => {
  const src = fs.readFileSync(path.resolve('windows/CashWatch-Tray.ps1'), 'utf8');
  const fn = /function New-Ticket \{[\s\S]*?\r?\n\}/.exec(src)![0];
  await withServer({}, async (call, ctx) => {
    ensureAccessKey(ctx.dataDir);
    const script = `$ErrorActionPreference='Stop'; $dataDir='${ctx.dataDir}'\n${fn}\nNew-Ticket`;
    const ticket = execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8' }).trim();
    assert.equal((await call('GET', `/open?ticket=${ticket}`, anon)).status, 303);
  });
});

test('המגש מאמת שפורט localhost שייך ל-CashWatch ומציע הגדרות נעילה במתקין', () => {
  const tray = fs.readFileSync(path.resolve('windows/CashWatch-Tray.ps1'), 'utf8');
  const installer = fs.readFileSync(path.resolve('installer/cashwatch.iss'), 'utf8');
  assert.match(tray, /\/api\/health/);
  assert.match(tray, /service -eq 'CashWatch'/);
  assert.match(installer, /פתח את הגדרות האבטחה כדי להגדיר סיסמת נעילה/);
  assert.match(installer, /תיקיית הנתונים נשארה במחשב/);
});

test('סיסמת דשבורד: ניחושים מושהים עם Retry-After', async () => {
  await withServer({ password: 'dash-pass' }, async (call) => {
    for (let i = 0; i < 3; i++) assert.equal((await call('GET', '/api/state', basic('bad'))).status, 401);
    const r = await call('GET', '/api/state', basic('dash-pass'));
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers['retry-after']) >= 1);
  });
});

test('DNS rebinding: Host זר נחסם בכל נתיב, כולל API עם טוקן תקין; שם ברשימה עובד', async () => {
  await withServer({}, async (call, ctx, port) => {
    const evil = { host: `attacker.example:${port}`, origin: `http://attacker.example:${port}` };
    const token = createApiToken(ctx.store);
    assert.equal((await call('GET', '/api/state', evil)).status, 421);
    assert.equal((await call('GET', '/', evil)).status, 421);
    assert.equal((await call('POST', '/api/settings/api/token', evil, {})).status, 421);
    assert.equal((await call('GET', '/api/v1/accounts', { ...evil, authorization: `Bearer ${token}` })).status, 421);
    assert.equal((await call('GET', '/api/state', { host: `localhost:${port}` })).status, 200);
    assert.equal((await call('PUT', '/api/settings/api', {}, { allowedHosts: ['http://bad host/'] })).status, 400);
    assert.equal((await call('PUT', '/api/settings/api', {}, { allowedHosts: ['mypc.local'] })).status, 200);
    assert.equal((await call('GET', '/api/v1/accounts', { host: `mypc.local:${port}`, authorization: `Bearer ${token}` })).status, 200);
  });
  const d = configSchema.parse({ dashboard: { publicUrl: 'https://cash.example.net/x', allowedHosts: ['nas'] } }).dashboard;
  for (const ok of ['localhost', 'LOCALHOST:1', 'localhost.:1', '127.0.0.1:8080', '[::1]:8080', '192.168.1.7', 'cash.example.net', 'NAS:80']) assert.equal(hostAllowed(ok, d), true, ok);
  for (const bad of [undefined, '', 'evil.com', 'localhost.evil.com', 'evil.com#localhost', 'a@localhost', '127.0.0.1.evil.com', 'nas.evil.com', 'localhost/x']) assert.equal(hostAllowed(bad, d), false, String(bad));
});

test('בקשה מאתר אחר נחסמת, ובקשה מהמגש (בלי כותרות דפדפן) עובדת', async () => {
  await withServer({}, async (call, _ctx, port) => {
    assert.equal((await call('GET', '/api/state', { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await call('GET', '/api/state', { 'sec-fetch-site': 'same-site' })).status, 403, 'פורט אחר ב-localhost');
    assert.equal((await call('GET', '/api/state', { origin: 'http://localhost:3000' })).status, 403);
    assert.equal((await call('GET', '/api/state', { origin: 'null' })).status, 403);
    const own = await call('GET', '/api/state', { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' });
    assert.equal(own.status, 200);
    assert.equal(own.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(own.headers['x-frame-options'], 'DENY');
    assert.match(String(own.headers['content-security-policy']), /object-src 'none'.*base-uri 'none'/);
    assert.equal((await call('PUT', '/api/settings/general', {}, {})).status, 200);
  });
});

test('JSON שגוי: תשובה קצרה בלי stack ובלי נתיבים; מאגר העדכונים לא ניתן לשינוי', async () => {
  await withServer({}, async (call, ctx) => {
    const r = await call('POST', '/api/run', {}, '{bad');
    assert.equal(r.status, 400);
    assert.deepEqual(r.json, { error: 'גוף הבקשה אינו JSON תקין' });
    const before = ctx.config.update.repo;
    await call('PUT', '/api/update/settings', {}, { repo: 'evil/x' });
    assert.equal(ctx.config.update.repo, before);
  });
});

// תעודת בדיקה ל-localhost, בתוקף עד 2126. המפתח נוצר לבדיקה הזו בלבד ולא מגן על כלום
const TEST_TLS = path.resolve('test/fixtures');
const tlsFiles = { cert: path.join(TEST_TLS, 'tls-cert.pem'), key: path.join(TEST_TLS, 'tls-key.pem') };

test('גישה מהרשת: רק עם סיסמה וגם הצפנה; כל חוסר משאיר במחשב הזה ומסביר', () => {
  const mk = (host: string, dashboardPassword?: string) => ({ config: { dashboard: { host, port: 8080 } }, secrets: { dashboardPassword }, log: () => {} }) as unknown as AppContext;
  const tls = { CASHWATCH_TLS_CERT: tlsFiles.cert, CASHWATCH_TLS_KEY: tlsFiles.key };
  for (const h of ['127.0.0.1', 'localhost', '[::1]']) { const p = listenPlan(mk(h), {}); assert.equal(p.problem, undefined); assert.equal(p.tls, undefined); }
  const local = (p: ReturnType<typeof listenPlan>, why: RegExp) => { assert.equal(p.host, '127.0.0.1'); assert.equal(p.tls, undefined); assert.match(p.problem!, why); };
  for (const h of ['0.0.0.0', '192.168.1.5', '::', '[::]']) {
    local(listenPlan(mk(h), tls), /סיסמת דשבורד/);
    local(listenPlan(mk(h, 'pw'), {}), /חסרה הצפנה/);
    local(listenPlan(mk(h), { CASHWATCH_ALLOW_HTTP: '1' }), /סיסמת דשבורד/);
  }
  local(listenPlan(mk('0.0.0.0', 'pw'), { ...tls, CASHWATCH_TLS_KEY: 'missing.pem' }), /ENOENT/);
  local(listenPlan(mk('0.0.0.0', 'pw'), { ...tls, CASHWATCH_TLS_KEY: tlsFiles.cert }), /פגומים/);
  for (const p of ['8080', 'abc', '70000']) local(listenPlan(mk('0.0.0.0', 'pw'), { ...tls, CASHWATCH_TLS_PORT: p }), /TLS_PORT/);
  assert.throws(() => loadTls(tlsFiles, Date.parse('2200-01-01')), /תוקף התעודה פג/);
  assert.deepEqual(listenPlan(mk('0.0.0.0', 'pw'), tls), { host: '127.0.0.1', tls: { ...tlsFiles, host: '0.0.0.0', port: 8443 } });
  assert.deepEqual(listenPlan(mk('127.0.0.1', 'pw'), { CASHWATCH_HOST: '0.0.0.0', CASHWATCH_ALLOW_HTTP: '1' }), { host: '0.0.0.0' });
});

test('HTTPS: עובד עם סיסמה, העוגייה Secure, פנייה לא מוצפנת לא נענית, ופורט תפוס לא מפיל', async () => {
  await withServer({ password: 'dash-pass' }, async (_call, ctx) => {
    const problems: string[] = [];
    const srv = startTls(createApp(ctx), { ...tlsFiles, host: '127.0.0.1', port: 0 }, (m) => problems.push(m), () => {});
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as AddressInfo).port;
    const get = (p: string, headers: Record<string, string>, extra: https.RequestOptions = {}) => new Promise<http.IncomingMessage>((resolve, reject) => {
      https.get({ host: '127.0.0.1', port, path: p, headers, ca: fs.readFileSync(tlsFiles.cert), servername: 'localhost', agent: false, ...extra }, (r) => { r.resume(); resolve(r); }).on('error', reject);
    });
    assert.equal((await get('/api/state', anon)).statusCode, 401);
    assert.equal((await get('/api/state', basic('dash-pass'))).statusCode, 200);
    assert.match((await get(`/open?ticket=${mintTicket(ctx.dataDir)}`, anon)).headers['set-cookie']![0]!, /Secure/);
    await assert.rejects(get('/', anon, { maxVersion: 'TLSv1.2' }));
    await assert.rejects(new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: '/api/state', headers: basic('dash-pass'), agent: false }, resolve).on('error', reject); }));
    const second = startTls(createApp(ctx), { ...tlsFiles, host: '127.0.0.1', port }, (m) => problems.push(m), () => {});
    await new Promise((r) => setTimeout(r, 100));
    assert.match(problems.join(), /תפוס/);
    second.close(); srv.close(); srv.closeAllConnections();
  });
});

test('עומס על /api/state בזמן פתיחת נעילה: כל תשובה נעולה או מלאה, אף פעם לא חלקית', async () => {
  await withServer({ locked: true }, async (call) => {
    let done = false;
    const seen = { locked: 0, full: 0 };
    const hammer = async () => { while (!done) { const r = await call('GET', '/api/state'); assert.equal(r.status, 200); if (r.json.locked) { assert.equal(Object.keys(r.json).length, 2); seen.locked++; } else { assert.ok(r.text.includes('7777.77')); seen.full++; } } };
    const workers = Array.from({ length: 8 }, hammer);
    assert.equal((await call('POST', '/api/unlock', {}, { passphrase: PASS })).status, 200);
    await new Promise((r) => setTimeout(r, 100));
    done = true;
    await Promise.all(workers);
    assert.ok(seen.locked > 0 && seen.full > 0, JSON.stringify(seen));
  });
});

test('SMTP: בלי STARTTLS החיבור נעצר לפני שליחת הסיסמה', async () => {
  const lines: string[] = [];
  const srv = net.createServer((c) => { c.write('220 x ESMTP\r\n'); c.on('error', () => {}); c.on('data', (d) => { lines.push(String(d)); c.write(/^EHLO/i.test(String(d)) ? '250-x\r\n250 AUTH PLAIN LOGIN\r\n' : '502 no\r\n'); }); }).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const email = { enabled: true, host: 'smtp.example.com', port: 587, secure: false, user: 'me', from: 'a@b.c', to: ['a@b.c'] };
  const o = smtpOptions(email, { sources: {}, smtpPassword: 'MAILPASS' });
  assert.equal(o.requireTLS, true);
  assert.equal(o.tls.minVersion, 'TLSv1.2');
  assert.equal(smtpOptions({ ...email, host: 'localhost' }, { sources: {} }).requireTLS, false, 'שרת במחשב הזה');
  assert.equal(smtpOptions({ ...email, port: 465, secure: true }, { sources: {} }).requireTLS, false, 'כבר מוצפן מההתחלה');
  const t = nodemailer.createTransport({ ...o, host: '127.0.0.1', port: (srv.address() as AddressInfo).port });
  const err = await t.sendMail({ from: 'a@b.c', to: 'a@b.c', text: 'x' }).then(() => null, (e: { code?: string }) => e);
  t.close(); srv.close();
  assert.equal(err?.code, 'ETLS');
  assert.ok(!lines.join('').includes('AUTH') && !lines.join('').includes(Buffer.from('\0me\0MAILPASS').toString('base64')));
});

test('יומן: סודות ידועים מוסתרים בקובץ, ומספרים קצרים לא נפגעים', () => {
  assert.equal(redact('login p4ssword-long failed 123', ['p4ssword-long', 'p4ssword', '123']), 'login ••• failed 123');
  assert.equal(redact('request {"password":"my\\"secret\\\\value"}', ['my"secret\\value']), 'request {"password":"•••"}');
  assert.equal(safeExternalError('Error: parse failed, data: {"Sisma":"secret"}', ['secret']), 'האתר החזיר שגיאה בתשובת ההתחברות (פרטי הבקשה הוסתרו)');
  assert.equal(safeExternalError('First line only\nsecret and response body'), 'First line only');
  const dir = tmp(), orig = console.log; console.log = () => {};
  try { makeLogger(dir, () => ({ sources: { a: { password: 'TOPSECRET' } } }))('error for TOPSECRET'); } finally { console.log = orig; }
  const text = fs.readFileSync(path.join(dir, 'cashwatch.log'), 'utf8');
  assert.ok(text.includes('•••') && !text.includes('TOPSECRET'));
});

test('הרשאות תיקיית הנתונים: כשל ב-icacls מחזיר הסבר ולא נזרק', async () => {
  const sid = async (exe: string) => { if (exe === 'whoami.exe') return '"pc\\u","S-1-5-21-1-2-3-1001"'; throw new Error('Access is denied'); };
  assert.match((await restrictDataDir('X', sid))!, /הרשאות.*Access is denied/);
  assert.match((await restrictDataDir('X', async () => 'garbage'))!, /מזהה המשתמש/);
});

test('הרשאות תיקיית הנתונים ב-Windows אמיתי: רק המשתמש, SYSTEM ומנהלים, גם לקבצים קיימים וחדשים', { skip: process.platform !== 'win32' }, async () => {
  const dir = tmp();
  const userSid = /S-1-[\d-]+/.exec(execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }))?.[0];
  const isAdmin = execFileSync('whoami.exe', ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).includes('S-1-5-32-544');
  assert.ok(userSid, 'Windows returned the current user SID');
  execFileSync('icacls.exe', [dir, '/grant', '*S-1-1-0:(OI)(CI)R', '/q']); // Everyone
  fs.writeFileSync(path.join(dir, 'old.txt'), 'a');
  const aces = (p: string) => {
    const aclFile = path.join(os.tmpdir(), `cashwatch-acl-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
    try {
      execFileSync('icacls.exe', [p, '/save', aclFile], { stdio: 'ignore' });
      const sddl = fs.readFileSync(aclFile, 'utf16le');
      return [...sddl.matchAll(/S-1-[0-9-]+|\bSY\b|\bBA\b|\bWD\b/g)].map(([sid]) => sid === 'SY' ? 'S-1-5-18' : sid === 'BA' ? 'S-1-5-32-544' : sid === 'WD' ? 'S-1-1-0' : sid);
    } finally {
      fs.rmSync(aclFile, { force: true });
    }
  };
  assert.ok(aces(path.join(dir, 'old.txt')).includes('S-1-1-0'));
  assert.equal(await restrictDataDir(dir), null);
  fs.writeFileSync(path.join(dir, 'new.txt'), 'b');
  for (const f of ['old.txt', 'new.txt', '.']) {
    const ids = new Set(aces(path.join(dir, f)));
    assert.ok([...ids].every((sid) => sid === userSid || sid === 'S-1-5-18' || sid === 'S-1-5-32-544'), `${f}: unexpected ACL entries ${[...ids]}`);
    assert.ok(ids.has(userSid) || isAdmin, `${f}: current user has neither a direct ACL entry nor Administrators membership`);
    assert.ok(ids.has('S-1-5-18') && ids.has('S-1-5-32-544') && !ids.has('S-1-1-0'));
  }
  assert.equal(fs.readFileSync(path.join(dir, 'old.txt'), 'utf8'), 'a');
});
