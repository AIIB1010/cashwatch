import { z } from 'zod';

z.config(z.locales.he());

/** שמות השדות כפי שהמשתמש רואה אותם במסך */
const LABELS: Record<string, string> = {
  name: 'שם', kind: 'סוג', accountId: 'חשבון', amount: 'סכום', dayOfMonth: 'יום בחודש', intervalMonths: 'תדירות', match: 'טקסט לזיהוי',
  tolerancePct: 'סטיית סכום', graceDays: 'ימי המתנה', startDate: 'מתאריך', endDate: 'עד תאריך', from: 'מתאריך', charge: 'תאריך חיוב', anchorMonth: 'חודש החיוב', accountNumber: 'חשבון למעקב', healthcheckUrl: 'כתובת ניטור', code: 'קוד האימות', note: 'הערה',
  label: 'שם להצגה', alertBelow: 'סף ההתראה', overdraftLimit: 'מסגרת אוברדראפט', fundingAccount: 'חשבון לחיוב', billingDay: 'יום חיוב', chargeMatch: 'טקסט לזיהוי',
  cardOverrides: 'כרטיסים', credentials: 'פרטי התחברות', times: 'שעות הבדיקה', horizonDays: 'ימים קדימה', reminderHours: 'תזכורת', publicUrl: 'כתובת לוח הבקרה', historyDays: 'ימי היסטוריה',
  address: 'כתובת המייל', password: 'סיסמה', passphrase: 'סיסמה', host: 'שרת SMTP', port: 'פורט', to: 'נמענים', apiKey: 'מפתח API',
  webhookUrl: 'כתובת היעד', webhookSecret: 'סוד לחתימה', allowedHosts: 'שמות מורשים',
};

/** שגיאות קלט בעברית, עם שם השדה מהמסך ולא מהקוד */
export function validationMessage(e: z.ZodError): string {
  return [...new Set(e.issues.map((i) => {
    const key = i.path.findLast((p) => typeof p === 'string' && p in LABELS) as string | undefined;
    // תבנית regex לא אומרת כלום למשתמש
    const text = i.code === 'invalid_format' && i.format === 'regex' && i.message.includes('/') ? 'הפורמט לא תקין' : i.message;
    return key ? `${LABELS[key]}: ${text}` : text;
  }))].join('\n');
}
