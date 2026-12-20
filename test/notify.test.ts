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
