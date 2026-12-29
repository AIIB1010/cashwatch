/** תאריך בפורמט YYYY-MM-DD (לפי אזור הזמן של המשתמש) */
export type ISODate = string;

export interface Txn {
  id: string;
  sourceId: string;
  /** חשבון בנק (id מה-config) או 4 ספרות אחרונות של כרטיס */
  accountRef: string;
  date: ISODate;
  processedDate: ISODate;
  /** שלילי = יציאה, חיובי = כניסה */
  amount: number;
  description: string;
  memo: string;
  status: 'completed' | 'pending';
  /** פרטים נוספים שהבנק/חברת האשראי מספקים (אם יש) – לשימוש ה-API (סכום מקורי/מט"ח, תשלומים, קטגוריה, מזהה) */
  originalAmount?: number | null;
  originalCurrency?: string | null;
  installmentNo?: number | null;
  installmentTotal?: number | null;
  category?: string | null;
  identifier?: string | null;
  txnType?: string | null;
}

export type RecurringKind = 'expense' | 'income';

export interface RecurringItem {
  id: number;
  name: string;
  kind: RecurringKind;
  accountId: string;
  /** סכום חיובי תמיד; הכיוון נקבע לפי kind */
  amount: number;
  dayOfMonth: number;
  /** לוח התאריך. בשימוש עברי dayOfMonth הוא היום העברי. */
  calendar?: 'gregorian' | 'hebrew';
  hebrewMonth?: string | null;
  /** שנת עוגן עברית למחזור החודשי; בתנועה חד-פעמית זו שנת התאריך. */
  hebrewYear?: number | null;
  /** 1 = כל חודש, 2 = דו-חודשי, 3 = רבעוני, 12 = שנתי */
  intervalMonths: number;
  /** YYYY-MM – חודש עוגן כשהמרווח גדול מ-1 */
  anchorMonth: string | null;
  /** ביטוי חופשי/regex לזיהוי השורה בתנועות הבנק (אופציונלי) */
  match: string | null;
  /** סטייה מותרת בסכום באחוזים */
  tolerancePct: number;
  /** כמה ימים אחרי התאריך הצפוי עדיין לא נחשב "לא ירד/לא נכנס" */
  graceDays: number;
  active: boolean;
  startDate: ISODate | null;
  endDate: ISODate | null;
  note: string;
  /** זוהה אוטומטית מהיסטוריית התנועות */
  auto?: boolean;
  autoKey?: string | null;
  /** false = זוהה אוטומטית וממתין לאישור המשתמש */
  reviewed?: boolean;
}

export interface BankAccountState {
  id: string;
  label: string;
  balance: number | null;
  balanceAt: string | null;
  alertBelow: number;
  overdraftLimit: number;
}

export interface CardSourceConfig {
  id: string;
  label: string;
  /** חשבון הבנק ממנו יורד החיוב (ברירת מחדל) */
  fundingAccount: string;
  /** 4 ספרות אחרונות -> חשבון בנק אחר */
  fundingOverrides: Record<string, string>;
  billingDay: number | null;
  /** regex לזיהוי שורת החיוב בבנק */
  chargeMatch: string;
}

export type Certainty = 'scheduled' | 'estimated' | 'assumed';

export interface ForecastEvent {
  date: ISODate;
  accountId: string;
  type: 'recurring-expense' | 'recurring-income' | 'card-charge';
  name: string;
  amount: number;
  certainty: Certainty;
  ref?: string;
  /** היתרה הצפויה בסוף אותו יום, אחרי האירוע */
  balanceAfter?: number;
}

export interface DayPoint {
  date: ISODate;
  balance: number;
  delta: number;
}

export interface AccountForecast {
  accountId: string;
  label: string;
  startBalance: number | null;
  balanceAt: string | null;
  alertBelow: number;
  overdraftLimit: number;
  timeline: DayPoint[];
  events: ForecastEvent[];
  minBalance: number | null;
  minDate: ISODate | null;
  firstBreachDate: ISODate | null;
  /** כמה חסר כדי לא לרדת מתחת לסף (0 אם הכול בסדר) */
  shortfall: number;
}

export type OccurrenceState = 'upcoming' | 'due' | 'matched' | 'missing';

export interface Occurrence {
  itemId: number;
  name: string;
  kind: RecurringKind;
  accountId: string;
  date: ISODate;
  amount: number;
  state: OccurrenceState;
  matchedTxnId?: string;
  matchedAmount?: number;
  /** המשתמש סימן שהמועד הזה טופל או מדולג, ולכן הוא לא בתחזית ולא בהתראות */
  manual?: boolean;
}

export interface CardCharge {
  /** מזהה יציב של חשבון החיוב, לשימוש בסימון ידני */
  key: string;
  sourceId: string;
  label: string;
  /** 4 ספרות אחרונות של הכרטיס, כאשר כניסה אחת מחזירה כמה כרטיסים */
  cardRef?: string;
  fundingAccount: string;
  date: ISODate;
  /** שלילי */
  amount: number;
  /** הסכום שחושב מפירוט הכרטיס לפני שהופיעה שורת החיוב הסופית בבנק */
  expectedAmount?: number;
  txnCount: number;
  /** true אם חלק מהסכום הוא עסקאות "ממתינות" ללא תאריך חיוב סופי */
  estimated: boolean;
  state: OccurrenceState | 'mismatch';
  bankAmount?: number;
  /** המשתמש אישר ידנית שהחיוב כבר נראה בחשבון */
  manualConfirmed?: boolean;
  /** המשתמש קבע ידנית שהחיוב עדיין לא ירד */
  manualNotPaid?: boolean;
  /** ההתאמה האוטומטית נסמכה על סכום ותאריך, כשהניסוח בבנק לא זוהה */
  matchedByAmount?: boolean;
}

export type Severity = 'critical' | 'warning' | 'info';

export interface Finding {
  key: string;
  kind:
    | 'low-balance'
    | 'income-missing'
    | 'expense-missing'
    | 'card-not-charged'
    | 'card-mismatch'
    | 'scrape-failed'
    | 'stale-data'
    | 'no-balance'
    | 'data-integrity';
  severity: Severity;
  title: string;
  body: string;
  /** משתנה כשהמצב החמיר/השתנה מהותית, ואז נשלחת התראה חדשה */
  fingerprint: string;
}

export interface Analysis {
  today: ISODate;
  horizonDays: number;
  accounts: AccountForecast[];
  occurrences: Occurrence[];
  cardCharges: CardCharge[];
  findings: Finding[];
}
