import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { writeFileAtomic } from './crypto.ts';
import type { Store } from './db.ts';

/**
 * כל משתמש במחשב יכול להתחבר ל-127.0.0.1, ולכן הכתובת לבדה לא מוכיחה כלום. ההוכחה היא קריאת הקובץ .access-key,
 * שתיקיית הנתונים מגבילה למשתמש הנוכחי. מי שקורא אותו חותם כרטיס חד-פעמי, והשרת מחליף אותו בעוגייה.
 * המפתח עצמו לא נשלח אף פעם, גם לא לתוכנה זרה שתפסה את הפורט. אותו חישוב נמצא גם ב-windows/CashWatch-Tray.ps1.
 */
const KEY_FILE = '.access-key';
const CONTEXT = 'cashwatch-open:v1:';
/** מספיק לפתיחת דפדפן איטית מיד אחרי הדלקת המחשב */
const TICKET_MS = 5 * 60_000;
const SKEW_MS = 5_000;
const DAY_MS = 86_400_000;
const SESSION_MS = 30 * DAY_MS;
const MAX_SESSIONS = 50;
const KV = 'sessions';

function accessKey(dataDir: string): Buffer {
  const file = path.join(dataDir, KEY_FILE);
  let text = '';
  try { text = fs.readFileSync(file, 'utf8').trim(); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  if (/^[0-9a-f]{64}$/.test(text)) return Buffer.from(text, 'hex');
  const key = randomBytes(32);
  writeFileAtomic(file, key.toString('hex'));
  return key;
}
/** נקרא בעליית השרת, כדי שהמגש ימצא את הקובץ */
export const ensureAccessKey = (dataDir: string): void => { accessKey(dataDir); };

const sign = (key: Buffer, payload: string) => createHmac('sha256', key).update(CONTEXT + payload).digest();

export function mintTicket(dataDir: string, now = Date.now()): string {
  const payload = `${now}.${randomBytes(16).toString('hex')}`;
  return `${payload}.${sign(accessKey(dataDir), payload).toString('hex')}`;
}
export const openUrl = (base: string, dataDir: string): string => `${base}/open?ticket=${mintTicket(dataDir)}`;

interface Session { h: string; exp: number }
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
/** עוגיות משותפות לכל הפורטים באותו מחשב, ולכן הפורט בשם: הדמו לא דורס את הכניסה האמיתית */
const cookieName = (req: Request) => `cashwatch_${req.socket.localPort}`;

export class Sessions {
  /** כרטיס שמומש, עד שיפוג ממילא */
  private readonly used = new Map<string, number>();
  constructor(private readonly store: Store, private readonly dataDir: string, private readonly now: () => number = Date.now) {}

  redeem(ticket: unknown): boolean {
    const m = typeof ticket === 'string' ? /^((\d{13})\.[0-9a-f]{32})\.([0-9a-f]{64})$/.exec(ticket) : null;
    if (!m) return false;
    const now = this.now(), at = Number(m[2]);
    if (at > now + SKEW_MS || now - at > TICKET_MS) return false;
    if (!timingSafeEqual(sign(accessKey(this.dataDir), m[1]!), Buffer.from(m[3]!, 'hex'))) return false;
    for (const [t, exp] of this.used) if (exp < now) this.used.delete(t);
    if (this.used.has(m[1]!)) return false;
    this.used.set(m[1]!, at + TICKET_MS);
    return true;
  }

  private load(): Session[] {
    try {
      const list = JSON.parse(this.store.getKv(KV) ?? '[]') as Session[];
      return Array.isArray(list) ? list.filter((s) => typeof s?.h === 'string' && s.exp > this.now()) : [];
    } catch { return []; }
  }
  private save(list: Session[]): void { this.store.setKv(KV, JSON.stringify(list.slice(-MAX_SESSIONS))); }

  private setCookie(req: Request, res: Response, token: string): void {
    // Strict: קישור מאתר או ממייל לתוכנה אחרת על פורט אחר במחשב לא יישא איתו את העוגייה
    res.cookie(cookieName(req), token, { httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/', maxAge: SESSION_MS });
  }

  start(req: Request, res: Response): void {
    const token = randomBytes(32).toString('base64url');
    this.save([...this.load(), { h: hash(token), exp: this.now() + SESSION_MS }]);
    this.setCookie(req, res, token);
  }

  /** בודק את העוגייה, ומאריך אותה פעם ביום כל עוד משתמשים בה */
  valid(req: Request, res: Response): boolean {
    const prefix = `${cookieName(req)}=`;
    const token = (req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(prefix))?.slice(prefix.length);
    if (!token) return false;
    const list = this.load(), h = hash(token);
    const s = list.find((x) => x.h === h);
    if (!s) return false;
    if (s.exp - this.now() < SESSION_MS - DAY_MS) {
      s.exp = this.now() + SESSION_MS;
      this.save(list);
      this.setCookie(req, res, token);
    }
    return true;
  }
}
