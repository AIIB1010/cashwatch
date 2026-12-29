import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { validationMessage } from '../src/validation.ts';

const web = path.join(import.meta.dirname, '..', 'web');
const read = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');
const css = read('style.css');
const tokens = new Map([...css.matchAll(/--([\w-]+):light-dark\((#[0-9a-f]{6}),(#[0-9a-f]{6})\)/g)].map((m) => [m[1]!, [m[2]!, m[3]!] as const]));

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi! + 0.05) / (lo! + 0.05); };

test('ניגודיות WCAG AA בכל צירוף צבעים, בבהיר ובכהה', () => {
  const surfaces = ['bg', 'surface', 'surface2', 'accent-soft', 'good-soft', 'warn-soft', 'bad-soft'];
  const pairs: Array<[string, string, number]> = [
    ...surfaces.map((s) => ['text', s, 4.5] as [string, string, number]),
    ...['bg', 'surface', 'surface2', 'accent-soft'].map((s) => ['muted', s, 4.5] as [string, string, number]),
    ...['accent', 'good', 'warn', 'bad'].flatMap((c) => [[c, 'surface', 4.5], [c, 'bg', 4.5], [c, `${c}-soft`, 4.5]] as Array<[string, string, number]>),
    ['on-accent', 'accent', 4.5], ['on-accent', 'accent-strong', 4.5], ['on-status', 'bad', 4.5], ['on-status', 'warn', 4.5],
    ...['bg', 'surface', 'surface2'].map((s) => ['control', s, 3] as [string, string, number]),
  ];
  for (const [fg, bg, min] of pairs) for (const mode of [0, 1] as const) {
    const [a, b] = [tokens.get(fg), tokens.get(bg)];
    assert.ok(a && b, `חסר טוקן: ${fg} או ${bg}`);
    const ratio = contrast(a[mode], b[mode]);
    assert.ok(ratio >= min, `${fg} על ${bg} (${mode ? 'כהה' : 'בהיר'}): ${ratio.toFixed(2)} במקום ${min}`);
  }
});

test('הממשק נשאר בתוך מערכת העיצוב', () => {
  const body = css.slice(css.indexOf('/* ---------- בסיס'));
  assert.doesNotMatch(body, /(margin|padding|border)-(left|right)\b|[;{](left|right):/, 'רק תכונות לוגיות, אחרת RTL נשבר');
  for (const m of body.matchAll(/[;{](?:gap|row-gap|column-gap):([^;}]+)/g)) assert.match(m[1]!, /^(var\(--s\d+\) ?)+$|^2px$/, `מרווח מחוץ לסולם: ${m[0]}`);
  for (const m of body.matchAll(/var\(--([\w-]+)/g)) assert.ok(new RegExp(`--${m[1]}:`).test(css), `טוקן לא מוגדר: --${m[1]}`);
  for (const f of ['app.js', 'settings.js', 'ui.js', 'txns.js']) {
    const js = read(f);
    assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write/, `${f}: XSS`);
    assert.doesNotMatch(js, /(?<![.\w])(alert|confirm|prompt)\(/, `${f}: משתמשים ב-toast / ask`);
    assert.doesNotMatch(js, /href: `\/|external\(`\//, `${f}: דף פנימי בלשונית חדשה פותח דפדפן במקום חלון התוכנה`);
    assert.doesNotMatch(js, /\breplaceChildren\((?!\.\.\.nodes)/, `${f}: משתמשים ב-fill, שלא מציג null`);
  }
});

test('כל מזהה שהקוד מחפש קיים ב-HTML', () => {
  const html = read('index.html');
  for (const m of read('app.js').matchAll(/\$\('([\w-]+)'\)/g)) assert.ok(html.includes(`id="${m[1]}"`), `חסר id: ${m[1]}`);
});

test('שגיאת קלט מוצגת בעברית ועם שם השדה מהמסך', () => {
  const schema = z.object({ horizonDays: z.number().min(7), schedule: z.object({ times: z.array(z.string().regex(/^\d$/)) }) });
  const r = schema.safeParse({ horizonDays: 3, schedule: { times: ['x', 'y'] } });
  assert.ok(!r.success);
  const text = validationMessage(r.error);
  assert.match(text, /^ימים קדימה: .*7/);
  assert.match(text, /\nשעות הבדיקה: הפורמט לא תקין$/, 'בלי תבנית regex ובלי כפילות');
  assert.doesNotMatch(text, /[a-z]/);
});
