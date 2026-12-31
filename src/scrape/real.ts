import { effectiveAmount, effectiveBankAmount } from './amounts.ts';
import { applyLibraryPatches } from './patches.ts';
import { closeBrowser } from './browserLifecycle.ts';
import { interactiveLogin } from './interactive.ts';
import { BrowserLaunchError, launchBrowser } from './browsers.ts';
import { LOGIN_URLS, pruneProfileCaches } from './profile.ts';
import { localDate } from '../engine/dates.ts';
import type { ScrapeOutcome, ScrapeProvider, ScrapeRequest, ScrapedAccount } from './types.ts';

/**
 * שכבת האיסוף האמיתית – עוטפת את israeli-bank-scrapers (פותחת דפדפן headless ונכנסת לאתר הבנק/חברת האשראי
 * בדיוק כמו שאתה עושה ידנית). נטענת דינמית כדי שהדמו/הבדיקות לא ידרשו דפדפן.
 */
export class RealScrapeProvider implements ScrapeProvider {
  async interactiveLogin(o: { provider: string; profileDir: string; url?: string; onOpen?: () => void }): Promise<void> {
    await interactiveLogin({ profileDir: o.profileDir, url: o.url ?? LOGIN_URLS[o.provider] ?? 'about:blank', onOpen: o.onOpen });
  }

  async requestOtp(phoneNumber: string): Promise<(code: string) => Promise<string>> {
    applyLibraryPatches();
    const lib = await import('israeli-bank-scrapers');
    const scraper = lib.createScraper({ companyId: lib.CompanyTypes.oneZero, startDate: new Date() } as never);
    const sent = await scraper.triggerTwoFactorAuth(phoneNumber);
    if (!sent.success) throw new Error(`הבנק לא שלח קוד: ${sent.errorMessage}`);
    return async (code) => {
      const res = await scraper.getLongTermTwoFactorToken(code);
      if (!res.success) throw new Error(`הבנק לא קיבל את הקוד: ${res.errorMessage}`);
      return res.longTermTwoFactorAuthToken;
    };
  }

  async scrape(req: ScrapeRequest): Promise<ScrapeOutcome> {
    applyLibraryPatches();
    const lib = await import('israeli-bank-scrapers');
    const company = (lib.CompanyTypes as Record<string, string>)[req.provider];
    if (!company) return { ok: false, errorType: 'GENERIC', errorMessage: `ספק לא נתמך: ${req.provider}` };

    const args = process.env.CASHWATCH_NO_SANDBOX === '1' ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : [];
    args.push('--disable-blink-features=AutomationControlled');

    // מפעילים את הדפדפן בעצמנו, כדי שנוכל לסגור אותו בכוח כשניסיון נתקע (אחרת נשאר חלון פתוח על הפרופיל)
    let browser: import('puppeteer').Browser;
    try {
      browser = await launchBrowser(req.profileDir, { headless: process.env.CASHWATCH_SHOW_BROWSER !== '1', args, timeout: Math.min(req.timeoutMs, 60_000) });
    } catch (e) {
      if (e instanceof BrowserLaunchError) return { ok: false, errorType: e.type, errorMessage: e.message };
      throw e;
    }
    let screenshotBeforePageClose: Buffer | undefined;
    let abortCleanup: Promise<void> | undefined;
    const kill = () => {
      // The runner's outer timeout aborts this scraper. Save the live bank page before closing
      // Chromium so the failure view reflects the actual stuck screen (CAPTCHA, login, or load).
      abortCleanup ??= (async () => {
        try {
          const pages = await browser.pages();
          const page = pages.find((p) => /^https?:\/\//i.test(p.url())) ?? pages[0];
          if (page) {
            const image = await Promise.race([
              page.screenshot({ type: 'png' }).then((value) => Buffer.from(value)),
              new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 4_000)),
            ]);
            if (image && image.length > 5_000) req.saveDiagnostic?.('screenshot', image);
          }
        } catch { /* timeout cleanup must continue even if the page cannot be captured */ }
        await closeBrowser(browser);
      })();
    };
    req.signal?.addEventListener('abort', kill, { once: true });
    if (req.signal?.aborted) kill();
    const scraper = lib.createScraper({
      companyId: company as never,
      startDate: req.startDate,
      futureMonthsToScrape: req.kind === 'card' ? req.futureMonths : undefined,
      combineInstallments: false,
      browser,
      verbose: false,
      timeout: req.timeoutMs,
      defaultTimeout: req.timeoutMs,
      navigationRetryCount: 1,
      optInFeatures: req.provider === 'mizrahi' ? ['mizrahi:compositeTransactionIdentifier'] : undefined,
      skipCloseBrowser: true,
      preparePage: async (page: import('puppeteer').Page) => {
        const capturePage = async () => {
          try {
            const image = Buffer.from(await page.screenshot({ type: 'png' }));
            if (image.length > 5_000) screenshotBeforePageClose = image;
          } catch { /* הדף אולי כבר נסגר */ }
        };
        const closePage = page.close.bind(page);
        page.close = async (options) => {
          await capturePage();
          return closePage(options);
        };
      },
      includeRawTransaction: req.provider === 'mizrahi',
    } as never);

    const creds = { ...req.credentials } as Record<string, unknown>;
    // One Zero: אימות דו-שלבי בעזרת טוקן ארוך-טווח (otpLongTermToken) – נוצר פעם אחת ב-otp-setup
    (globalThis as { __cashwatchLoggedOut?: boolean }).__cashwatchLoggedOut = false;
    if (req.provider === 'mizrahi') {
      const g = globalThis as { __cashwatchMizrahiInvalidAmountRows?: unknown[]; __cashwatchMizrahiPendingRows?: unknown[] };
      g.__cashwatchMizrahiInvalidAmountRows = undefined;
      g.__cashwatchMizrahiPendingRows = undefined;
    }
    let result;
    let failureUrl: string | undefined;
    let needsUserVerification = false;
    let invalidAmountCount = 0;
    try {
      result = await scraper.scrape(creds as never);
      if (!result.success) {
        // הצילום נלקח לפני שהספרייה סוגרת את הדף, ונשמר מוצפן (הספרייה עצמה הייתה כותבת קובץ גלוי)
        if (screenshotBeforePageClose) req.saveDiagnostic?.('screenshot', screenshotBeforePageClose);
        // שומרים את כתובת דף הכשל מאותו פרופיל. כך אפשר לפתוח למשתמש את דף האימות עצמו,
        // ולא להתחיל שוב מדף הבית. אין ניסיון לפתור CAPTCHA אוטומטית.
        const pages = await browser.pages();
        for (const page of pages) {
          const url = page.url();
          if (/^https?:\/\//i.test(url) && !failureUrl) failureUrl = url;
          try {
            const text = await page.evaluate(() => document.body?.innerText ?? '');
            if (/(captcha|recaptcha|hcaptcha|i['’]?m not a robot|אני\s+לא\s+רובוט|אימות\s+אנושי|verify you are human|security check)/i.test(text)) needsUserVerification = true;
          } catch { /* הדף נסגר תוך כדי הכשל */ }
        }
      } else {
        const amountFor = (t: { chargedAmount?: number; originalAmount?: number; originalCurrency?: string; chargedCurrency?: string }) =>
          req.kind === 'card' ? effectiveAmount(t) : effectiveBankAmount(t);
        invalidAmountCount = (result.accounts ?? []).reduce((n, a) => n + a.txns.filter((t) => !Number.isFinite(amountFor(t))).length, 0);
        if (invalidAmountCount) {
          const image = screenshotBeforePageClose ?? await (await browser.pages())[0]?.screenshot({ type: 'png', fullPage: true }).catch(() => undefined);
          if (image) req.saveDiagnostic?.('screenshot', image);
          if (req.provider === 'mizrahi') {
            const invalid = (result.accounts ?? []).flatMap((a) => a.txns.map((t, index) => ({ t, index })))
              .filter(({ t }) => !Number.isFinite(amountFor(t)))
              .map(({ t, index }) => {
                const raw = (t as typeof t & { rawTransaction?: unknown }).rawTransaction;
                const amountFields: Array<{ key: string; type: string; value: string | number | null }> = [];
                const visitRaw = (value: unknown, prefix = '', depth = 0) => {
                  if (!value || typeof value !== 'object' || depth > 5) return;
                  if (Array.isArray(value)) { value.forEach((child, i) => visitRaw(child, `${prefix}[${i}]`, depth + 1)); return; }
                  for (const [key, child] of Object.entries(value)) {
                    const fullKey = prefix ? `${prefix}.${key}` : key;
                    if (/amount|sum|schum/i.test(key)) amountFields.push({ key: fullKey, type: typeof child, value: typeof child === 'number' || typeof child === 'string' ? child : null });
                    if (child && typeof child === 'object') visitRaw(child, fullKey, depth + 1);
                  }
                };
                visitRaw(raw);
                return {
                  index,
                  keys: Object.keys(t),
                  chargedAmountType: typeof t.chargedAmount,
                  chargedAmount: typeof t.chargedAmount === 'number' && Number.isNaN(t.chargedAmount) ? 'NaN' : t.chargedAmount ?? null,
                  originalAmountType: typeof t.originalAmount,
                  originalAmount: typeof t.originalAmount === 'number' && Number.isNaN(t.originalAmount) ? 'NaN' : t.originalAmount ?? null,
                  incomeAmountStrType: typeof (t as typeof t & { incomeAmountStr?: unknown }).incomeAmountStr,
                  incomeAmountStr: (t as typeof t & { incomeAmountStr?: unknown }).incomeAmountStr ?? null,
                  amountFields,
                };
              });
            const bankRows = (globalThis as { __cashwatchMizrahiInvalidAmountRows?: unknown[] }).__cashwatchMizrahiInvalidAmountRows ?? [];
            const pendingRows = (globalThis as { __cashwatchMizrahiPendingRows?: unknown[] }).__cashwatchMizrahiPendingRows ?? [];
            req.saveDiagnostic?.('invalid-amount', Buffer.from(JSON.stringify({ transactions: invalid, bankRows, pendingRows }, null, 2)));
          }
        }
      }
    } finally {
      req.signal?.removeEventListener('abort', kill);
      if (abortCleanup) await abortCleanup;
      else await closeBrowser(browser);
      try { pruneProfileCaches(req.profileDir); } catch { /* לא קריטי */ }
    }
    if (!result.success) {
      const msg = result.errorMessage ?? '';
      if (req.provider === 'max' && msg === 'CASHWATCH_INVALID_MAX_PAYMENT') {
        return { ok: false, errorType: 'INVALID_DATA', errorMessage: 'MAX החזירה חיוב הלוואה בלי סכום או תאריך תקין. הנתונים הקודמים נשמרו.' };
      }
      if (req.provider === 'max' && msg.startsWith('Unknown transaction type ')) {
        return { ok: false, errorType: 'UNSUPPORTED_TRANSACTION', errorMessage: msg };
      }
      if (req.provider === 'visaCal' && msg.startsWith('CAL_FETCH ')) {
        return { ok: false, errorType: 'NETWORK_CAL', errorMessage: 'החיבור אל api.cal-online.co.il נכשל בעת משיכת ' + msg.slice('CAL_FETCH '.length) };
      }
      if ((globalThis as { __cashwatchLoggedOut?: boolean }).__cashwatchLoggedOut) {
        return { ok: false, errorType: 'SESSION_CONFLICT', errorMessage: 'הבנק הציג דף יציאה (התחברות אחרת פתוחה)', failureUrl, needsUserVerification };
      }
      if (/Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/i.test(msg)) {
        return { ok: false, errorType: 'INTERNAL', errorMessage: `תקלה בהתקנת התוכנה (חסר קובץ): ${msg.slice(0, 160)}`, failureUrl, needsUserVerification };
      }
      if (/CASHWATCH_BAD_CREDENTIALS/.test(msg)) {
        return { ok: false, errorType: 'INVALID_PASSWORD', errorMessage: 'האתר הציג שהפרטים שגויים', failureUrl, needsUserVerification };
      }
      if (/net::ERR_|Not attached to an active page|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|Navigation failed|Target closed/i.test(msg)) {
        return { ok: false, errorType: 'NETWORK', errorMessage: `האתר לא נגיש או שהחיבור נחסם (${msg.slice(0, 120)})`, failureUrl, needsUserVerification };
      }
      return { ok: false, errorType: String(result.errorType ?? 'GENERIC'), errorMessage: result.errorMessage ?? 'שגיאה לא ידועה', failureUrl, needsUserVerification };
    }
    if (invalidAmountCount) {
      return { ok: false, errorType: 'INVALID_DATA', errorMessage: `האתר החזיר ${invalidAmountCount} תנועות בלי סכום תקין. הנתונים הקודמים נשמרו.` };
    }
    // בנק שלא החזיר יתרה: שומרים "מועמדים" (שם שדה + ערך) שהמשתמש יוכל לבחור מהם. בלי ערכים אחרים של החשבון.
    for (const a of result.accounts ?? []) {
      const info = (a as { cashwatchBalanceInfo?: unknown }).cashwatchBalanceInfo;
      if (info && !((typeof a.balance === 'number' && Number.isFinite(a.balance)) || (info as { auto?: { verified?: boolean } }).auto?.verified)) {
        req.saveDiagnostic?.('balance', Buffer.from(JSON.stringify(info)));
      }
    }
    // יתרה מאומתת שחושבה בתיקון הספרייה (כשהבנק לא מחזיר יתרה ישירות)
    const verifiedBalance = (a: { balance?: number }): number | undefined => {
      if (typeof a.balance === 'number' && Number.isFinite(a.balance)) return a.balance;
      const auto = (a as { cashwatchBalanceInfo?: { auto?: { value?: number; verified?: boolean } } }).cashwatchBalanceInfo?.auto;
      return auto?.verified && typeof auto.value === 'number' && Number.isFinite(auto.value) ? auto.value : undefined;
    };
    const accounts: ScrapedAccount[] = (result.accounts ?? []).map((a) => ({
      accountNumber: String(a.accountNumber),
      balance: verifiedBalance(a),
      txns: a.txns.map((t) => {
        const amount = req.kind === 'card' ? effectiveAmount(t) : effectiveBankAmount(t);
        return {
          accountRef: req.kind === 'card' ? String(a.accountNumber).replace(/\D/g, '').slice(-4) : String(a.accountNumber),
          date: localDate(t.date, req.timeZone),
          processedDate: localDate(t.processedDate || t.date, req.timeZone),
          amount: amount!,
          description: String(t.description ?? ''),
          memo: String(t.memo ?? ''),
          status: t.status === 'pending' ? 'pending' : 'completed',
          originalAmount: Number.isFinite(t.originalAmount) ? Number(t.originalAmount) : null,
          originalCurrency: t.originalCurrency ? String(t.originalCurrency) : null,
          installmentNo: t.installments?.number ?? null,
          installmentTotal: t.installments?.total ?? null,
          category: t.category ? String(t.category) : null,
          identifier: t.identifier !== undefined && t.identifier !== null ? String(t.identifier) : null,
          txnType: t.type ? String(t.type) : null,
        } as const;
      }),
    }));
    return { ok: true, accounts };
  }
}
