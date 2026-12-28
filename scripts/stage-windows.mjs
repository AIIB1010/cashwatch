// מכין את תיקיית build/stage שממנה נבנה קובץ ההתקנה: קוד + Node מובנה (runtime/node.exe) + מה שנדרש מ-node_modules בזמן ריצה.
// רץ ב-CI אחרי `npm ci`. שימוש: node scripts/stage-windows.mjs <path-to-node.exe>
import fs from 'node:fs';
import path from 'node:path';

const nodeExe = process.argv[2];
if (!nodeExe || !fs.existsSync(nodeExe)) { console.error('חסר נתיב ל-node.exe (ארגומנט ראשון)'); process.exit(1); }
const root = path.resolve(import.meta.dirname, '..');
const stage = path.join(root, 'build', 'stage');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });

const copy = (rel) => fs.cpSync(path.join(root, rel), path.join(stage, rel), { recursive: true });
for (const rel of ['src', 'web', 'windows', 'package.json', 'tsconfig.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) copy(rel);
// שייכים להרצה מתיקיית הקוד (CashWatch.bat), ולא להתקנה
for (const f of ['setup.ps1', 'install-shortcuts.ps1']) fs.rmSync(path.join(stage, 'windows', f));

// לפי הסימון ב-package-lock: חבילות פיתוח לא נכנסות. מתוך השאר יורדים טיפוסים, מפות ותיעוד, ורישיונות נשארים
const UNUSED = /\.(d\.[cm]?ts|map|md|markdown|tsbuildinfo)$/i;
const LEGAL = /^(licen[cs]e|copying|notice)/i;
const packages = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages;
const addPackage = (rel) => {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) { if (e.name !== 'node_modules') addPackage(child); continue; }
    if (UNUSED.test(e.name) && !LEGAL.test(e.name)) continue;
    fs.mkdirSync(path.join(stage, rel), { recursive: true });
    // קישור קשיח במקום העתקה: מהיר, ולא מצריך סריקת אנטי-וירוס חדשה לכל קובץ
    try { fs.linkSync(path.join(root, child), path.join(stage, child)); } catch { fs.copyFileSync(path.join(root, child), path.join(stage, child)); }
  }
};
for (const [rel, p] of Object.entries(packages)) {
  if (!rel || p.dev || p.devOptional) continue;
  if (fs.existsSync(path.join(root, rel))) addPackage(rel);
  else if (!p.optional && !p.peer) { console.error('חבילה נדרשת חסרה ב-node_modules:', rel); process.exit(1); }
}
fs.mkdirSync(path.join(stage, 'runtime'), { recursive: true });
fs.copyFileSync(nodeExe, path.join(stage, 'runtime', 'node.exe'));
// ודאות: אין סודות/נתונים בחבילה
for (const bad of ['data', 'secrets.yaml', 'config.yaml', '.keyfile']) if (fs.existsSync(path.join(stage, bad))) { console.error('נמצא קובץ אסור בחבילה:', bad); process.exit(1); }
console.log('stage מוכן:', stage);
