import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net, { type AddressInfo } from 'node:net';
import { createContext } from '../src/app.ts';
import { startServer } from '../src/server.ts';
import { MockScrapeProvider } from '../src/scrape/mock.ts';
import { openSettings } from '../src/settings.ts';

test('אם הפורט המוגדר תפוס, CashWatch עובר לפורט פנוי ומפרסם אותו למגש', async () => {
  const blocker = net.createServer();
  blocker.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => blocker.once('listening', resolve));
  const occupied = (blocker.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-port-'));
  const old = process.env.CASHWATCH_NO_CATCHUP;
  process.env.CASHWATCH_NO_CATCHUP = '1';
  const { settings, store } = openSettings({ dataDir: dir, configPath: path.join(dir, 'none.yaml') });
  settings.updateConfig((c) => { c.dashboard.port = occupied; c.dashboard.headless = true; });
  const ctx = createContext({ settings, store, provider: new MockScrapeProvider('2026-01-01'), dataDir: dir, log: () => {}, fast: true, channels: [] });
  const running = startServer(ctx);
  try {
    const file = path.join(dir, 'dashboard-port.json');
    for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(fs.existsSync(file), 'server published its actual port');
    const { port, service } = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(service, 'CashWatch');
    assert.notEqual(port, occupied);
    assert.equal(settings.config.dashboard.port, port);
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal((await response.json()).service, 'CashWatch');
  } finally {
    running.close();
    settings.dispose();
    blocker.close();
    if (old === undefined) delete process.env.CASHWATCH_NO_CATCHUP; else process.env.CASHWATCH_NO_CATCHUP = old;
  }
});
