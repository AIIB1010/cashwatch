/** השהיה כפולה אחרי ניסיונות כושלים. יש תקרה ואין נעילה קבועה, כדי שאי אפשר יהיה לחסום את המשתמש עצמו */
export class Throttle {
  private fails = 0;
  private until = 0;
  constructor(private readonly now: () => number = Date.now, private readonly free = 3, private readonly maxSeconds = 300) {}
  /** כמה שניות צריך עוד לחכות (0 = מותר לנסות) */
  waitSeconds(): number { return Math.max(0, Math.ceil((this.until - this.now()) / 1000)); }
  fail(): void {
    this.fails++;
    if (this.fails >= this.free) this.until = this.now() + Math.min(2 ** (this.fails - this.free), this.maxSeconds) * 1000;
  }
  success(): void { this.fails = 0; this.until = 0; }
}

export class ThrottledError extends Error {
  constructor(readonly seconds: number) { super(`יותר מדי ניסיונות. נסה שוב בעוד ${seconds} שניות.`); }
}
