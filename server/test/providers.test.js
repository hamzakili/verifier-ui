import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { createProviderRegistry } from '../src/providers/registry.js';

test('default provider is MillionVerifier when unset or invalid', () => {
  assert.equal(loadConfig({}).defaultProvider, 'millionverifier');
  const bad = loadConfig({ DEFAULT_VERIFICATION_PROVIDER: 'zerobounce' });
  assert.equal(bad.defaultProvider, 'millionverifier');
  assert.ok(bad.warnings.some((w) => w.includes('not supported')));
  assert.equal(loadConfig({ DEFAULT_VERIFICATION_PROVIDER: 'NeverBounce' }).defaultProvider, 'neverbounce');
});

test('startup validation flags a bad API URL', () => {
  const c = loadConfig({ MILLIONVERIFIER_API_URL: 'http://insecure.example.com' });
  assert.equal(c.providers.millionverifier.apiUrl, 'https://api.millionverifier.com/api/v3/');
  assert.ok(c.warnings.some((w) => w.includes('MILLIONVERIFIER_API_URL')));
});

test('registry: list, switch, reject invalid and unconfigured providers', () => {
  const reg = createProviderRegistry(loadConfig({ MILLIONVERIFIER_API_KEY: 'mvkey1234', NEVERBOUNCE_API_KEY: 'private_abcd' }));
  assert.equal(reg.getActive(), 'millionverifier');
  assert.deepEqual(
    reg.list().map((p) => [p.id, p.available, p.is_active]),
    [['millionverifier', true, true], ['neverbounce', true, false]],
  );

  assert.equal(reg.setActive('neverbounce'), 'neverbounce');
  assert.equal(reg.getActive(), 'neverbounce');
  assert.equal(reg.setActive('millionverifier'), 'millionverifier');

  assert.throws(() => reg.setActive('mailgun'), (e) => e.status === 400 && e.code === 'unsupported_provider');
  assert.throws(() => reg.setActive(''), (e) => e.status === 400);

  const partial = createProviderRegistry(loadConfig({ MILLIONVERIFIER_API_KEY: 'mvkey1234' }));
  assert.throws(() => partial.setActive('neverbounce'), (e) => e.status === 409 && e.code === 'provider_not_configured');
  assert.equal(partial.getActive(), 'millionverifier');
});

test('registry never exposes keys', () => {
  const reg = createProviderRegistry(loadConfig({ MILLIONVERIFIER_API_KEY: 'SECRETMV9k2T', NEVERBOUNCE_API_KEY: 'private_secretnb' }));
  const json = JSON.stringify(reg.list());
  assert.ok(!json.includes('SECRETMV'));
  assert.ok(!json.includes('secretnb'));
  assert.equal(reg.keyHint('millionverifier'), '••••9k2T');
  assert.equal(reg.keyHint('neverbounce'), 'private_••••etnb');
});

test('NeverBounce credit mapping is unchanged (paid + free remaining)', async () => {
  const { createNeverBounceAdapter } = await import('../src/providers/neverbounceAdapter.js');
  const nb = createNeverBounceAdapter({
    accountInfo: async () => ({
      credits_info: { paid_credits_remaining: 1200, free_credits_remaining: 34, paid_credits_used: 5, free_credits_used: 1 },
      job_counts: { completed: 2 },
    }),
  });
  const c = await nb.getCredits();
  assert.equal(c.creditsRemaining, 1234);
  assert.equal(c.details.paidCreditsRemaining, 1200);
  assert.equal(c.details.freeCreditsRemaining, 34);
});

test('service: MillionVerifier balance is always live when configured; NeverBounce mock stays mock', async () => {
  const { createVerificationService } = await import('../src/verification.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.hostname === 'api.millionverifier.com' && u.pathname.endsWith('/credits')) {
      return Response.json({ credits: 19653, bulk_credits: 19653, renewing_credits: 0, plan: 0 });
    }
    throw new Error(`unexpected ${u.hostname}`);
  };
  try {
    const config = loadConfig({ MILLIONVERIFIER_API_KEY: 'mvkey1234', NEVERBOUNCE_API_KEY: 'private_abcd', MOCK_STARTING_CREDITS: '500' });
    const reg = createProviderRegistry(config);
    const svc = createVerificationService({ config, registry: reg });

    for (const mode of ['live', 'mock']) {
      const c = await svc.credits(mode);
      assert.equal(c.provider, 'millionverifier');
      assert.equal(c.balanceSource, 'live');
      assert.equal(c.creditsRemaining, 19653);
      assert.equal(c.details.bulkCredits, 19653);
    }

    reg.setActive('neverbounce');
    const nbMock = await svc.credits('mock');
    assert.equal(nbMock.provider, 'neverbounce');
    assert.equal(nbMock.balanceSource, 'mock');
    assert.equal(nbMock.creditsRemaining, 500); // never MillionVerifier's balance

    // No MillionVerifier key: the sandbox balance is used and labelled as such.
    const cfg2 = loadConfig({ MOCK_STARTING_CREDITS: '321' });
    const svc2 = createVerificationService({ config: cfg2, registry: createProviderRegistry(cfg2) });
    const c2 = await svc2.credits('live');
    assert.equal(c2.balanceSource, 'mock');
    assert.equal(c2.creditsRemaining, 321);
  } finally {
    globalThis.fetch = realFetch;
  }
});
