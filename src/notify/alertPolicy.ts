import type { Finding } from '../types.ts';

export interface AlertNotificationCandidate {
  f: Finding;
  tag?: string;
}

/** Email reminders are limited by local calendar day; first-time or changed alerts bypass the cap. */
export function emailCandidatesForDay(items: AlertNotificationCandidate[], sentReminderDay: string | null, today: string): AlertNotificationCandidate[] {
  if (sentReminderDay !== today) return items;
  return items.filter((item) => item.tag !== 'תזכורת');
}

export function includesEmailReminder(items: AlertNotificationCandidate[]): boolean {
  return items.some((item) => item.tag === 'תזכורת');
}
