import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchWithWhatsAppDailyCap, type Channel } from '../src/notify/channels.ts';

test('Pingwa: הודעה אחת ביום ועד 30 הודעות בכל חלון של 30 יום', async () => {
  let day: string | null = null;
  let history: number[] = [];
  let sent = 0;
  const channel: Channel = { name: 'whatsapp', async send() { sent++; } };
  const dispatchToday = (today: string) => dispatchWithWhatsAppDailyCap([channel], { subject: 'בדיקה', text: 'בדיקה', html: '<p>בדיקה</p>' }, today,
    () => day, (next) => { day = next; }, () => history.filter((at) => at > Date.now() - 30 * 86_400_000).length,
    () => { history.push(Date.now()); });

  assert.deepEqual((await dispatchToday('2026-12-20')).sent, ['whatsapp']);
  assert.equal((await dispatchToday('2026-12-20')).sent.length, 0);
  assert.equal(sent, 1);
  day = null; history = Array.from({ length: 30 }, () => Date.now());
  assert.equal((await dispatchToday('2026-12-21')).sent.length, 0);
  assert.equal(sent, 1);
});

test('Pingwa: כשל שליחה לא צורך את מכסת היום או החודש', async () => {
  let day: string | null = null;
  let history: number[] = [];
  let fail = true;
  const channel: Channel = { name: 'whatsapp', async send() { if (fail) throw new Error('temporary failure'); } };
  const send = () => dispatchWithWhatsAppDailyCap([channel], { subject: 'בדיקה', text: 'בדיקה', html: '' }, '2026-12-20',
    () => day, (next) => { day = next; }, () => history.length, () => { history.push(Date.now()); });

  assert.equal((await send()).failed.length, 1);
  assert.equal(day, null);
  assert.equal(history.length, 0);
  fail = false;
  assert.deepEqual((await send()).sent, ['whatsapp']);
  assert.equal(day, '2026-12-20');
  assert.equal(history.length, 1);
});
