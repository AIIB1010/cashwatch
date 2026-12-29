import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { classifyAddress, safeRequest, targetProblem } from '../src/safeRequest.ts';
import { sendWebhook } from '../src/webhooks.ts';

const dnsTo = (...ips: string[]) => async () => ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
async function server(handler: http.RequestListener, fn: (port: number, hits: http.IncomingMessage[]) => Promise<void>) {
  const hits: http.IncomingMessage[] = [];
  const s = http.createServer((q, r) => { hits.push(q); handler(q, r); }).listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  try { await fn((s.address() as AddressInfo).port, hits); } finally { s.close(); s.closeAllConnections(); }
}

test('סיווג כתובות, כולל IPv4 בתוך IPv6, metadata ו-NAT64', () => {
  const cases: Array<[string, string]> = [
    ['8.8.8.8', 'public'], ['2606:4700::1', 'public'], ['::ffff:8.8.8.8', 'public'],
    ['127.0.0.1', 'loopback'], ['127.9.9.9', 'loopback'], ['::1', 'loopback'], ['::ffff:127.0.0.1', 'loopback'], ['::ffff:7f00:1', 'loopback'],
    ['10.1.2.3', 'private'], ['172.16.0.1', 'private'], ['192.168.1.5', 'private'], ['100.100.1.1', 'private'], ['fd12::1', 'private'], ['::ffff:192.168.1.5', 'private'],
    ['169.254.169.254', 'forbidden'], ['::ffff:169.254.169.254', 'forbidden'], ['::ffff:a9fe:a9fe', 'forbidden'], ['fe80::1', 'forbidden'], ['fd00:ec2::254', 'forbidden'],
    ['0.0.0.0', 'forbidden'], ['::', 'forbidden'], ['224.0.0.1', 'forbidden'], ['ff02::1', 'forbidden'], ['64:ff9b::a9fe:a9fe', 'forbidden'], ['255.255.255.255', 'forbidden'], ['nonsense', 'forbidden'],
  ];
  for (const [ip, want] of cases) assert.equal(classifyAddress(ip), want, ip);
});

test('בדיקה בזמן שמירה: http ציבורי נחסם, IP פרטי ו-localhost מפורשים מותרים, וצורות עקיפה של IP מנורמלות', () => {
  for (const ok of ['https://example.com/h', 'http://localhost:8123/x', 'http://127.0.0.1/x', 'http://192.168.1.5:8123/api', 'https://10.0.0.2/', 'http://[::1]:9/']) assert.equal(targetProblem(ok, false), null, ok);
  for (const bad of ['http://example.com/h', 'http://8.8.8.8/', 'ftp://x/', 'nope', 'http://169.254.169.254/latest', 'http://[::ffff:169.254.169.254]/', 'http://2852039166/', 'http://0xa9fea9fe/', 'http://0.0.0.0/', 'http://ha.local/']) assert.ok(targetProblem(bad, false), bad);
  assert.equal(targetProblem('http://ha.local/', true), null);
});

test('שם שמצביע ליעד פנימי נחסם לפני חיבור; רשת ביתית רק בסימון מפורש', async () => {
  const go = (ips: string[], allowLan = false, url = 'https://hook.example/') => safeRequest(url, { resolve: dnsTo(...ips), allowLan, signal: AbortSignal.timeout(300) });
  await assert.rejects(go(['127.0.0.1']), /למחשב הזה/);
  await assert.rejects(go(['127.0.0.1'], true), /למחשב הזה/, 'גם עם רשת ביתית');
  await assert.rejects(go(['169.254.169.254'], true), /חסומה/);
  await assert.rejects(go(['::ffff:169.254.169.254'], true), /חסומה/);
  await assert.rejects(go(['192.168.1.5']), /ברשת הביתית/);
  await assert.rejects(go(['8.8.8.8', '192.168.1.5']), /ברשת הביתית/, 'מספיקה כתובת אחת אסורה');
  await assert.rejects(go(['8.8.8.8'], true, 'http://hook.example/'), /https/, 'http לשם שהתברר כציבורי');
  await assert.rejects(go([]), /DNS/);
});

test('DNS rebinding: הכתובת נבדקת ונקבעת באותו חיפוש, והחיבור לא ממוחזר', async () => {
  await server((_q, r) => r.end('ok'), async (port, hits) => {
    let n = 0;
    const flip = async () => { n++; return [{ address: n === 1 ? '127.0.0.1' : '169.254.169.254', family: 4 }]; };
    assert.equal((await safeRequest(`http://localhost:${port}/`, { resolve: flip })).status, 200);
    assert.equal(n, 1, 'חיפוש אחד לחיבור: אין חיפוש שני שלא נבדק');
    await assert.rejects(safeRequest(`http://localhost:${port}/`, { resolve: flip }), /חסומה/, 'החיבור הקודם לא ממוחזר');
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.headers.host, `localhost:${port}`, 'כותרת Host לפי השם המקורי');
  });
});

test('הפניה לא נעקבת, והגוף נשלח פעם אחת בלבד', async () => {
  await server((q, r) => { if (q.url === '/a') r.writeHead(307, { Location: '/b' }).end(); else r.end(); }, async (port, hits) => {
    const res = await sendWebhook(`http://127.0.0.1:${port}/a`, 'secret', 'test', { a: 1 });
    assert.equal(res.ok, false);
    assert.match(res.error!, /הפנה/);
    assert.equal(hits.length, 1);
    const ok = await sendWebhook(`http://127.0.0.1:${port}/ok`, 'secret', 'test', { a: 'שלום' });
    assert.deepEqual(ok, { ok: true, status: 200 });
    assert.ok(hits[1]!.headers['x-cashwatch-signature']);
  });
});

test('שרת שלא עונה: נעצר בזמן הקצוב', async () => {
  await server(() => { /* לא עונה */ }, async (port) => {
    await assert.rejects(safeRequest(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(200) }));
  });
});
