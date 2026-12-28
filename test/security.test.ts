import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { hostAllowed, safeListenHost } from '../src/access.ts';
import { createApiToken } from '../src/apiV1.ts';
import { createContext, type AppContext } from '../src/app.ts';
import { configSchema } from '../src/config.ts';
import { restrictDataDir } from '../src/dataAcl.ts';
import { makeLogger, redact } from '../src/logger.ts';
import { smtpOptions } from '../src/notify/channels.ts';
import { MockScrapeProvider } from '../src/scrape/mock.ts';
import { createApp } from '../src/server.ts';
import { openSettings } from '../src/settings.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cw-sec-'));
interface Res { status: number; headers: http.IncomingHttpHeaders; text: string; json: any }
type Call = (method: string, url: string, headers?: Record<string, string>, body?: unknown) => Promise<Res>;
const PASS = 'correct horse battery';
const basic = (p: string) => ({ authorization: `Basic ${Buffer.from(`u:${p}`).toString('base64')}` });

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
    const q = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...(method === 'GET' ? {} : { 'x-requested-with': 'cashwatch', 'content-type': 'application/json' }), ...headers } }, (res) => {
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
    assert.equal((await call('GET', '/api/state')).status, 401);
    assert.equal((await call('GET', '/')).status, 401);
    assert.equal((await call('GET', '/api/state', basic('dash-pass'))).status, 200);
  });
  await withServer({ locked: true, password: 'dash-pass' }, async (call) => {
    assert.equal((await call('GET', '/api/state')).status, 401, 'הסיסמה נאכפת גם כשנעול');
    assert.equal((await call('POST', '/api/unlock', {}, { passphrase: PASS })).status, 401);
    assert.equal((await call('GET', '/api/state', basic('dash-pass'))).json.locked, true);
    assert.equal((await call('POST', '/api/unlock', basic('dash-pass'), { passphrase: PASS })).status, 200);
    assert.equal((await call('GET', '/api/state')).status, 401, 'וגם אחרי הפתיחה');
    assert.ok((await call('GET', '/api/state', basic('dash-pass'))).text.includes('7777.77'));
  });
});

test('סיסמת דשבורד ששמורה רק בסודות מתחילה לחול מיד אחרי פתיחת הנעילה', async () => {
  await withServer({}, async (call, ctx) => {
    ctx.settings!.updateSecrets((s) => { s.dashboardPassword = 'stored-pass'; });
    assert.equal((await call('GET', '/api/state')).status, 401);
    assert.equal((await call('GET', '/api/state', basic('stored-pass'))).status, 200);
  });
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

test('האזנה לרשת בלי סיסמה חוזרת ל-127.0.0.1', () => {
  const mk = (host: string, dashboardPassword?: string) => ({ config: { dashboard: { host } }, secrets: { dashboardPassword }, log: () => {} }) as unknown as AppContext;
  assert.equal(safeListenHost(mk('0.0.0.0')), '127.0.0.1');
  assert.equal(safeListenHost(mk('192.168.1.5')), '127.0.0.1');
  assert.equal(safeListenHost(mk('::')), '127.0.0.1');
  assert.equal(safeListenHost(mk('0.0.0.0', 'pw')), '0.0.0.0');
  assert.equal(safeListenHost(mk('127.0.0.1')), '127.0.0.1');
  assert.equal(safeListenHost(mk('localhost')), 'localhost');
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
  execFileSync('icacls.exe', [dir, '/grant', '*S-1-1-0:(OI)(CI)R', '/q']); // Everyone
  fs.writeFileSync(path.join(dir, 'old.txt'), 'a');
  const aces = (p: string) => execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Acl -LiteralPath '${p}').GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | % { $_.IdentityReference.Value }`], { encoding: 'utf8' }).split(/\s+/).filter(Boolean);
  assert.ok(aces(path.join(dir, 'old.txt')).includes('S-1-1-0'));
  assert.equal(await restrictDataDir(dir), null);
  fs.writeFileSync(path.join(dir, 'new.txt'), 'b');
  for (const f of ['old.txt', 'new.txt', '.']) {
    const ids = new Set(aces(path.join(dir, f)));
    assert.equal(ids.size, 3, `${f}: ${[...ids]}`);
    assert.ok(ids.has('S-1-5-18') && ids.has('S-1-5-32-544') && !ids.has('S-1-1-0'));
  }
  assert.equal(fs.readFileSync(path.join(dir, 'old.txt'), 'utf8'), 'a');
});
