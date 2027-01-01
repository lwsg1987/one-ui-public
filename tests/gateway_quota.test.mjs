import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  GATEWAY_ACTIVE_TTL_MS,
  GATEWAY_ACTIVE_WINDOW_MS,
  GATEWAY_IDLE_TTL_MS,
  parseGatewayQuotasPayload,
  fetchGatewayUsage,
} from '../backend/lib/gateway_quota.mjs';
import { isUiActive, markUiActivity } from '../backend/lib/runners.mjs';

test('parseGatewayQuotasPayload normalizes subscriptions, dedupes balances, and omits email/pin', () => {
  const payload = {
    data: [
      {
        provider: 'codex',
        name: 'ChatGPT',
        kind: 'subscription',
        plan: 'team',
        user: 'secret-user@example.com · Team',
        pin: 'codex/abc',
        windows: [
          { name: '5 hours', used: 43, remaining: 57, resetsAt: '2026-12-31T18:21:56Z' },
          { name: '7 days', used: 54, remaining: 46, resetsAt: '2027-01-06T05:45:48Z' },
        ],
      },
      {
        provider: 'demo-subscription',
        name: 'Demo Subscription',
        kind: 'subscription',
        user: 'demo-user',
        windows: [
          { name: '24 hours', used: 10, remaining: 90, display: '$5.00 / $50.00' },
        ],
      },
      { provider: 'demo-relay-a', name: 'Demo Relay A', kind: 'balance', user: 'user-a', balance: '$80.00' },
      { provider: 'demo-relay-a', name: 'Demo Relay A', kind: 'balance', user: 'user-b', balance: '$80.00' },
      { provider: 'demo-relay-b', name: 'Demo Relay B', kind: 'balance', user: 'user-a', balance: '$10.00' },
      { provider: 'demo-relay-b', name: 'Demo Relay B', kind: 'balance', user: 'user-b', balance: '$10.00' },
      { provider: 'demo-relay-c', name: 'Demo Relay C', kind: 'balance', balance: '$40.00' },
      { provider: 'demo-relay-d', name: 'Demo Relay D', kind: 'balance', balance: '¥8.50' },
      { provider: 'broken', name: 'BrokenRelay', kind: 'balance', error: 'HTTP 500 boom' },
    ],
  };

  const out = parseGatewayQuotasPayload('pi', payload, { nowMs: 1798738000000 });
  assert.equal(out.ok, true);
  assert.equal(out.backend, 'pi');
  assert.equal(out.kind, 'gateway');
  assert.equal(out.subscriptions.length, 3);
  assert.deepEqual(out.subscriptions[0], {
    provider: 'codex',
    name: 'ChatGPT',
    window: '5h',
    remaining: 57,
    used: 43,
    display: null,
    reset_iso: '2026-12-31T18:21:56Z',
  });
  assert.equal(out.subscriptions[2].window, '24h');
  assert.equal(out.subscriptions[2].display, '$5.00 / $50.00');
  assert.deepEqual(out.balances, [
    { provider: 'demo-relay-a', name: 'Demo Relay A', balance: '$80.00' },
    { provider: 'demo-relay-b', name: 'Demo Relay B', balance: '$10.00' },
    { provider: 'demo-relay-c', name: 'Demo Relay C', balance: '$40.00' },
    { provider: 'demo-relay-d', name: 'Demo Relay D', balance: '¥8.50' },
  ]);
  assert.deepEqual(out.errors, [
    { provider: 'broken', name: 'BrokenRelay', error: 'HTTP 500 boom' },
  ]);
  const serialized = JSON.stringify(out);
  assert.equal(serialized.includes('secret-user@example.com'), false);
  assert.equal(serialized.includes('codex/abc'), false);
});

test('fetchGatewayUsage handles missing key and mocked gateway fetch', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-quota-test-'));
  try {
    const missing = await fetchGatewayUsage('pi', { keyPath: path.join(dir, 'none.key') });
    assert.equal(missing.ok, false);

    const keyFile = path.join(dir, 'gateway.key');
    await fs.writeFile(keyFile, 'test-secret-key\n', { mode: 0o600 });
    let seenAuth = '';
    const ok = await fetchGatewayUsage('opencode', {
      keyPath: keyFile,
      url: 'https://relay.example.org/v1/quotas',
      fetchImpl: async (url, init) => {
        seenAuth = init.headers.Authorization;
        assert.equal(url, 'https://relay.example.org/v1/quotas');
        return {
          ok: true,
          async json() {
            return { data: [{ provider: 'demo-relay-e', name: 'Demo Relay E', balance: '¥8.50' }] };
          },
        };
      },
    });
    assert.equal(seenAuth, 'Bearer test-secret-key');
    assert.equal(ok.ok, true);
    assert.equal(ok.backend, 'opencode');
    assert.deepEqual(ok.balances, [{ provider: 'demo-relay-e', name: 'Demo Relay E', balance: '¥8.50' }]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('UI activity window distinguishes 5-minute active vs 1-hour idle TTLs', () => {
  assert.equal(GATEWAY_ACTIVE_TTL_MS, 5 * 60_000);
  assert.equal(GATEWAY_IDLE_TTL_MS, 60 * 60_000);
  const t0 = 1_700_000_000_000;
  markUiActivity(t0);
  assert.equal(isUiActive(t0 + 60_000), true);
  assert.equal(isUiActive(t0 + GATEWAY_ACTIVE_WINDOW_MS + 1), false);
});
