import type express from 'express';
import { z } from 'zod';
import { csvCell } from './apiV1.ts';
import type { AppContext } from './app.ts';
import { effectiveChargeMatch, type Config } from './config.ts';
import type { Store } from './db.ts';
import { makeMatcher, recurringFinder } from './engine/analyze.ts';
import { todayIn } from './engine/dates.ts';
import type { Txn } from './types.ts';
import { validationMessage } from './validation.ts';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(d)), 'תאריך לא קיים').optional();
const query = z.object({
  /** all / banks / cards / מזהה מקור */
  source: z.string().max(80).default('all'),
  /** 4 ספרות אחרונות של כרטיס */
  ref: z.string().max(40).optional(),
  from: day, to: day,
  /** תאריך חיוב של כרטיס: העסקאות שמרכיבות אותו */
  charge: day,
  /** עם charge: כולל עסקאות שעוד ממתינות, כמו בתחזית */
  pending: z.literal('1').optional(),
  type: z.enum(['all', 'in', 'out', 'pending']).default('all'),
  q: z.string().trim().max(100).default(''),
  sort: z.enum(['new', 'old', 'big', 'small']).default('new'),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});
export type TxnQuery = z.infer<typeof query>;

const CHUNK = 10_000;
const SORT: Record<TxnQuery['sort'], (a: Txn, b: Txn) => number> = {
  new: () => 0, // כך המסד מחזיר
  old: (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0),
  big: (a, b) => Math.abs(b.amount) - Math.abs(a.amount),
  small: (a, b) => Math.abs(a.amount) - Math.abs(b.amount),
};

/** כל מילה בחיפוש חייבת להופיע בתיאור, בפירוט, בקטגוריה או בסכום */
function matches(t: Txn, words: string[]): boolean {
  const text = `${t.description} ${t.memo} ${t.category ?? ''} ${Math.abs(t.amount)} ${Math.abs(t.amount).toFixed(2)}`.toLowerCase();
  return words.every((w) => text.includes(w));
}

/** סינון בזיכרון, כי התיאור והסכום מוצפנים במסד ואי אפשר לחפש בהם ב-SQL */
export function findTxns(store: Store, config: Config, f: TxnQuery): Txn[] {
  const banks = new Set(config.banks.map((b) => b.id)), cards = new Set(config.cards.map((c) => c.id));
  const wanted = f.source === 'all' ? new Set([...banks, ...cards]) : f.source === 'banks' ? banks : f.source === 'cards' ? cards : new Set([f.source]);
  const sourceId = wanted.size === 1 ? [...wanted][0] : undefined;
  const all: Txn[] = [];
  for (let offset = 0; ; offset += CHUNK) {
    const part = store.queryTxns({ sourceId, from: f.from, to: f.to, limit: CHUNK, offset });
    all.push(...part);
    if (part.length < CHUNK) break;
  }
  const words = f.q.toLowerCase().replace(/[₪,]/g, '').split(/\s+/).filter(Boolean);
  return all.filter((t) => wanted.has(t.sourceId)
    && (!f.ref || t.accountRef === f.ref)
    && (!f.charge || (t.status === 'pending' ? f.pending === '1' : t.processedDate === f.charge))
    && (f.type === 'all' || (f.type === 'pending' ? t.status === 'pending' : f.type === 'in' ? t.amount > 0 : t.amount < 0))
    && matches(t, words)).sort(SORT[f.sort]);
}

/** בנק וכרטיס מסוכמים בנפרד: חיוב הכרטיס כבר מופיע בבנק, וסכום אחד היה סופר אותו פעמיים */
export function totals(txns: Txn[], banks: Set<string>): Record<'bank' | 'card', { count: number; in: number; out: number }> {
  const out = { bank: { count: 0, in: 0, out: 0 }, card: { count: 0, in: 0, out: 0 } };
  for (const t of txns) {
    const g = out[banks.has(t.sourceId) ? 'bank' : 'card'];
    g.count++;
    if (t.amount > 0) g.in += t.amount; else g.out += t.amount;
  }
  return out;
}

/** קובץ ל-Excel: כותרות בעברית, BOM כדי שהעברית תיקרא נכון, וניטרול נוסחאות בכל שדה טקסט */
export function txnsToHebrewCsv(txns: Txn[], labels: Map<string, string>, banks: Set<string>): string {
  const head = ['תאריך', 'תאריך חיוב', 'חשבון', 'כרטיס', 'תיאור', 'פירוט', 'סכום בש"ח', 'מצב', 'סכום מקורי', 'מטבע', 'תשלום', 'מתוך', 'קטגוריה'];
  const text = (v: unknown) => csvCell(v, true);
  const rows = txns.map((t) => [t.date, t.processedDate, text(labels.get(t.sourceId) ?? t.sourceId), banks.has(t.sourceId) ? '' : text(t.accountRef), text(t.description), text(t.memo), t.amount,
    t.status === 'pending' ? 'ממתינה' : 'סופית', csvCell(t.originalAmount), text(t.originalCurrency), csvCell(t.installmentNo), csvCell(t.installmentTotal), text(t.category)].join(','));
  return `\uFEFF${[head.map((x) => csvCell(x)).join(','), ...rows].join('\r\n')}\r\n`;
}

export function registerTransactions(app: express.Express, ctx: AppContext): void {
  const load = (raw: unknown) => {
    const f = query.parse(raw);
    if (f.from && f.to && f.from > f.to) throw new z.ZodError([{ code: 'custom', path: [], message: 'תאריך ההתחלה מאוחר מתאריך הסיום.' }]);
    const labels = new Map([...ctx.config.banks, ...ctx.config.cards].map((s) => [s.id, s.label]));
    return { f, labels, banks: new Set(ctx.config.banks.map((b) => b.id)), txns: findTxns(ctx.store, ctx.config, f) };
  };
  const handle = (fn: (raw: unknown) => unknown): express.RequestHandler => (req, res) => {
    try { res.json(fn(req.query)); } catch (e) {
      if (e instanceof z.ZodError) return void res.status(400).json({ error: validationMessage(e) });
      throw e;
    }
  };
  app.get('/api/transactions', handle((raw) => {
    const { f, banks, txns } = load(raw);
    const issuers = ctx.config.cards.map((c) => makeMatcher(effectiveChargeMatch(c, ctx.config.cards)));
    const isCharge = (t: Txn) => banks.has(t.sourceId) && t.amount < 0 && issuers.some((m) => m?.(`${t.description} ${t.memo}`));
    const recurringOf = recurringFinder(ctx.store.listRecurring());
    return {
      count: txns.length, totals: totals(txns, banks), partial: ctx.store.unreadable().size > 0,
      transactions: txns.slice(f.offset, f.offset + f.limit).map((t) => {
        const bank = banks.has(t.sourceId), cardCharge = isCharge(t);
        return { ...t, kind: bank ? 'bank' : 'card', cardCharge, recurringId: bank && !cardCharge ? recurringOf(t) : null };
      }),
    };
  }));
  app.get('/api/transactions/csv', handle((raw) => {
    const { labels, banks, txns } = load(raw);
    return { fileName: `cashwatch-${todayIn(ctx.config.timezone)}.csv`, count: txns.length, content: txnsToHebrewCsv(txns, labels, banks) };
  }));
}
