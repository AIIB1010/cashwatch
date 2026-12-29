import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/**
 * בקשה יוצאת לכתובת שהמשתמש הגדיר (Webhook, healthcheck). הגוף מכיל נתונים פיננסיים, ולכן:
 * https בלבד ליעד ציבורי, בלי מעקב אחרי הפניות, ובדיקת ה-IP בתוך ה-lookup של החיבור עצמו –
 * כך שמתחברים רק לכתובת שנבדקה, גם אם ה-DNS משתנה בין הבדיקה לחיבור (OWASP SSRF Prevention).
 */
const list = (v4: Array<[string, number]>, v6: Array<[string, number]>) => {
  const b = new BlockList();
  for (const [a, p] of v4) b.addSubnet(a, p, 'ipv4');
  for (const [a, p] of v6) b.addSubnet(a, p, 'ipv6');
  return b;
};
const FORBIDDEN = list(
  [['0.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]],
  [['::', 128], ['fe80::', 10], ['ff00::', 8], ['fd00:ec2::254', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48]],
);
const LOOPBACK = list([['127.0.0.0', 8]], [['::1', 128]]);
const PRIVATE = list([['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]], [['fc00::', 7]]);

export type AddressKind = 'forbidden' | 'loopback' | 'private' | 'public';
export function classifyAddress(ip: string): AddressKind {
  const fam = isIP(ip) === 6 ? 'ipv6' : 'ipv4';
  if (!isIP(ip)) return 'forbidden';
  // כתובת IPv4 בתוך IPv6 (::ffff:a.b.c.d) נבדקת גם מול טווחי IPv4
  return FORBIDDEN.check(ip, fam) ? 'forbidden' : LOOPBACK.check(ip, fam) ? 'loopback' : PRIVATE.check(ip, fam) ? 'private' : 'public';
}

export class BlockedTargetError extends Error {}
const NEED_HTTPS = 'כתובת ציבורית חייבת להתחיל ב-https:// (אחרת הנתונים נשלחים גלויים)';

/** בודק כתובת אחת. literal = הכתובת נכתבה במפורש ב-URL, ולא הגיעה מ-DNS */
function checkAddress(ip: string, secure: boolean, literal: boolean, allowLan: boolean): void {
  const kind = classifyAddress(ip);
  if (kind === 'forbidden') throw new BlockedTargetError('כתובת מהסוג הזה חסומה (link-local, metadata או multicast)');
  if (kind === 'loopback' && !literal) throw new BlockedTargetError('השם מצביע למחשב הזה. כתוב localhost במפורש אם זו הכוונה');
  if (kind === 'private' && !literal && !allowLan) throw new BlockedTargetError('השם מצביע לכתובת ברשת הביתית. סמן "אפשר כתובת ברשת הביתית" או כתוב את כתובת ה-IP');
  if (kind === 'public' && !secure) throw new BlockedTargetError(NEED_HTTPS);
}

const bare = (u: URL) => u.hostname.replace(/^\[|\]$/g, '');

/** בדיקה בזמן שמירה, בלי רשת. מחזיר הסבר או null אם תקין */
export function targetProblem(raw: string, allowLan: boolean): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'כתובת לא תקינה'; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'הכתובת חייבת להתחיל ב-https:// או http://';
  const secure = u.protocol === 'https:', host = bare(u);
  if (isIP(host)) { try { checkAddress(host, secure, true, allowLan); } catch (e) { return (e as Error).message; } }
  else if (!secure && host !== 'localhost' && !allowLan) return NEED_HTTPS;
  return null;
}

export interface SafeRequestInit { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; allowLan?: boolean; resolve?: (host: string) => Promise<Array<{ address: string; family: number }>> }

export function safeRequest(raw: string, init: SafeRequestInit = {}): Promise<{ ok: boolean; status: number }> {
  return new Promise((resolve, reject) => {
    const allowLan = !!init.allowLan;
    const problem = targetProblem(raw, allowLan);
    if (problem) return reject(new BlockedTargetError(problem));
    const u = new URL(raw);
    const secure = u.protocol === 'https:';
    const local = bare(u) === 'localhost';
    const find = init.resolve ?? ((h: string) => dns.promises.lookup(h, { all: true }));
    const lookup: LookupFunction = (host, opts, cb) => {
      find(host).then((all) => {
        if (!all.length) throw new Error('השם לא נמצא ב-DNS');
        for (const a of all) checkAddress(a.address, secure, local && classifyAddress(a.address) === 'loopback', allowLan);
        if (opts.all) cb(null, all); else cb(null, all[0]!.address, all[0]!.family);
      }).catch((e: Error) => cb(e as NodeJS.ErrnoException, '', 0));
    };
    // agent: false – חיבור ממוחזר לא עובר דרך lookup, ולכן היה עוקף את הבדיקה
    const req = (secure ? https : http).request(u, { method: init.method ?? 'GET', headers: { ...init.headers, ...(init.body !== undefined ? { 'Content-Length': String(Buffer.byteLength(init.body)) } : {}) }, lookup, agent: false, signal: init.signal }, (res) => {
      const status = res.statusCode ?? 0;
      res.destroy(); // תוכן התשובה לא נחוץ
      if (status >= 300 && status < 400) reject(new BlockedTargetError('השרת הפנה לכתובת אחרת, וההפניה נחסמה. הגדר את הכתובת הסופית'));
      else resolve({ ok: status >= 200 && status < 300, status });
    });
    req.on('error', reject);
    req.end(init.body);
  });
}
