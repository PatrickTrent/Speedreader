import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs, { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp, clientAddress, PAYMENT_UNAVAILABLE, SUMMARY_UNAVAILABLE, WALLET_MISMATCH } from '../server.js';
import { COMPANY_LINE, applyCompanyMarkup } from '../lib/company.js';
import { isCloudflareAddress } from '../lib/cloudflare-ips.js';
import { CONFIG_RATE_MAX, configLimitApplies, googlePeerWithoutOriginSecret } from '../lib/http.js';
import { isGoogleFrontendAddress } from '../lib/google-frontend-ips.js';
import { nodeVersionError } from '../lib/node-version.js';
import { inspect } from 'node:util';
import { buildSummaryPrompt, SUMMARY_CHAR_LIMIT, summaryModel, stripSummaryMarkdown, summarizeWithOpenRouter } from '../lib/summarize.js';
import { creditsToRemove, disputeEffect, groupIp, hashIp, normalizeOriginSecret, productionConfigError } from '../lib/wallets.js';
import { displayBalance, openPaywallBeforeSummarize } from '../lib/display-balance.js';

const prices = { price_starter: 5, price_pro: 50 };
const priceIds = { SMALL: 'price_starter', LARGE: 'price_pro' };
const amounts = { SMALL: 99, LARGE: 399 };

function paidSession(id, walletId, priceId = 'price_starter', status = 'paid', extra = {}) {
  const pro = priceId === 'price_pro';
  const amount = pro ? 399 : 99;
  return {
    id,
    payment_status: status,
    currency: 'eur',
    amount_total: amount,
    client_reference_id: walletId,
    metadata: { walletId, pack: pro ? 'LARGE' : 'SMALL' },
    payment_intent: { id: `pi_${id}`, latest_charge: { id: `ch_${id}` } },
    line_items: {
      data: [{ quantity: 1, price: { id: priceId, currency: 'eur', unit_amount: amount } }],
    },
    ...extra,
  };
}

function mockStripe(sessions, hooks = {}) {
  return {
    prices: {
      async retrieve(id) {
        const currency = hooks.priceCurrency || 'eur';
        const amount = id === 'price_pro' ? 399 : 99;
        hooks.price = {
          id,
          currency,
          unit_amount: amount,
          tax_behavior: hooks.priceTaxBehavior || 'unspecified',
        };
        return hooks.price;
      },
    },
    checkout: {
      sessions: {
        async create(params) {
          hooks.created = params;
          return { id: 'cs_test_created', url: 'https://checkout.stripe.com/c/pay/cs_test_created' };
        },
        async retrieve(id) {
          hooks.retrieves = (hooks.retrieves || 0) + 1;
          const row = sessions[id];
          if (row instanceof Error) throw row;
          if (!row) throw new Error('missing');
          return row;
        },
      },
    },
    webhooks: {
      constructEvent(payload, sig, secret) {
        if (sig !== 't' || secret !== 'whsec_test') throw new Error('bad signature');
        const raw = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
        return JSON.parse(raw);
      },
    },
  };
}

async function withApp(opts, fn) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'speedreader-'));
  const app = createApp({
    dataDir,
    prices,
    priceIds,
    amounts,
    webhookSecret: 'whsec_test',
    ipHashSecret: 'test-salt',
    summariesConfigured: true,
    trustCloudflare: false,
    ...opts,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, { dataDir, app });
  } finally {
    app.closeStore();
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function newId() {
  return crypto.randomUUID();
}

function rawRequest(base, requestPath, headers = {}) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: requestPath,
      method: 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = text;
        try { body = JSON.parse(text); } catch { /* html 404 stays text */ }
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function getWallet(base, walletId, headers = {}) {
  const res = await fetch(`${base}/api/wallet`, {
    headers: { 'x-wallet-id': walletId, ...headers },
  });
  const body = await res.json();
  return { status: res.status, body };
}

const summaryText = 'woord '.repeat(150);

async function summarize(base, walletId, text = summaryText, headers = {}) {
  const res = await fetch(`${base}/api/summarize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ walletId, text }),
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function withPeer(remoteAddress, opts, fn) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'speedreader-'));
  const app = createApp({
    dataDir,
    prices,
    priceIds,
    amounts,
    webhookSecret: 'whsec_test',
    ipHashSecret: 'test-salt',
    summariesConfigured: true,
    trustCloudflare: false,
    originSecret: '',
    nodeEnv: 'production',
    exposeInternals: true,
    ...opts,
  });
  const server = http.createServer((req, res) => {
    Object.defineProperty(req.socket, 'remoteAddress', {
      configurable: true,
      get: () => remoteAddress,
    });
    app(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, { dataDir, app });
  } finally {
    app.closeStore();
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

async function postWebhook(base, event, signature = 't') {
  const res = await fetch(`${base}/api/stripe-webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    body: JSON.stringify(event),
  });
  const body = await res.json();
  return { status: res.status, body };
}

test('a wallet read that fails is an unknown balance and does not open the paywall', () => {
  assert.equal(displayBalance({ error: 'rate_limited' }), null);
  assert.equal(displayBalance(null), null);
  assert.equal(displayBalance({}), null);
  assert.equal(displayBalance({ exists: false, freeEligible: true }), 2);
  assert.equal(displayBalance({ exists: true, balance: 0 }), 0);
  assert.equal(displayBalance({ exists: true, balance: 5 }), 5);
  assert.equal(openPaywallBeforeSummarize(null), false);
  assert.equal(openPaywallBeforeSummarize(0), true);
  assert.equal(openPaywallBeforeSummarize(1), false);
});

test('buildSummaryPrompt keeps the model prompt and 35000 character cap', () => {
  const clipped = 'x'.repeat(SUMMARY_CHAR_LIMIT);
  const prompt = buildSummaryPrompt('x'.repeat(40000));
  assert.ok(prompt.endsWith(`Document: ${clipped}`));
  assert.equal(prompt.includes(`${clipped}x`), false);
  assert.match(prompt, /Antwoord in dezelfde taal als de brontekst/);
  assert.match(prompt, /alleen feiten uit de bron/);
  assert.match(prompt, /geen nieuwe feiten/);
  assert.match(prompt, /innovatief/);
  assert.match(prompt, /zonder markdown/);
  assert.match(prompt, /\*\*/);
  assert.match(prompt, /nooit langer dan de bron/);
  assert.match(prompt, /een derde van de bronlengte/);
  assert.match(prompt, /maximaal 600 woorden/);
  assert.match(prompt, /hooguit 1 woord/);
  assert.match(buildSummaryPrompt('woord '.repeat(150)), /hooguit 50 woorden/);
  assert.match(buildSummaryPrompt('woord '.repeat(90)), /hooguit 30 woorden/);
  assert.match(buildSummaryPrompt('woord '.repeat(3000)), /hooguit 600 woorden/);
  const tiny = buildSummaryPrompt('woord '.repeat(10));
  const tinyBudget = Number(tiny.match(/hooguit (\d+) woord/)?.[1]);
  assert.ok(tinyBudget <= 10);
});

test('summarizeWithOpenRouter strips bold markers but keeps years and identifiers', async () => {
  const raw = [
    '**Kern van de tekst**',
    '# Titel',
    '- punt een',
    '* punt twee',
    '1. geen lijst',
    '2024. Het jaar',
    'een __woord__ hier',
    'a__b__c',
    '__init__',
    'roep __init__ aan',
    'roep __main__ aan',
    'https://example.com/a__b__c',
    '__main__',
    '__name__',
    'café__woord__',
    '(__woord__)',
    '__woord__,',
    '**vet**',
    '- 5 graden',
    '1. eerste',
    '2. tweede',
  ].join('\n');
  let system = '';
  const summary = await summarizeWithOpenRouter('brontekst', 'test-key', {
    fetch: async (_url, init) => {
      system = JSON.parse(init.body).messages[0].content;
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: raw } }] }),
      };
    },
  });
  assert.equal(summary, [
    'Kern van de tekst',
    'Titel',
    'punt een',
    'punt twee',
    '1. geen lijst',
    '2024. Het jaar',
    'een __woord__ hier',
    'a__b__c',
    '__init__',
    'roep __init__ aan',
    'roep __main__ aan',
    'https://example.com/a__b__c',
    '__main__',
    '__name__',
    'café__woord__',
    '(__woord__)',
    '__woord__,',
    'vet',
    '- 5 graden',
    'eerste',
    'tweede',
  ].join('\n'));
  assert.equal(summary.includes('**'), false);
  assert.match(system, /alleen feiten uit de bron/);
  assert.match(system, /zonder markdown/);
  assert.match(system, /Antwoord in dezelfde taal als de brontekst/);
  assert.equal(system.includes('hoofdletters'), false);
});

test('stripSummaryMarkdown keeps underscores and minus-numbers', () => {
  assert.equal(stripSummaryMarkdown('roep __init__ aan'), 'roep __init__ aan');
  assert.equal(stripSummaryMarkdown('roep __main__ aan'), 'roep __main__ aan');
  assert.equal(stripSummaryMarkdown('(__woord__)'), '(__woord__)');
  assert.equal(stripSummaryMarkdown('__woord__,'), '__woord__,');
  assert.equal(stripSummaryMarkdown('__main__'), '__main__');
  assert.equal(stripSummaryMarkdown('__name__'), '__name__');
  assert.equal(stripSummaryMarkdown('__init__'), '__init__');
  assert.equal(stripSummaryMarkdown('a__b__c'), 'a__b__c');
  assert.equal(stripSummaryMarkdown('sys.__name__'), 'sys.__name__');
  assert.equal(stripSummaryMarkdown('"__main__"'), '"__main__"');
  assert.equal(stripSummaryMarkdown('café__woord__'), 'café__woord__');
  assert.equal(stripSummaryMarkdown('café__woord__ hier'), 'café__woord__ hier');
  assert.equal(stripSummaryMarkdown('2**3'), '2**3');
  assert.equal(stripSummaryMarkdown('x**2 + y**2'), 'x**2 + y**2');
  assert.equal(stripSummaryMarkdown('https://a.nl/a**b**c'), 'https://a.nl/a**b**c');
  assert.equal(stripSummaryMarkdown('https://ex.com/**x**'), 'https://ex.com/**x**');
  assert.equal(stripSummaryMarkdown('**vet**'), 'vet');
  assert.equal(stripSummaryMarkdown('een **belangrijk punt** hier'), 'een belangrijk punt hier');
  assert.equal(stripSummaryMarkdown('(**vet**),'), '(vet),');
  assert.equal(stripSummaryMarkdown('- 5 graden'), '- 5 graden');
  assert.equal(stripSummaryMarkdown('-5 graden'), '-5 graden');
  assert.equal(stripSummaryMarkdown('  - 5 graden'), '  - 5 graden');
  assert.equal(stripSummaryMarkdown('- punt een'), 'punt een');
  assert.equal(stripSummaryMarkdown('* punt twee'), 'punt twee');
  assert.equal(stripSummaryMarkdown('2024. Het jaar'), '2024. Het jaar');
});

test('a summary shorter than 150 words is rejected before a credit is taken', async () => {
  let calls = 0;
  await withApp({
    stripe: mockStripe({}),
    summarize: async () => {
      calls += 1;
      return 'korte samenvatting';
    },
  }, async (base) => {
    const walletId = newId();
    const before = await getWallet(base, walletId);
    assert.equal(before.body.exists, false);
    assert.equal(before.body.balance, 0);

    const short = await summarize(base, walletId, 'woord '.repeat(149));
    assert.equal(short.status, 400);
    assert.equal(short.body.error, 'text_too_short');
    assert.match(short.body.message, /minstens 150 woorden/);
    const afterShort = await getWallet(base, walletId);
    assert.equal(afterShort.body.exists, before.body.exists);
    assert.equal(afterShort.body.balance, before.body.balance);
    assert.equal(calls, 0);

    const ok = await summarize(base, walletId, summaryText);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.balance, 1);
    assert.equal(calls, 1);

    const again = await summarize(base, walletId, 'te kort');
    assert.equal(again.status, 400);
    assert.match(again.body.message, /minstens 150 woorden/);
    assert.equal((await getWallet(base, walletId)).body.balance, 1);
    assert.equal(calls, 1);

    const pastSlice = 'x'.repeat(SUMMARY_CHAR_LIMIT) + ' woord'.repeat(200);
    const hidden = await summarize(base, walletId, pastSlice);
    assert.equal(hidden.status, 400);
    assert.equal(hidden.body.error, 'text_too_short');
    assert.match(hidden.body.message, /minstens 150 woorden/);
    assert.equal((await getWallet(base, walletId)).body.balance, 1);
    assert.equal(calls, 1);
  });
});

test('short text is blocked in the client before the paywall', () => {
  const app = fs.readFileSync(path.resolve('App.tsx'), 'utf8');
  const compress = app.slice(app.indexOf('const compressText'), app.indexOf('const handleFileUpload'));
  const counted = compress.indexOf('summaryWordCount');
  const paywall = compress.indexOf('openPaywallBeforeSummarize');
  assert.ok(counted !== -1 && paywall !== -1 && counted < paywall);
  assert.match(compress, /SUMMARY_TOO_SHORT/);
  assert.match(app, /summaryTooShort/);
  assert.match(app, /summaryWordBudget/);
  assert.match(app, /Minstens \$\{SUMMARY_MIN_WORDS\} woorden/);
  assert.equal(app.includes('wordCount * 0.15'), false);
});

test('summarizeWithOpenRouter keeps mixed-case model output unchanged', async () => {
  const mixed = 'Dit is een Samenvatting met Hoofdletters en kleine letters.';
  let sent;
  const summary = await summarizeWithOpenRouter('brontekst over het document', 'test-key', {
    fetch: async (_url, init) => {
      sent = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: mixed } }] }),
      };
    },
  });
  assert.equal(summary, mixed);
  assert.notEqual(summary, summary.toUpperCase());
  assert.match(sent.messages[1].content, /Antwoord in dezelfde taal als de brontekst/);
  assert.equal(sent.messages[0].content.includes('hoofdletters'), false);
});

test('IPv6 is grouped by /64 and hashed with a salt', () => {
  assert.equal(groupIp('not-an-ip'), null);
  assert.equal(groupIp(''), null);
  assert.equal(groupIp('203.0.113.9'), '203.0.113.9');
  assert.equal(groupIp('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(groupIp('2001:db8:aaaa:bbbb::1'), groupIp('2001:db8:aaaa:bbbb:cccc::9'));
  assert.notEqual(groupIp('2001:db8:aaaa:bbbb::1'), groupIp('2001:db8:aaaa:cccc::1'));
  const a = hashIp('203.0.113.9', 'salt-a');
  const b = hashIp('203.0.113.9', 'salt-b');
  assert.notEqual(a, b);
  assert.equal(a, hashIp('203.0.113.9', 'salt-a'));
  const v6 = groupIp('2001:db8:aaaa:bbbb::1');
  assert.equal(groupIp(v6), v6);
  assert.equal(hashIp('2001:db8:aaaa:bbbb::1', 'salt-a'), hashIp(v6, 'salt-a'));
  assert.notEqual(hashIp(v6, 'salt-a'), hashIp('2001:db8:cccc:dddd::1', 'salt-a'));
  assert.equal(a.length, 64);
});

test('node older than 22.13 is rejected before sqlite is loaded', () => {
  assert.equal(nodeVersionError('22.14.0'), null);
  assert.equal(nodeVersionError('22.13.0'), null);
  assert.match(nodeVersionError('22.12.9'), /too old/);
  assert.match(nodeVersionError('20.11.0'), /too old/);
  const entry = fs.readFileSync(path.resolve('server.js'), 'utf8');
  assert.ok(entry.includes("await import('./lib/http.js')"));
  assert.equal(entry.includes('node:sqlite'), false);
});

test('Cloudflare ranges accept published edges and reject a spoofed socket', () => {
  assert.equal(isCloudflareAddress('104.16.1.2'), true);
  assert.equal(isCloudflareAddress('::ffff:104.16.1.2'), true);
  assert.equal(isCloudflareAddress('127.0.0.1'), false);
  assert.equal(isCloudflareAddress('203.0.113.10'), false);
  const spoof = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'cf-connecting-ip': '203.0.113.10' } };
  assert.equal(clientAddress(spoof, true), '127.0.0.1');
  const edge = { socket: { remoteAddress: '104.16.1.2' }, headers: { 'cf-connecting-ip': '203.0.113.10' } };
  assert.equal(clientAddress(edge, true), '203.0.113.10');
  const badHeader = { socket: { remoteAddress: '104.16.1.2' }, headers: { 'cf-connecting-ip': 'not-an-ip' } };
  assert.equal(clientAddress(badHeader, true), '104.16.1.2');
  const secret = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'cf-connecting-ip': '198.51.100.8', 'x-origin-secret': 's3cret' } };
  assert.equal(clientAddress(secret, true, 's3cret'), '198.51.100.8');
  assert.equal(clientAddress(secret, true, 'other'), '127.0.0.1');
  const secretBlocksEdge = { socket: { remoteAddress: '104.16.1.2' }, headers: { 'cf-connecting-ip': '203.0.113.10' } };
  assert.equal(clientAddress(secretBlocksEdge, true, 's3cret'), '104.16.1.2');
  assert.equal(isGoogleFrontendAddress('35.191.1.2'), true);
  assert.equal(isGoogleFrontendAddress('130.211.3.255'), true);
  assert.equal(isGoogleFrontendAddress('130.211.4.1'), false);
  assert.equal(isGoogleFrontendAddress('35.190.1.1'), false);
  assert.equal(isGoogleFrontendAddress('169.254.8.1'), true);
  assert.equal(isGoogleFrontendAddress('169.255.0.1'), false);
  const google = {
    socket: { remoteAddress: '35.191.1.2' },
    headers: {
      'x-origin-secret': 's3cret',
      'x-forwarded-for': '203.0.113.10, 104.16.1.2',
    },
  };
  assert.equal(clientAddress(google, true, 's3cret', { trustForwardedFrom: 'google' }), '203.0.113.10');
  const googleNoSecret = { socket: { remoteAddress: '130.211.0.5' }, headers: { 'x-forwarded-for': '203.0.113.10' } };
  assert.equal(clientAddress(googleNoSecret, true, '', { trustForwardedFrom: 'google' }), '130.211.0.5');
  const cloudRun = {
    socket: { remoteAddress: '169.254.8.1' },
    headers: {
      'x-origin-secret': 's3cret',
      'x-forwarded-for': '203.0.113.10, 35.191.1.2',
    },
  };
  assert.equal(clientAddress(cloudRun, true, 's3cret', { trustForwardedFrom: 'google' }), '203.0.113.10');
  const cloudRunNoSecret = { socket: { remoteAddress: '169.254.8.1' }, headers: { 'x-forwarded-for': '203.0.113.10' } };
  assert.equal(clientAddress(cloudRunNoSecret, true, '', { trustForwardedFrom: 'google' }), '169.254.8.1');
  assert.equal(configLimitApplies('169.254.8.1', { originSecret: '', nodeEnv: 'production' }), false);
  assert.equal(googlePeerWithoutOriginSecret('169.254.8.1', ''), true);
  assert.equal(googlePeerWithoutOriginSecret('35.191.1.2', ''), true);
  assert.equal(googlePeerWithoutOriginSecret('130.211.0.5', ''), true);
  assert.equal(googlePeerWithoutOriginSecret('::ffff:169.254.8.1', ''), true);
  assert.equal(googlePeerWithoutOriginSecret('169.254.8.1', 's3cret'), false);
  assert.equal(googlePeerWithoutOriginSecret('127.0.0.1', ''), false);
  assert.equal(googlePeerWithoutOriginSecret('104.16.1.2', ''), false);
  const notGoogle = { socket: { remoteAddress: '203.0.113.4' }, headers: { 'x-origin-secret': 's3cret', 'x-forwarded-for': '198.51.100.8' } };
  assert.equal(clientAddress(notGoogle, true, 's3cret', { trustForwardedFrom: 'google' }), '203.0.113.4');
  assert.equal(configLimitApplies('35.191.1.2', { originSecret: '', nodeEnv: 'production' }), false);
  assert.equal(configLimitApplies('127.0.0.1', { originSecret: '', nodeEnv: 'production' }), true);
  assert.equal(configLimitApplies('104.16.1.2', { originSecret: '', nodeEnv: 'production' }), true);
  assert.equal(configLimitApplies('35.191.1.2', { originSecret: 's3cret', nodeEnv: 'production' }), true);
  assert.equal(disputeEffect('warning_needs_response', 'charge.dispute.created'), 'record');
  assert.equal(disputeEffect('needs_response', 'charge.dispute.created'), 'deduct');
  assert.equal(disputeEffect('needs_response', 'charge.dispute.funds_withdrawn'), 'deduct');
  assert.equal(disputeEffect('warning_closed', 'charge.dispute.closed'), 'restore');
  assert.equal(disputeEffect('won', 'charge.dispute.closed'), 'restore');
  assert.equal(disputeEffect('lost', 'charge.dispute.closed'), 'record');
  assert.equal(CONFIG_RATE_MAX, 600);
});

test('production refuses a missing or in-app DATA_DIR and a missing IP hash secret', () => {
  assert.equal(productionConfigError({ nodeEnv: 'development' }), null);
  assert.equal(productionConfigError({ nodeEnv: 'test', dataDir: '', ipHashSecret: '' }), null);
  assert.match(productionConfigError({ nodeEnv: 'staging', dataDir: '', ipHashSecret: 's' }), /DATA_DIR is unset/);
  assert.match(productionConfigError({ nodeEnv: 'production', dataDir: '', ipHashSecret: 's' }), /DATA_DIR is unset/);
  assert.match(
    productionConfigError({
      nodeEnv: 'production',
      dataDir: '/tmp/app/data',
      ipHashSecret: 's',
      appRoot: '/tmp/app',
      cwd: '/tmp/elsewhere',
    }),
    /inside the deploy directory/,
  );
  assert.match(
    productionConfigError({
      nodeEnv: 'production',
      dataDir: '/var/lib/speedreader',
      ipHashSecret: '',
      appRoot: '/opt/speedreader',
      cwd: '/opt/speedreader',
    }),
    /IP_HASH_SECRET is unset/,
  );
  assert.match(
    productionConfigError({
      nodeEnv: 'production',
      dataDir: '/var/lib/speedreader',
      ipHashSecret: 'salt',
      originSecret: '',
      directCloudflareOrigin: '',
      appRoot: '/opt/speedreader',
      cwd: '/opt/speedreader',
    }),
    /ORIGIN_SECRET is unset and DIRECT_CLOUDFLARE_ORIGIN is not 1/,
  );
  assert.match(
    productionConfigError({
      nodeEnv: 'production',
      dataDir: '/var/lib/speedreader',
      ipHashSecret: 'salt',
      originSecret: '   ',
      directCloudflareOrigin: 'true',
      appRoot: '/opt/speedreader',
      cwd: '/opt/speedreader',
    }),
    /DIRECT_CLOUDFLARE_ORIGIN is not 1/,
  );
  assert.match(
    productionConfigError({
      nodeEnv: 'production',
      dataDir: '/var/lib/speedreader',
      ipHashSecret: 'salt',
      originSecret: ' abc ',
      directCloudflareOrigin: '1',
      appRoot: '/opt/speedreader',
      cwd: '/opt/speedreader',
    }),
    /shorter than 32 characters/,
  );
  const paddedSecret = `  ${'p'.repeat(32)}  `;
  assert.equal(normalizeOriginSecret(paddedSecret), 'p'.repeat(32));
  assert.equal(
    productionConfigError({
      nodeEnv: 'production',
      dataDir: '/var/lib/speedreader',
      ipHashSecret: 'salt',
      originSecret: paddedSecret,
      directCloudflareOrigin: '',
      appRoot: '/opt/speedreader',
      cwd: '/opt/speedreader',
    }),
    null,
  );
  assert.equal(
    productionConfigError({
      nodeEnv: 'production',
      dataDir: '/var/lib/speedreader',
      ipHashSecret: 'salt',
      originSecret: '',
      directCloudflareOrigin: '1',
      appRoot: '/opt/speedreader',
      cwd: '/opt/speedreader',
    }),
    null,
  );
  assert.equal(productionConfigError({ nodeEnv: 'development', originSecret: '', directCloudflareOrigin: '' }), null);
});

test('api responses are not stored and wallet routes vary on X-Wallet-Id', async () => {
  await withApp({
    stripe: mockStripe({}),
    summarize: async () => 'korte samenvatting',
  }, async (base) => {
    const walletId = newId();
    const wallet = await fetch(`${base}/api/wallet`, {
      headers: { 'x-wallet-id': walletId, 'if-none-match': 'W/"abc"' },
    });
    assert.equal(wallet.status, 200);
    assert.equal(wallet.headers.get('cache-control'), 'no-store');
    assert.equal(wallet.headers.get('etag'), null);
    assert.match(wallet.headers.get('vary'), /X-Wallet-Id/);

    const config = await fetch(`${base}/api/config`);
    assert.equal(config.headers.get('cache-control'), 'no-store');
    assert.equal(config.headers.get('etag'), null);
    assert.equal(config.headers.get('vary'), null);

    const checkout = await fetch(`${base}/api/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wallet-id': walletId },
      body: JSON.stringify({ walletId, pack: 'SMALL' }),
    });
    assert.equal(checkout.headers.get('cache-control'), 'no-store');
    assert.equal(checkout.headers.get('etag'), null);
    assert.match(checkout.headers.get('vary'), /X-Wallet-Id/);

    const claim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wallet-id': walletId },
      body: JSON.stringify({ walletId }),
    });
    assert.equal(claim.headers.get('cache-control'), 'no-store');
    assert.equal(claim.headers.get('etag'), null);
    assert.match(claim.headers.get('vary'), /X-Wallet-Id/);

    const summary = await fetch(`${base}/api/summarize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wallet-id': walletId },
      body: JSON.stringify({ walletId, text: summaryText }),
    });
    assert.equal(summary.status, 200);
    assert.equal(summary.headers.get('cache-control'), 'no-store');
    assert.equal(summary.headers.get('etag'), null);
    assert.match(summary.headers.get('vary'), /X-Wallet-Id/);

    const hook = await fetch(`${base}/api/stripe-webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': 'nope' },
      body: '{}',
    });
    assert.equal(hook.headers.get('cache-control'), 'no-store');
    assert.equal(hook.headers.get('etag'), null);
    assert.equal(hook.headers.get('vary'), null);

    const upperWallet = await fetch(`${base}/API/wallet`, { headers: { 'x-wallet-id': walletId } });
    assert.equal(upperWallet.status, 404);
    assert.equal(upperWallet.headers.get('cache-control'), 'no-store');
    assert.equal(upperWallet.headers.get('etag'), null);
    assert.match(upperWallet.headers.get('vary'), /X-Wallet-Id/);

    const mixedConfig = await fetch(`${base}/Api/config`);
    assert.equal(mixedConfig.status, 404);
    assert.equal(mixedConfig.headers.get('cache-control'), 'no-store');
    assert.equal(mixedConfig.headers.get('etag'), null);
    assert.equal(mixedConfig.headers.get('vary'), null);

    const slashed = await fetch(`${base}/api/wallet/`, { headers: { 'x-wallet-id': walletId } });
    assert.equal(slashed.status, 404);
    assert.equal(slashed.headers.get('cache-control'), 'no-store');
    assert.equal(slashed.headers.get('etag'), null);
    assert.match(slashed.headers.get('vary'), /X-Wallet-Id/);

    const doubled = await rawRequest(base, '/api//wallet', { 'x-wallet-id': walletId });
    const plain = await getWallet(base, walletId);
    assert.equal(doubled.status, 200);
    assert.equal(doubled.status, plain.status);
    assert.deepEqual(doubled.body, plain.body);
    assert.equal(doubled.headers['cache-control'], 'no-store');
    assert.equal(doubled.headers.etag, undefined);
    assert.match(String(doubled.headers.vary), /X-Wallet-Id/);

    const doubledUpper = await rawRequest(base, '/API//wallet', { 'x-wallet-id': walletId });
    assert.equal(doubledUpper.status, 404);
    assert.equal(doubledUpper.headers['cache-control'], 'no-store');
    assert.equal(doubledUpper.headers.etag, undefined);
    assert.match(String(doubledUpper.headers.vary), /X-Wallet-Id/);
  });
});

test('a Google or Cloud Run peer without ORIGIN_SECRET gets 503 and is not rate limited', async () => {
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    await withPeer('169.254.8.1', { stripe: mockStripe({}), summarize: async () => 'korte samenvatting' }, async (base, { app }) => {
      const walletId = newId();
      for (let i = 0; i < 70; i += 1) {
        const res = await fetch(`${base}/api/wallet`, { headers: { 'x-wallet-id': walletId } });
        assert.equal(res.status, 503);
        assert.equal((await res.json()).error, 'origin_misconfigured');
        assert.equal(res.headers.get('cache-control'), 'no-store');
      }
      assert.equal(app.limiterSize('wallet'), 0);
      const summary = await fetch(`${base}/api/summarize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ walletId, text: 'een document' }),
      });
      assert.equal(summary.status, 503);
      assert.equal((await summary.json()).error, 'origin_misconfigured');
      const checkout = await fetch(`${base}/api/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ walletId, pack: 'SMALL' }),
      });
      assert.equal(checkout.status, 503);
      const claim = await fetch(`${base}/api/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 'cs_test', walletId }),
      });
      assert.equal(claim.status, 503);
      assert.equal(app.limiterSize('summarize'), 0);
      assert.equal(app.limiterSize('checkout'), 0);
      assert.equal(app.limiterSize('claim'), 0);
      const config = await fetch(`${base}/api/config`);
      assert.equal(config.status, 200);
      assert.deepEqual(await config.json(), { payments: false, summaries: false });
      assert.equal(logs.filter((line) => line.includes('ORIGIN MISCONFIGURED')).length, 1);
    });

    await withPeer('35.191.1.2', { stripe: mockStripe({}) }, async (base) => {
      const res = await fetch(`${base}/api/wallet`, { headers: { 'x-wallet-id': newId() } });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error, 'origin_misconfigured');
      const config = await fetch(`${base}/api/config`);
      assert.equal(config.status, 200);
      assert.deepEqual(await config.json(), { payments: false, summaries: false });
    });
    await withPeer('130.211.0.5', { stripe: mockStripe({}) }, async (base) => {
      const res = await fetch(`${base}/api/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ walletId: newId(), pack: 'SMALL' }),
      });
      assert.equal(res.status, 503);
    });
    await withPeer('169.254.8.1', { stripe: mockStripe({}), originSecret: 'edge-secret' }, async (base) => {
      const missing = await fetch(`${base}/api/wallet`, { headers: { 'x-wallet-id': newId() } });
      assert.equal(missing.status, 403);
      assert.equal(missing.headers.get('cache-control'), 'no-store');
      assert.equal((await missing.json()).error, 'origin_forbidden');
      const res = await fetch(`${base}/api/wallet`, {
        headers: { 'x-wallet-id': newId(), 'x-origin-secret': 'edge-secret' },
      });
      assert.equal(res.status, 200);
    });
    await withPeer('104.16.1.2', { stripe: mockStripe({}) }, async (base) => {
      const res = await fetch(`${base}/api/wallet`, { headers: { 'x-wallet-id': newId() } });
      assert.equal(res.status, 200);
    });
  } finally {
    console.error = orig;
  }
});

test('a padded origin secret is trimmed once and matches the header', async () => {
  const secret = 'm'.repeat(32);
  const padded = `  ${secret}  `;
  assert.equal(normalizeOriginSecret(padded), secret);
  const seen = clientAddress({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'cf-connecting-ip': '203.0.113.10', 'x-origin-secret': `  ${secret}  ` },
  }, true, normalizeOriginSecret(padded));
  assert.equal(seen, '203.0.113.10');
  await withApp({
    originSecret: padded,
    trustCloudflare: true,
    freeWalletCap: 1,
    summarize: async () => 'korte samenvatting',
  }, async (base) => {
    const headers = { 'x-origin-secret': secret, 'cf-connecting-ip': '203.0.113.77' };
    assert.equal((await summarize(base, newId(), summaryText, headers)).status, 200);
    assert.equal((await summarize(base, newId(), summaryText, headers)).status, 402);
    const missed = { 'x-origin-secret': 'wrong', 'cf-connecting-ip': '198.51.100.77' };
    const denied = await summarize(base, newId(), 'drie', missed);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'origin_forbidden');
    assert.equal((await summarize(base, newId(), summaryText, { 'x-origin-secret': secret, 'cf-connecting-ip': '198.51.100.78' })).status, 200);
  });
});

test('hashed assets are cached as immutable', async () => {
  const assetDir = path.resolve('dist', 'assets');
  mkdirSync(assetDir, { recursive: true });
  const file = path.join(assetDir, 'round6-immutable-test.js');
  writeFileSync(file, 'console.log("asset");\n');
  try {
    await withApp({ stripe: mockStripe({}) }, async (base) => {
      const res = await fetch(`${base}/assets/round6-immutable-test.js`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(await res.text(), 'console.log("asset");\n');
    });
  } finally {
    rmSync(file, { force: true });
  }
});

test('GET /api/wallet does not create a wallet', async () => {
  await withApp({ stripe: mockStripe({}) }, async (base) => {
    const walletId = newId();
    const first = await getWallet(base, walletId);
    const second = await getWallet(base, walletId);
    assert.equal(first.status, 200);
    assert.equal(first.body.exists, false);
    assert.equal(first.body.balance, 0);
    assert.equal(first.body.freeEligible, true);
    assert.equal(second.body.exists, false);
    assert.equal(second.body.balance, 0);
    const queryOnly = await fetch(`${base}/api/wallet?walletId=${encodeURIComponent(walletId)}`);
    assert.equal(queryOnly.status, 400);
    const queryIgnored = await fetch(`${base}/api/wallet?walletId=${encodeURIComponent(newId())}`, {
      headers: { 'x-wallet-id': walletId },
    });
    assert.equal(queryIgnored.status, 200);
    assert.equal((await queryIgnored.json()).walletId, walletId);
  });
});

test('GET /api/config gates payments and summaries', async () => {
  let called = false;
  await withApp({
    stripe: null,
    priceIds: { SMALL: '', LARGE: '' },
    summariesConfigured: false,
    summarize: async () => {
      called = true;
      return 'should not run';
    },
  }, async (base) => {
    const cfg = await fetch(`${base}/api/config`);
    assert.deepEqual(await cfg.json(), { payments: false, summaries: false });
    const walletId = newId();
    const res = await fetch(`${base}/api/summarize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ walletId, text: 'hallo' }),
    });
    const body = await res.json();
    assert.equal(res.status, 503);
    assert.equal(body.error, 'summaries_unavailable');
    assert.equal(body.message, SUMMARY_UNAVAILABLE);
    assert.equal(called, false);
    const look = await getWallet(base, walletId);
    assert.equal(look.body.exists, false);
    const checkout = await fetch(`${base}/api/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ walletId, pack: 'SMALL' }),
    });
    const checkoutBody = await checkout.json();
    assert.equal(checkout.status, 503);
    assert.equal(checkoutBody.message, PAYMENT_UNAVAILABLE);
  });

  await withApp({ stripe: mockStripe({}), summariesConfigured: true }, async (base) => {
    const cfg = await fetch(`${base}/api/config`);
    assert.deepEqual(await cfg.json(), { payments: true, summaries: true });
  });
});

test('a database that will not open disables payments and summaries', async () => {
  const logs = [];
  const orig = console.error;
  console.error = (...args) => {
    logs.push(args.map(String).join(' '));
  };
  try {
    await withApp({ failDatabase: true, stripe: mockStripe({}) }, async (base) => {
      const cfg = await fetch(`${base}/api/config`);
      assert.deepEqual(await cfg.json(), { payments: false, summaries: false });
    });
  } finally {
    console.error = orig;
  }
  assert.ok(logs.some((line) => line.includes('WALLET DATABASE FAILED')));
});

test('claim is idempotent and ignores a client-supplied credit amount', async () => {
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions) }, async (base) => {
    const walletId = newId();
    const before = await getWallet(base, walletId);
    assert.equal(before.body.exists, false);
    sessions.cs_test_once = paidSession('cs_test_once', walletId);

    const first = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_once', walletId, credits: 9999 }),
    });
    const firstBody = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstBody.balance, 5);
    assert.equal(firstBody.creditsAdded, 5);
    assert.equal(firstBody.alreadyClaimed, false);

    const second = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_once', walletId, credits: 9999 }),
    });
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.equal(secondBody.balance, 5);
    assert.equal(secondBody.creditsAdded, 0);
    assert.equal(secondBody.alreadyClaimed, true);
    const after = await getWallet(base, walletId);
    assert.equal(after.body.exists, true);
    assert.equal(after.body.balance, 5);
  });
});

test('parallel claims and the webhook credit a session once', async () => {
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions) }, async (base) => {
    const walletId = newId();
    sessions.cs_test_parallel = paidSession('cs_test_parallel', walletId, 'price_pro');

    const [a, b] = await Promise.all([
      fetch(`${base}/api/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 'cs_test_parallel', walletId }),
      }),
      fetch(`${base}/api/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 'cs_test_parallel', walletId }),
      }),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const after = await getWallet(base, walletId);
    assert.equal(after.body.balance, 50);

    const hook = await postWebhook(base, {
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_parallel' } },
    });
    assert.equal(hook.status, 200);
    const again = await getWallet(base, walletId);
    assert.equal(again.body.balance, 50);
  });
});

test('async_payment_succeeded credits once, the same as a paid completion', async () => {
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions) }, async (base) => {
    const walletId = newId();
    sessions.cs_test_async = paidSession('cs_test_async', walletId);
    const first = await postWebhook(base, {
      type: 'checkout.session.async_payment_succeeded',
      data: { object: { id: 'cs_test_async' } },
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.received, true);
    const mid = await getWallet(base, walletId);
    assert.equal(mid.body.balance, 5);

    const second = await postWebhook(base, {
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_async' } },
    });
    assert.equal(second.status, 200);
    const after = await getWallet(base, walletId);
    assert.equal(after.body.balance, 5);
  });
});

test('an unpaid or mismatched session is rejected and does not drop credits', async () => {
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions), summarize: async () => 'korte samenvatting' }, async (base) => {
    const walletId = newId();
    const funded = await summarize(base, walletId);
    assert.equal(funded.status, 200);
    assert.equal(funded.body.balance, 1);

    sessions.cs_test_unpaid = paidSession('cs_test_unpaid', walletId, 'price_starter', 'unpaid');
    const unpaid = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_unpaid', walletId }),
    });
    const unpaidBody = await unpaid.json();
    assert.equal(unpaid.status, 400);
    assert.equal(unpaidBody.error, 'payment_not_paid');
    assert.equal((await getWallet(base, walletId)).body.balance, 1);

    const stranger = newId();
    sessions.cs_test_other = paidSession('cs_test_other', walletId);
    const mismatch = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_other', walletId: stranger }),
    });
    const mismatchBody = await mismatch.json();
    assert.equal(mismatch.status, 403);
    assert.equal(mismatchBody.error, 'wallet_mismatch');
    assert.equal(mismatchBody.message, WALLET_MISMATCH);
    assert.equal((await getWallet(base, walletId)).body.balance, 6);
    assert.equal((await getWallet(base, stranger)).body.exists, false);

    sessions.cs_test_cheap = paidSession('cs_test_cheap', walletId, 'price_starter', 'paid', { amount_total: 1 });
    const cheap = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_cheap', walletId }),
    });
    assert.equal(cheap.status, 400);
    assert.equal((await cheap.json()).error, 'invalid_session');
    assert.equal((await getWallet(base, walletId)).body.balance, 6);
  });
});

test('a refund or dispute removes the purchased credits and does not go negative', async () => {
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions), summarize: async () => 'korte samenvatting' }, async (base) => {
    const walletId = newId();
    sessions.cs_test_refund = paidSession('cs_test_refund', walletId);
    const claim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_refund', walletId }),
    });
    assert.equal(claim.status, 200);
    assert.equal((await claim.json()).balance, 5);
    assert.equal((await summarize(base, walletId)).body.balance, 4);
    assert.equal((await summarize(base, walletId)).body.balance, 3);

    const refund = await postWebhook(base, {
      type: 'charge.refunded',
      data: { object: { id: 'ch_cs_test_refund', amount: 99, amount_refunded: 99, payment_intent: 'pi_cs_test_refund' } },
    });
    assert.equal(refund.status, 200);
    assert.equal((await getWallet(base, walletId)).body.balance, 0);

    const dispute = await postWebhook(base, {
      type: 'charge.dispute.created',
      data: { object: { charge: 'ch_cs_test_refund', amount: 99, payment_intent: 'pi_cs_test_refund', status: 'needs_response' } },
    });
    assert.equal(dispute.status, 200);
    assert.equal((await getWallet(base, walletId)).body.balance, 0);
  });
});

test('ignored webhook events return 200 and a bad signature returns 400', async () => {
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions) }, async (base) => {
    const other = await postWebhook(base, { type: 'customer.created', data: { object: {} } });
    assert.equal(other.status, 200);
    assert.equal(other.body.received, true);

    const walletId = newId();
    sessions.cs_test_unknown = paidSession('cs_test_unknown', walletId, 'price_other');
    const unknown = await postWebhook(base, {
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_unknown' } },
    });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.credited, false);
    assert.equal((await getWallet(base, walletId)).body.exists, false);

    sessions.cs_test_nowallet = paidSession('cs_test_nowallet', 'not-a-wallet');
    const missing = await postWebhook(base, {
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_nowallet' } },
    });
    assert.equal(missing.status, 200);
    assert.equal(missing.body.credited, false);

    const bad = await postWebhook(base, { type: 'checkout.session.completed', data: { object: { id: 'cs_x' } } }, 'nope');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'invalid_signature');
  });
});

test('a credit is deducted only after a successful summary', async () => {
  let calls = 0;
  const summarizeFn = async (text) => {
    calls += 1;
    assert.ok(text.length <= SUMMARY_CHAR_LIMIT);
    if (calls === 1) throw new Error('gemini down');
    return 'korte samenvatting';
  };
  await withApp({ stripe: mockStripe({}), summarize: summarizeFn }, async (base) => {
    const walletId = newId();
    const fail = await summarize(base, walletId, summaryText);
    assert.equal(fail.status, 503);
    assert.equal(fail.body.error, 'summary_failed');
    assert.equal(fail.body.message, SUMMARY_UNAVAILABLE);
    assert.equal(fail.body.balance, 2);
    assert.equal((await getWallet(base, walletId)).body.exists, true);

    const ok = await summarize(base, walletId, 'y '.repeat(20000));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.summary, 'korte samenvatting');
    assert.equal(ok.body.balance, 1);
    assert.equal(calls, 2);

    await summarize(base, walletId, summaryText);
    const broke = await summarize(base, walletId, summaryText);
    assert.equal(broke.status, 402);
    assert.equal(broke.body.error, 'no_credits');
    assert.equal(broke.body.balance, 0);
    assert.equal(calls, 3);
  });
});

test('a timed-out summary refunds the reserved credit', async () => {
  await withApp({
    stripe: mockStripe({}),
    summaryTimeoutMs: 40,
    summarize: () => new Promise(() => {}),
  }, async (base) => {
    const walletId = newId();
    const res = await summarize(base, walletId);
    assert.equal(res.status, 503);
    assert.equal(res.body.error, 'summary_timeout');
    assert.equal(res.body.message, SUMMARY_UNAVAILABLE);
    assert.equal(res.body.balance, 2);
  });
});

test('X-Forwarded-For is ignored and Cloudflare is used only when trusted', async () => {
  const summarizeFn = async () => 'korte samenvatting';
  await withApp({ stripe: mockStripe({}), freeWalletCap: 1, summarize: summarizeFn, trustCloudflare: false }, async (base, { dataDir }) => {
    const first = newId();
    const second = newId();
    const ok = await summarize(base, first, summaryText, { 'x-forwarded-for': '203.0.113.10', 'cf-connecting-ip': '198.51.100.8' });
    assert.equal(ok.status, 200);
    const blocked = await summarize(base, second, summaryText, { 'x-forwarded-for': '203.0.113.99', 'cf-connecting-ip': '198.51.100.9' });
    assert.equal(blocked.status, 402);
    assert.equal((await getWallet(base, second)).body.exists, false);
    const raw = fs.readFileSync(path.join(dataDir, 'wallets.sqlite'));
    const wal = path.join(dataDir, 'wallets.sqlite-wal');
    const blob = raw.toString('latin1') + (fs.existsSync(wal) ? fs.readFileSync(wal).toString('latin1') : '');
    assert.equal(blob.includes('203.0.113.10'), false);
    assert.equal(blob.includes('198.51.100.8'), false);
  });

  const edge = { 'x-origin-secret': 'edge-secret' };
  await withApp({
    stripe: mockStripe({}),
    freeWalletCap: 1,
    summarize: summarizeFn,
    trustCloudflare: true,
    originSecret: 'edge-secret',
  }, async (base) => {
    const a = newId();
    const b = newId();
    const c = newId();
    assert.equal((await summarize(base, a, summaryText, { ...edge, 'cf-connecting-ip': '203.0.113.10', 'x-forwarded-for': '1.1.1.1' })).status, 200);
    assert.equal((await summarize(base, b, summaryText, { ...edge, 'cf-connecting-ip': '203.0.113.10', 'x-forwarded-for': '8.8.8.8' })).status, 402);
    assert.equal((await summarize(base, c, summaryText, { ...edge, 'cf-connecting-ip': '198.51.100.20', 'x-forwarded-for': '203.0.113.10' })).status, 200);

    const v6a = newId();
    const v6b = newId();
    const v6c = newId();
    assert.equal((await summarize(base, v6a, summaryText, { ...edge, 'cf-connecting-ip': '2001:db8:aaaa:bbbb::1' })).status, 200);
    assert.equal((await summarize(base, v6b, summaryText, { ...edge, 'cf-connecting-ip': '2001:db8:aaaa:bbbb:cccc::2' })).status, 402);
    assert.equal((await summarize(base, v6c, summaryText, { ...edge, 'cf-connecting-ip': '2001:db8:cccc:dddd::1' })).status, 200);
  });
});

test('a spoofed CF-Connecting-IP from a non-Cloudflare socket gets no extra free wallets', async () => {
  await withApp({
    stripe: mockStripe({}),
    freeWalletCap: 1,
    trustCloudflare: true,
    summarize: async () => 'korte samenvatting',
  }, async (base) => {
    const first = newId();
    const second = newId();
    assert.equal((await summarize(base, first, summaryText, { 'cf-connecting-ip': '203.0.113.10' })).status, 200);
    const blocked = await summarize(base, second, summaryText, { 'cf-connecting-ip': '198.51.100.50' });
    assert.equal(blocked.status, 402);
    assert.equal(blocked.body.error, 'no_credits');
    assert.equal((await getWallet(base, second)).body.exists, false);
  });
});

test('free grants reset after 24 hours and idle free wallets are pruned after 180 days', async () => {
  let nowMs = Date.parse('2024-01-01T00:00:00.000Z');
  const now = () => new Date(nowMs);
  await withApp({
    stripe: mockStripe({}),
    freeWalletCap: 1,
    summarize: async () => 'korte samenvatting',
    now,
  }, async (base) => {
    const first = newId();
    const second = newId();
    const third = newId();
    assert.equal((await summarize(base, first)).status, 200);
    assert.equal((await summarize(base, second)).status, 402);
    assert.equal((await getWallet(base, second)).body.exists, false);
    nowMs += 25 * 60 * 60 * 1000;
    assert.equal((await summarize(base, third)).status, 200);
    assert.equal((await getWallet(base, first)).body.exists, true);
  });
});

test('paid wallets survive the 180 day prune', async () => {
  let nowMs = Date.parse('2024-06-01T00:00:00.000Z');
  const sessions = {};
  await withApp({
    stripe: mockStripe(sessions),
    summarize: async () => 'korte samenvatting',
    now: () => new Date(nowMs),
    exposeInternals: true,
    pruneIntervalMs: 60 * 60 * 1000,
  }, async (base, { app, dataDir }) => {
    const freeId = newId();
    const paidId = newId();
    assert.equal((await summarize(base, freeId)).status, 200);
    sessions.cs_test_keep = paidSession('cs_test_keep', paidId);
    const claim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_keep', walletId: paidId }),
    });
    assert.equal(claim.status, 200);
    nowMs += 181 * 24 * 60 * 60 * 1000;
    assert.equal((await getWallet(base, freeId)).body.exists, true);
    app.pruneNow();
    assert.equal((await getWallet(base, freeId)).body.exists, false);
    const paidLook = await getWallet(base, paidId);
    assert.equal(paidLook.body.exists, true);
    assert.equal(paidLook.body.balance, 5);
    nowMs += 3 * 365 * 24 * 60 * 60 * 1000;
    app.pruneNow();
    assert.equal((await getWallet(base, paidId)).body.exists, true);
    assert.equal((await getWallet(base, paidId)).body.balance, 5);
    for (let i = 0; i < 5; i += 1) assert.equal((await summarize(base, paidId)).status, 200);
    assert.equal((await getWallet(base, paidId)).body.balance, 0);
    nowMs += (3 * 365 + 1) * 24 * 60 * 60 * 1000;
    app.pruneNow();
    assert.equal((await getWallet(base, paidId)).body.exists, false);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(dataDir, 'wallets.sqlite'), { readOnly: true });
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name);
    db.close();
    assert.ok(names.includes('idx_wallets_activity'));
  });
});

test('a paid wallet with a claim inside the dispute window is not pruned', async () => {
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const sessions = {};
  await withApp({
    stripe: mockStripe(sessions),
    summarize: async () => 'korte samenvatting',
    now: () => new Date(nowMs),
    exposeInternals: true,
  }, async (base, { app, dataDir }) => {
    const walletId = newId();
    sessions.cs_test_window = paidSession('cs_test_window', walletId);
    const claim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_window', walletId }),
    });
    assert.equal(claim.status, 200);
    for (let i = 0; i < 5; i += 1) assert.equal((await summarize(base, walletId)).status, 200);
    assert.equal((await getWallet(base, walletId)).body.balance, 0);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(dataDir, 'wallets.sqlite'));
    db.exec('PRAGMA busy_timeout = 5000');
    const oldActivity = new Date(nowMs - (4 * 365 * 24 * 60 * 60 * 1000)).toISOString();
    db.prepare('UPDATE wallets SET last_activity_at = ? WHERE id = ?').run(oldActivity, walletId);
    db.close();
    app.pruneNow();
    assert.equal((await getWallet(base, walletId)).body.exists, true);
    const db2 = new DatabaseSync(path.join(dataDir, 'wallets.sqlite'));
    db2.exec('PRAGMA busy_timeout = 5000');
    const oldClaim = new Date(nowMs - (181 * 24 * 60 * 60 * 1000)).toISOString();
    db2.prepare('UPDATE claims SET created_at = ? WHERE wallet_id = ?').run(oldClaim, walletId);
    db2.close();
    app.pruneNow();
    assert.equal((await getWallet(base, walletId)).body.exists, false);
  });
});

test('checkout session carries the wallet and does not credit by itself', async () => {
  const hooks = {};
  await withApp({ stripe: mockStripe({}, hooks) }, async (base) => {
    const walletId = newId();
    const res = await fetch(`${base}/api/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ walletId, pack: 'SMALL' }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.url, 'https://checkout.stripe.com/c/pay/cs_test_created');
    assert.equal(hooks.created.mode, 'payment');
    assert.equal(hooks.created.locale, 'nl');
    assert.deepEqual(hooks.created.adaptive_pricing, { enabled: false });
    assert.deepEqual(hooks.created.automatic_tax, { enabled: false });
    assert.equal(hooks.price.tax_behavior, 'unspecified');
    assert.deepEqual(hooks.created.payment_method_types, ['card', 'ideal', 'bancontact']);
    assert.ok(hooks.created.payment_method_types.includes('ideal'));
    assert.equal(Object.hasOwn(hooks.created, 'automatic_payment_methods'), false);
    assert.equal(JSON.stringify(hooks.created).includes('apple_pay'), false);
    assert.equal(hooks.price.currency, 'eur');
    assert.equal(hooks.created.client_reference_id, walletId);
    assert.equal(hooks.created.metadata.walletId, walletId);
    assert.equal(hooks.created.success_url, 'https://speedreader.nl/?session_id={CHECKOUT_SESSION_ID}');
    assert.equal(hooks.created.line_items[0].price, 'price_starter');
    const look = await getWallet(base, walletId);
    assert.equal(look.body.exists, false);
    assert.equal(look.body.balance, 0);
  });
});

test('checkout refuses a price that is not eur and does not open a session', async () => {
  const hooks = { priceCurrency: 'usd' };
  await withApp({ stripe: mockStripe({}, hooks) }, async (base) => {
    const walletId = newId();
    const res = await fetch(`${base}/api/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ walletId, pack: 'SMALL' }),
    });
    const body = await res.json();
    assert.equal(res.status, 502);
    assert.equal(body.error, 'checkout_unavailable');
    assert.equal(body.message, PAYMENT_UNAVAILABLE);
    assert.equal(hooks.created, undefined);
    assert.equal(hooks.price.currency, 'usd');
  });
});

test('checkout pins card, ideal, and bancontact in Dutch euros', () => {
  const http = fs.readFileSync(path.resolve('lib/http.js'), 'utf8');
  const deploy = fs.readFileSync(path.resolve('DEPLOY.md'), 'utf8');
  assert.ok(http.includes("const INSTANT_PAYMENT_METHODS = ['card', 'ideal', 'bancontact']"));
  assert.ok(http.includes('payment_method_types: INSTANT_PAYMENT_METHODS'));
  assert.equal(http.includes('automatic_payment_methods'), false);
  assert.ok(http.includes("locale: 'nl'"));
  assert.ok(http.includes('adaptive_pricing: { enabled: false }'));
  assert.ok(http.includes('automatic_tax: { enabled: false }'));
  assert.ok(http.includes("!== 'eur'"));
  assert.ok(deploy.includes('`card`, `ideal`, and `bancontact`'));
  const app = fs.readFileSync(path.resolve('App.tsx'), 'utf8');
  const offer = fs.readFileSync(path.resolve('lib/summary-offer.js'), 'utf8');
  assert.ok(offer.includes('5 credits voor €0,99 incl. btw: 5 AI-samenvattingen. Eenmalig, geen abonnement. Betaal met iDEAL of kaart.'));
  assert.ok(offer.includes('50 credits voor €3,99 incl. btw: 50 AI-samenvattingen. Eenmalig, geen abonnement. Betaal met iDEAL of kaart.'));
  assert.ok(app.includes('{STARTER_PURCHASE_LINE}'));
  assert.ok(app.includes('{PRO_PURCHASE_LINE}'));
  assert.ok(deploy.includes('`automatic_tax` is `{ enabled: false }`'));
  assert.equal(app.includes(".endsWith('.pdf')"), false);
  assert.equal(app.includes(".endsWith('.docx')"), false);
  assert.ok(app.includes('documentKind('));
  assert.ok(app.includes('hasTextLayer('));
  assert.ok(app.includes('alert(SCANNED_PDF_MESSAGE)'));
  assert.ok(app.includes('focusPasteField()'));
  const paste = fs.readFileSync(path.resolve('lib/paste-text.js'), 'utf8');
  assert.ok(paste.includes('Deze PDF heeft geen tekstlaag (waarschijnlijk een scan).'));
});

test('rate-limiter maps drop idle keys', async () => {
  await withApp({
    stripe: mockStripe({}),
    exposeInternals: true,
    rateLimits: {
      wallet: { windowMs: 40, max: 2, pruneEveryMs: 15 },
    },
  }, async (base, { app }) => {
    const walletId = newId();
    assert.equal((await getWallet(base, walletId)).status, 200);
    assert.equal((await getWallet(base, walletId)).status, 200);
    assert.equal((await getWallet(base, walletId)).status, 429);
    assert.ok(app.limiterSize('wallet') >= 1);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(app.limiterSize('wallet'), 0);
  });
});

test('production error responses omit stacks', async () => {
  await withApp({ stripe: mockStripe({}), nodeEnv: 'production' }, async (base) => {
    const res = await fetch(`${base}/api/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    const text = await res.text();
    assert.equal(res.status, 400);
    assert.equal(text.includes('stack'), false);
    assert.equal(text.includes('SyntaxError'), false);
    assert.deepEqual(JSON.parse(text), { error: 'server_error' });
  });
});

test('refunds are proportional and cumulative, and a won dispute restores credits', async () => {
  assert.equal(creditsToRemove(50, 200, 399), 25);
  assert.equal(creditsToRemove(50, 399, 399), 50);
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions) }, async (base) => {
    const walletId = newId();
    sessions.cs_test_part = paidSession('cs_test_part', walletId, 'price_pro');
    const claim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_part', walletId }),
    });
    assert.equal((await claim.json()).balance, 50);

    const partial = await postWebhook(base, {
      type: 'charge.refunded',
      data: { object: { id: 'ch_cs_test_part', amount: 399, amount_refunded: 200, payment_intent: 'pi_cs_test_part' } },
    });
    assert.equal(partial.status, 200);
    assert.equal((await getWallet(base, walletId)).body.balance, 25);
    const again = await postWebhook(base, {
      type: 'charge.refunded',
      data: { object: { id: 'ch_cs_test_part', amount: 399, amount_refunded: 200, payment_intent: 'pi_cs_test_part' } },
    });
    assert.equal(again.status, 200);
    assert.equal((await getWallet(base, walletId)).body.balance, 25);
    await postWebhook(base, {
      type: 'charge.refunded',
      data: { object: { id: 'ch_cs_test_part', amount: 399, amount_refunded: 399, payment_intent: 'pi_cs_test_part' } },
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 0);
  });

  const disputeSessions = {};
  await withApp({ stripe: mockStripe(disputeSessions) }, async (base) => {
    const walletId = newId();
    disputeSessions.cs_test_dispute = paidSession('cs_test_dispute', walletId);
    await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_dispute', walletId }),
    });
    await postWebhook(base, {
      type: 'charge.dispute.created',
      data: { object: { charge: 'ch_cs_test_dispute', amount: 99, payment_intent: 'pi_cs_test_dispute', status: 'needs_response' } },
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 0);
    const won = await postWebhook(base, {
      type: 'charge.dispute.closed',
      data: { object: { charge: 'ch_cs_test_dispute', amount: 99, payment_intent: 'pi_cs_test_dispute', status: 'won' } },
    });
    assert.equal(won.status, 200);
    assert.equal((await getWallet(base, walletId)).body.balance, 5);
    const wonAgain = await postWebhook(base, {
      type: 'charge.dispute.closed',
      data: { object: { charge: 'ch_cs_test_dispute', amount: 99, payment_intent: 'pi_cs_test_dispute', status: 'won' } },
    });
    assert.equal(wonAgain.status, 200);
    assert.equal((await getWallet(base, walletId)).body.balance, 5);
  });
});

test('a refund or dispute before the claim credits only the net amount', async () => {
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions) }, async (base) => {
    const full = newId();
    sessions.cs_test_early_full = paidSession('cs_test_early_full', full);
    const early = await postWebhook(base, {
      type: 'charge.refunded',
      data: { object: { id: 'ch_cs_test_early_full', amount: 99, amount_refunded: 99, payment_intent: 'pi_cs_test_early_full' } },
    });
    assert.equal(early.status, 200);
    const fullClaim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_early_full', walletId: full }),
    });
    const fullBody = await fullClaim.json();
    assert.equal(fullClaim.status, 200);
    assert.equal(fullBody.creditsAdded, 0);
    assert.equal(fullBody.balance, 0);

    const partial = newId();
    sessions.cs_test_early_part = paidSession('cs_test_early_part', partial);
    await postWebhook(base, {
      type: 'charge.refunded',
      data: { object: { id: 'ch_cs_test_early_part', amount: 99, amount_refunded: 50, payment_intent: 'pi_cs_test_early_part' } },
    });
    const partialClaim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_early_part', walletId: partial }),
    });
    assert.equal((await partialClaim.json()).creditsAdded, 3);

    const disputed = newId();
    sessions.cs_test_early_dp = paidSession('cs_test_early_dp', disputed);
    await postWebhook(base, {
      type: 'charge.dispute.created',
      data: { object: { charge: 'ch_cs_test_early_dp', amount: 99, payment_intent: 'pi_cs_test_early_dp', status: 'needs_response' } },
    });
    const disputeClaim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_early_dp', walletId: disputed }),
    });
    assert.equal((await disputeClaim.json()).creditsAdded, 0);
    await postWebhook(base, {
      type: 'charge.dispute.closed',
      data: { object: { charge: 'ch_cs_test_early_dp', amount: 99, payment_intent: 'pi_cs_test_early_dp', status: 'won' } },
    });
    assert.equal((await getWallet(base, disputed)).body.balance, 5);
  });
});

test('a replayed refund keeps the target and does not deduct a later purchase', async () => {
  const sessions = {};
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    await withApp({ stripe: mockStripe(sessions), summarize: async () => 'korte samenvatting' }, async (base) => {
      const walletId = newId();
      sessions.cs_test_floor = paidSession('cs_test_floor', walletId);
      const first = await fetch(`${base}/api/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 'cs_test_floor', walletId }),
      });
      assert.equal((await first.json()).balance, 5);
      for (let i = 0; i < 5; i += 1) assert.equal((await summarize(base, walletId)).status, 200);
      assert.equal((await getWallet(base, walletId)).body.balance, 0);
      const event = {
        type: 'charge.refunded',
        data: { object: { id: 'ch_cs_test_floor', amount: 99, amount_refunded: 99, payment_intent: 'pi_cs_test_floor' } },
      };
      assert.equal((await postWebhook(base, event)).status, 200);
      assert.equal((await getWallet(base, walletId)).body.balance, 0);
      sessions.cs_test_floor2 = paidSession('cs_test_floor2', walletId);
      const second = await fetch(`${base}/api/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 'cs_test_floor2', walletId }),
      });
      assert.equal((await second.json()).balance, 5);
      assert.equal((await postWebhook(base, event)).status, 200);
      assert.equal((await getWallet(base, walletId)).body.balance, 5);
      assert.equal(logs.some((line) => line.includes(walletId)), false);
    });
  } finally {
    console.error = orig;
  }
});

test('warning disputes do not deduct, and warning_closed restores once', async () => {
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions) }, async (base) => {
    const walletId = newId();
    sessions.cs_test_warn = paidSession('cs_test_warn', walletId);
    await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_warn', walletId }),
    });
    await postWebhook(base, {
      type: 'charge.dispute.created',
      data: { object: { charge: 'ch_cs_test_warn', amount: 99, payment_intent: 'pi_cs_test_warn', status: 'warning_needs_response' } },
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 5);
    await postWebhook(base, {
      type: 'charge.dispute.funds_withdrawn',
      data: { object: { charge: 'ch_cs_test_warn', amount: 99, payment_intent: 'pi_cs_test_warn', status: 'warning_needs_response' } },
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 5);
    await postWebhook(base, {
      type: 'charge.dispute.funds_withdrawn',
      data: { object: { charge: 'ch_cs_test_warn', amount: 99, payment_intent: 'pi_cs_test_warn', status: 'needs_response' } },
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 0);
    const closed = await postWebhook(base, {
      type: 'charge.dispute.closed',
      data: { object: { charge: 'ch_cs_test_warn', amount: 99, payment_intent: 'pi_cs_test_warn', status: 'warning_closed' } },
    });
    assert.equal(closed.status, 200);
    assert.equal((await getWallet(base, walletId)).body.balance, 5);
    await postWebhook(base, {
      type: 'charge.dispute.closed',
      data: { object: { charge: 'ch_cs_test_warn', amount: 99, payment_intent: 'pi_cs_test_warn', status: 'warning_closed' } },
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 5);
    await postWebhook(base, {
      type: 'charge.dispute.created',
      data: { object: { charge: 'ch_cs_test_warn', amount: 99, payment_intent: 'pi_cs_test_warn', status: 'needs_response' } },
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 5);
  });
});

test('a full refund after a won dispute removes the restored credits', async () => {
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions) }, async (base) => {
    const walletId = newId();
    sessions.cs_test_won_refund = paidSession('cs_test_won_refund', walletId);
    const claim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_won_refund', walletId }),
    });
    assert.equal((await claim.json()).balance, 5);
    await postWebhook(base, {
      type: 'charge.dispute.created',
      data: { object: { charge: 'ch_cs_test_won_refund', amount: 99, payment_intent: 'pi_cs_test_won_refund', status: 'needs_response' } },
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 0);
    await postWebhook(base, {
      type: 'charge.dispute.closed',
      data: { object: { charge: 'ch_cs_test_won_refund', amount: 99, payment_intent: 'pi_cs_test_won_refund', status: 'won' } },
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 5);
    await postWebhook(base, {
      type: 'charge.refunded',
      data: { object: { id: 'ch_cs_test_won_refund', amount: 99, amount_refunded: 99, payment_intent: 'pi_cs_test_won_refund' } },
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 0);

    const warned = newId();
    sessions.cs_test_warn_refund = paidSession('cs_test_warn_refund', warned);
    await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_warn_refund', walletId: warned }),
    });
    await postWebhook(base, {
      type: 'charge.dispute.funds_withdrawn',
      data: { object: { charge: 'ch_cs_test_warn_refund', amount: 99, payment_intent: 'pi_cs_test_warn_refund', status: 'needs_response' } },
    });
    assert.equal((await getWallet(base, warned)).body.balance, 0);
    await postWebhook(base, {
      type: 'charge.dispute.closed',
      data: { object: { charge: 'ch_cs_test_warn_refund', amount: 99, payment_intent: 'pi_cs_test_warn_refund', status: 'warning_closed' } },
    });
    assert.equal((await getWallet(base, warned)).body.balance, 5);
    await postWebhook(base, {
      type: 'charge.refunded',
      data: { object: { id: 'ch_cs_test_warn_refund', amount: 99, amount_refunded: 99, payment_intent: 'pi_cs_test_warn_refund' } },
    });
    assert.equal((await getWallet(base, warned)).body.balance, 0);
  });
});

test('a Stripe 404 is ignored by the webhook and rejected by claim', async () => {
  const missing = new Error('No such checkout.session');
  missing.code = 'resource_missing';
  missing.statusCode = 404;
  const sessions = { cs_test_gone: missing };
  await withApp({ stripe: mockStripe(sessions) }, async (base) => {
    const hook = await postWebhook(base, {
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_gone' } },
    });
    assert.equal(hook.status, 200);
    assert.equal(hook.body.credited, false);
    const walletId = newId();
    const claim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_gone', walletId }),
    });
    assert.equal(claim.status, 400);
    assert.equal((await claim.json()).error, 'session_not_found');
  });
});

test('a session older than 30 days cannot be claimed', async () => {
  const nowMs = Date.parse('2026-09-25T00:00:00.000Z');
  const sessions = {};
  await withApp({ stripe: mockStripe(sessions), now: () => new Date(nowMs) }, async (base) => {
    const walletId = newId();
    sessions.cs_test_stale = paidSession('cs_test_stale', walletId, 'price_starter', 'paid', {
      created: Math.floor((nowMs - 31 * 24 * 60 * 60 * 1000) / 1000),
    });
    const claim = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_stale', walletId }),
    });
    assert.equal(claim.status, 400);
    assert.equal((await claim.json()).error, 'session_expired');
    assert.equal((await getWallet(base, walletId)).body.exists, false);
    const hook = await postWebhook(base, {
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_stale' } },
    });
    assert.equal(hook.status, 200);
    assert.equal(hook.body.credited, false);
  });
});

test('a failed Stripe retrieve makes the webhook return 500', async () => {
  await withApp({ stripe: mockStripe({}) }, async (base) => {
    const missing = await postWebhook(base, {
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_missing' } },
    });
    assert.equal(missing.status, 500);
    assert.equal(missing.body.error, 'webhook_failed');
  });
});

test('claims older than 7 years are pruned and a wallet id is stored in lowercase', async () => {
  let nowMs = Date.parse('2020-01-01T00:00:00.000Z');
  const sessions = {};
  await withApp({
    stripe: mockStripe(sessions),
    exposeInternals: true,
    pruneIntervalMs: 60 * 60 * 1000,
    now: () => new Date(nowMs),
    summarize: async () => 'korte samenvatting',
  }, async (base, { app, dataDir }) => {
    const walletId = newId();
    const upper = walletId.toUpperCase();
    const created = await summarize(base, upper);
    assert.equal(created.status, 200);
    assert.equal((await getWallet(base, walletId)).body.exists, true);
    assert.equal((await getWallet(base, walletId)).body.balance, 1);

    sessions.cs_test_old = paidSession('cs_test_old', walletId);
    await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_old', walletId: upper }),
    });
    assert.equal((await getWallet(base, walletId)).body.balance, 6);
    nowMs += (7 * 365 + 2) * 24 * 60 * 60 * 1000;
    app.pruneNow();
    const again = await fetch(`${base}/api/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_test_old', walletId }),
    });
    const body = await again.json();
    assert.equal(again.status, 200);
    assert.equal(body.alreadyClaimed, true);
    assert.equal(body.creditsAdded, 0);
    assert.equal(body.balance, 6);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(dataDir, 'wallets.sqlite'), { readOnly: true });
    const tomb = db.prepare('SELECT * FROM claim_tombstones WHERE session_id = ?').get('cs_test_old');
    const claimRow = db.prepare('SELECT session_id FROM claims WHERE session_id = ?').get('cs_test_old');
    db.close();
    assert.equal(tomb.claimed, 1);
    assert.equal(tomb.wallet_id, undefined);
    assert.equal(claimRow, undefined);
  });
});

test('a malformed path returns 400, a bad query is served, and config can be limited', async () => {
  await withApp({
    stripe: mockStripe({}),
    rateLimits: { config: { windowMs: 60_000, max: 2, pruneEveryMs: 60_000 } },
  }, async (base) => {
    const bad = await fetch(`${base}/%zz/`);
    assert.equal(bad.status, 400);
    const body = await bad.json();
    assert.equal(body.error, 'bad_request');
    const query = await fetch(`${base}/?utm=%`);
    assert.notEqual(query.status, 400);
    assert.notEqual(query.status, 500);
    assert.equal((await fetch(`${base}/api/config`)).status, 200);
    assert.equal((await fetch(`${base}/api/config`)).status, 200);
    assert.equal((await fetch(`${base}/api/config`)).status, 429);
  });
});

test('a symlink DATA_DIR inside the repo is refused and an unwritable path fails closed', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sr-root-'));
  mkdirSync(path.join(root, 'inside'));
  const link = path.join(tmpdir(), `sr-link-${crypto.randomUUID()}`);
  symlinkSync(path.join(root, 'inside'), link);
  try {
    const err = productionConfigError({
      nodeEnv: 'production',
      dataDir: link,
      ipHashSecret: 'salt',
      appRoot: root,
      cwd: path.join(tmpdir(), 'not-the-app'),
    });
    assert.match(err, /inside the deploy directory/);
  } finally {
    rmSync(link);
    rmSync(root, { recursive: true, force: true });
  }

  const blocked = path.join(tmpdir(), `sr-file-${crypto.randomUUID()}`);
  writeFileSync(blocked, 'not-a-directory');
  const logs = [];
  const orig = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    await withApp({ dataDir: blocked, stripe: mockStripe({}), failDatabase: false }, async (base) => {
      const cfg = await fetch(`${base}/api/config`);
      assert.deepEqual(await cfg.json(), { payments: false, summaries: false });
    });
  } finally {
    console.error = orig;
    rmSync(blocked, { force: true });
  }
  assert.ok(logs.some((line) => line.includes('WALLET DATABASE FAILED')));
});

test('the app never redirects to a Payment Link', () => {
  const app = fs.readFileSync(path.resolve('App.tsx'), 'utf8');
  const intent = fs.readFileSync(path.resolve('public/ai-summary/index.html'), 'utf8');
  const privacy = fs.readFileSync(path.resolve('public/privacy/index.html'), 'utf8');
  assert.equal(app.includes('buy.stripe.com'), false);
  assert.equal(app.includes('checkout='), false);
  assert.equal(intent.includes('buy.stripe.com'), false);
  assert.equal(intent.includes('checkout='), false);
  assert.ok(intent.includes('/?buy=starter'));
  assert.ok(intent.includes('/?buy=pro'));
  assert.ok(intent.includes('/#reader'));
  assert.ok(app.includes(PAYMENT_UNAVAILABLE));
  assert.ok(app.includes(SUMMARY_UNAVAILABLE));
  assert.ok(app.includes('speedreader@agentmail.to'));
  assert.ok(app.includes('creditNoticeSeen'));
  assert.equal(app.includes("localStorage.setItem('creditBalance'"), false);
  assert.equal(app.includes('await startCheckout(pack)'), false);
  assert.ok(app.includes('Bevestig Pro'));
  assert.equal(intent.toLowerCase().includes('anonymous'), false);
  assert.equal(privacy.toLowerCase().includes('anonymous'), false);
  assert.ok(privacy.includes('payment intent'));
  assert.ok(privacy.includes('cleared on restart'));
  assert.ok(privacy.includes('speedreader@agentmail.to'));
  assert.ok(privacy.includes('180 days'));
  assert.ok(privacy.includes('24 hours'));
  assert.ok(privacy.includes('HMAC'));
  assert.ok(privacy.includes('Google Cloud'));
  assert.ok(privacy.includes('Cloudflare'));
  assert.ok(privacy.includes('7 years'));
  assert.ok(privacy.includes('adjustments table'));
  assert.ok(privacy.includes('3 years'));
  assert.ok(privacy.includes('tombstone'));
  assert.ok(privacy.includes('kept indefinitely'));
  assert.equal(privacy.includes('no personal data'), false);
  assert.equal(privacy.includes('zonder persoonsgegevens'), false);
  assert.ok(privacy.includes('pseudonymous data'));
  assert.ok(privacy.includes('Stripe can link it to the cardholder'));
  assert.ok(privacy.includes('pseudonieme data'));
  assert.ok(privacy.includes('kaarthouder'));
  assert.ok(privacy.includes('never put in a URL'));
  assert.ok(privacy.includes('onbeperkt'));
  assert.ok(privacy.includes('nooit in een URL'));
  assert.ok(privacy.includes('30 days'));
  assert.equal(app.includes('?walletId='), false);
  assert.equal(app.includes('req.query.walletId'), false);
  assert.ok(app.includes("'X-Wallet-Id': walletId"));
  assert.ok(app.includes('openPaywallBeforeSummarize'));
  assert.ok(app.includes('setCredits(null)'));
  const http = fs.readFileSync(path.resolve('lib/http.js'), 'utf8');
  assert.equal(http.includes('req.query.walletId'), false);
  assert.ok(http.includes("headerValue(req, 'x-wallet-id')"));
  const deploy = fs.readFileSync(path.resolve('DEPLOY.md'), 'utf8');
  assert.ok(deploy.includes('169.254.0.0/16'));
  assert.ok(deploy.includes('Set, not Add'));
  assert.ok(deploy.includes('`ORIGIN_SECRET` plus a Cloudflare Transform Rule are required'));
  assert.ok(deploy.includes('DIRECT_CLOUDFLARE_ORIGIN'));
  assert.ok(deploy.includes('origin_misconfigured'));
  assert.ok(deploy.includes('Cache-Control: no-store'));
  assert.ok(deploy.includes('Vary: X-Wallet-Id'));
  assert.equal(deploy.includes('no personal data'), false);
  assert.equal(COMPANY_LINE, 'Trentelman AI Solutions, KvK 91686210, btw NL004908763B50');
  assert.equal(COMPANY_LINE.includes('Groningen'), false);
  assert.equal((app.match(/setPendingPack\(null\)/g) || []).length >= 3, true);
  assert.equal(app.includes('setConfig({ payments: false, summaries: false })'), false);
  assert.ok(app.includes('cfgRes.ok'));
  assert.ok(app.includes('COMPANY_LINE'));
  for (const file of [
    'App.tsx',
    'lib/company.js',
    'public/privacy/index.html',
    'public/ai-summary/index.html',
    'public/rsvp/index.html',
    'public/read-long-pdf/index.html',
    'public/for-builders/index.html',
    'public/wetenschappelijke-artikelen/index.html',
    'public/literatuuronderzoek-scriptie/index.html',
    'public/rapporten-en-beleidsstukken-lezen/index.html',
    'public/studieboeken-tentamen/index.html',
    'public/jurisprudentie-lezen/index.html',
  ]) {
    const text = fs.readFileSync(path.resolve(file), 'utf8');
    const rendered = file.endsWith('.html') || file.endsWith('company.js') ? applyCompanyMarkup(text) : text;
    assert.equal(rendered.includes('91688621'), false, file);
    assert.equal(rendered.includes('916886210'), false, file);
    assert.equal(/[A-Z]{2}\d{2}[A-Z]{4}\d{10}/.test(rendered), false, file);
    if (file === 'App.tsx') {
      assert.ok(rendered.includes('COMPANY_LINE'), file);
    } else {
      assert.ok(rendered.includes('91686210'), file);
      assert.ok(rendered.includes(COMPANY_LINE), file);
      assert.equal(rendered.includes('Groningen'), false, file);
    }
  }
  const privacyFooter = applyCompanyMarkup(privacy).slice(applyCompanyMarkup(privacy).lastIndexOf('<footer'));
  assert.equal(privacyFooter.split('Trentelman AI Solutions').length - 1, 1);
  assert.ok(privacy.includes('is the controller'));
});

test('GET /wetenschappelijke-artikelen is a 200 intent page with checkout links', async () => {
  const source = fs.readFileSync(path.resolve('public/wetenschappelijke-artikelen/index.html'), 'utf8');
  assert.equal(source.split('Een samenvatting heeft minstens 150 woorden brontekst nodig.').length - 1, 3);
  assert.equal(/lees de rest met RSVP/i.test(source), false);
  assert.equal(source.includes('introductie en de discussie met RSVP'), false);
  assert.equal(source.includes('introductie en discussie met RSVP'), false);
  assert.equal(source.includes('Maak de lezer eerst leeg'), false);
  assert.ok(source.includes('✕ naast de bestandsnaam'));
  assert.ok(source.includes('↺ onder de lezer'));
  const redirects = fs.readFileSync(path.resolve('public/_redirects'), 'utf8');
  const sitemap = fs.readFileSync(path.resolve('public/sitemap.xml'), 'utf8');
  const vite = fs.readFileSync(path.resolve('vite.config.ts'), 'utf8');
  assert.match(redirects, /^\/wetenschappelijke-artikelen \/wetenschappelijke-artikelen\/index\.html 200$/m);
  assert.match(redirects, /^\/wetenschappelijke-artikelen\/ \/wetenschappelijke-artikelen\/index\.html 200$/m);
  assert.ok(sitemap.includes('https://speedreader.nl/wetenschappelijke-artikelen'));
  assert.ok(vite.includes("'wetenschappelijke-artikelen': 'wetenschappelijke-artikelen'"));
  assert.equal(source.includes('buy.stripe.com'), false);
  assert.equal(source.toLowerCase().includes('anonymous'), false);

  const destDir = path.resolve('dist/wetenschappelijke-artikelen');
  const dest = path.join(destDir, 'index.html');
  const existed = fs.existsSync(dest);
  const previous = existed ? fs.readFileSync(dest) : null;
  mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(dest, source);
  try {
    await withApp({ stripe: mockStripe({}) }, async (base) => {
      for (const route of ['/wetenschappelijke-artikelen', '/wetenschappelijke-artikelen/']) {
        const res = await fetch(`${base}${route}`);
        assert.equal(res.status, 200, route);
        assert.match(res.headers.get('content-type') || '', /text\/html/);
        const html = await res.text();
        assert.match(html, /<h1[^>]*>[\s\S]*Wetenschappelijke artikelen sneller doorwerken:[\s\S]*RSVP-lezen plus AI-samenvatting[\s\S]*<\/h1>/);
        assert.ok(html.includes('Koop 5 credits'));
        assert.ok(html.includes('5 credits voor €0,99 (incl. btw), met iDEAL of kaart'));
        assert.ok(html.includes('Eerste samenvatting'));
        assert.ok(html.includes('href="/?buy=starter"'));
        assert.ok(html.includes('href="/?buy=pro"'));
        assert.ok(html.includes('href="/#upload"'));
        assert.equal(html.includes('buy.stripe.com'), false);
        assert.ok(html.includes(COMPANY_LINE));
        assert.equal(html.includes('Groningen'), false);
        assert.ok(html.includes('91686210'));
        assert.ok(html.includes('NL004908763B50'));
        assert.ok(html.includes('speedreader@agentmail.to'));
        assert.ok(html.includes('rel="canonical" href="https://speedreader.nl/wetenschappelijke-artikelen"'));
        assert.equal(/[A-Z]{2}\d{2}[A-Z]{4}\d{10}/.test(html), false);
        const hosts = [...html.matchAll(/https?:\/\/[^"'\\\s)]+/g)].map((match) => new URL(match[0]).host);
        for (const host of hosts) {
          assert.ok(host === 'speedreader.nl' || host === 'schema.org', host);
        }
        const stylesheets = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*>/g)].map((match) => match[0]);
        assert.deepEqual(stylesheets.map((tag) => tag.match(/href="([^"]+)"/)[1]), ['/tw.css', '/intent.css']);
        assert.equal(/<script[^>]*\ssrc=/.test(html), false);
        const visible = [];
        const re = /<summary>([\s\S]*?)<\/summary>\s*<p>([\s\S]*?)<\/p>/g;
        let match;
        while ((match = re.exec(html))) visible.push({ q: match[1].trim(), a: match[2].trim() });
        const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
        const data = JSON.parse(ld[1]);
        assert.equal(data['@type'], 'FAQPage');
        const structured = data.mainEntity.map((item) => ({ q: item.name, a: item.acceptedAnswer.text }));
        assert.deepEqual(structured, visible);
        assert.equal(visible.length, 4);
      }
    });
  } finally {
    if (existed) fs.writeFileSync(dest, previous);
    else fs.rmSync(destDir, { recursive: true, force: true });
  }
});

test('GET /literatuuronderzoek-scriptie is a 200 intent page with checkout links', async () => {
  const source = fs.readFileSync(path.resolve('public/literatuuronderzoek-scriptie/index.html'), 'utf8');
  const sibling = fs.readFileSync(path.resolve('public/wetenschappelijke-artikelen/index.html'), 'utf8');
  assert.equal(source.split('Een samenvatting heeft minstens 150 woorden brontekst nodig.').length - 1, 3);
  assert.equal(/lees de rest met RSVP/i.test(source), false);
  assert.equal(source.includes('relevante passages met RSVP'), false);
  assert.equal(source.includes('lees dan de relevante passages met RSVP'), false);
  const schift = source.match(/Hoe schift ik bronnen voor een literatuuronderzoek\?[\s\S]*?Een samenvatting heeft minstens 150 woorden brontekst nodig\.[\s\S]*?(?=Formules)/);
  assert.ok(schift);
  assert.equal(schift[0].split('35.000').length - 1, 1);
  assert.ok(source.includes('href="/wetenschappelijke-artikelen"'));
  assert.ok(sibling.includes('href="/literatuuronderzoek-scriptie"'));
  assert.equal(/\baltijd\b/i.test(source), false);
  assert.equal(/\bminuten\b/i.test(source), false);
  assert.equal(/\bsneller\b/i.test(source), false);
  assert.ok(source.includes('een kaart, niet als de bron'));
  assert.equal(source.includes('Maak de lezer leeg'), false);
  assert.ok(source.includes('✕ naast de bestandsnaam'));
  assert.ok(source.includes('↺ onder de lezer'));
  const redirects = fs.readFileSync(path.resolve('public/_redirects'), 'utf8');
  const sitemap = fs.readFileSync(path.resolve('public/sitemap.xml'), 'utf8');
  const vite = fs.readFileSync(path.resolve('vite.config.ts'), 'utf8');
  assert.match(redirects, /^\/literatuuronderzoek-scriptie \/literatuuronderzoek-scriptie\/index\.html 200$/m);
  assert.match(redirects, /^\/literatuuronderzoek-scriptie\/ \/literatuuronderzoek-scriptie\/index\.html 200$/m);
  assert.ok(sitemap.includes('https://speedreader.nl/literatuuronderzoek-scriptie'));
  assert.ok(vite.includes("'literatuuronderzoek-scriptie': 'literatuuronderzoek-scriptie'"));
  assert.equal(source.includes('buy.stripe.com'), false);
  assert.equal(source.toLowerCase().includes('anonymous'), false);

  const destDir = path.resolve('dist/literatuuronderzoek-scriptie');
  const dest = path.join(destDir, 'index.html');
  const existed = fs.existsSync(dest);
  const previous = existed ? fs.readFileSync(dest) : null;
  mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(dest, source);
  try {
    await withApp({ stripe: mockStripe({}) }, async (base) => {
      for (const route of ['/literatuuronderzoek-scriptie', '/literatuuronderzoek-scriptie/']) {
        const res = await fetch(`${base}${route}`);
        assert.equal(res.status, 200, route);
        assert.match(res.headers.get('content-type') || '', /text\/html/);
        const html = await res.text();
        assert.match(html, /<h1[^>]*>[\s\S]*Literatuuronderzoek voor je scriptie:[\s\S]*eerst samenvatten, dan snellezen[\s\S]*<\/h1>/);
        assert.ok(html.includes('5 credits voor €0,99 (incl. btw), met iDEAL of kaart'));
        assert.ok(html.includes('Koop 5 credits'));
        assert.ok(html.includes('Koop Starter'));
        assert.ok(html.includes('Koop Pro'));
        assert.ok(html.includes('Eerste samenvatting'));
        assert.ok(html.includes('href="/?buy=starter"'));
        assert.ok(html.includes('href="/?buy=pro"'));
        assert.ok(html.includes('href="/#upload"'));
        assert.ok(html.includes('De koopknoppen openen het gekozen pakket in de app: Starter met 5 credits of Pro met 50 credits.'));
        assert.equal(html.includes('Gratis RSVP-lezer openen'), false);
        assert.equal(html.includes('href="/#reader"'), false);
        assert.ok(html.includes('5 credits'));
        assert.ok(html.includes('50 credits'));
        assert.ok(html.includes('€0,99'));
        assert.ok(html.includes('€3,99'));
        assert.equal(html.includes('buy.stripe.com'), false);
        assert.ok(html.includes(COMPANY_LINE));
        assert.equal(html.includes('Groningen'), false);
        assert.ok(html.includes('91686210'));
        assert.ok(html.includes('NL004908763B50'));
        assert.ok(html.includes('speedreader@agentmail.to'));
        assert.ok(html.includes('rel="canonical" href="https://speedreader.nl/literatuuronderzoek-scriptie"'));
        assert.equal(/[A-Z]{2}\d{2}[A-Z]{4}\d{10}/.test(html), false);
        const hosts = [...html.matchAll(/https?:\/\/[^"'\\\s)]+/g)].map((match) => new URL(match[0]).host);
        for (const host of hosts) {
          assert.ok(host === 'speedreader.nl' || host === 'schema.org', host);
        }
        const stylesheets = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*>/g)].map((match) => match[0]);
        assert.deepEqual(stylesheets.map((tag) => tag.match(/href="([^"]+)"/)[1]), ['/tw.css', '/intent.css']);
        assert.equal(/<script[^>]*\ssrc=/.test(html), false);
        const visible = [];
        const re = /<summary>([\s\S]*?)<\/summary>\s*<p>([\s\S]*?)<\/p>/g;
        let match;
        while ((match = re.exec(html))) visible.push({ q: match[1].trim(), a: match[2].trim() });
        const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
        const data = JSON.parse(ld[1]);
        assert.equal(data['@type'], 'FAQPage');
        const structured = data.mainEntity.map((item) => ({ q: item.name, a: item.acceptedAnswer.text }));
        assert.deepEqual(structured, visible);
        assert.equal(visible.length, 4);
      }
    });
  } finally {
    if (existed) fs.writeFileSync(dest, previous);
    else fs.rmSync(destDir, { recursive: true, force: true });
  }
});

test('GET /rapporten-en-beleidsstukken-lezen is a 200 intent page with checkout links', async () => {
  const source = fs.readFileSync(path.resolve('public/rapporten-en-beleidsstukken-lezen/index.html'), 'utf8');
  const artikelen = fs.readFileSync(path.resolve('public/wetenschappelijke-artikelen/index.html'), 'utf8');
  const scriptie = fs.readFileSync(path.resolve('public/literatuuronderzoek-scriptie/index.html'), 'utf8');
  assert.equal(source.split('Een samenvatting heeft minstens 150 woorden brontekst nodig.').length - 1, 3);
  assert.equal(/lees de rest met RSVP/i.test(source), false);
  assert.equal(source.includes('relevante passages met RSVP'), false);
  assert.equal(source.includes('lees dan de relevante passages met RSVP'), false);
  assert.equal(/\bminuten\b/i.test(source), false);
  assert.equal(/wonderflux/i.test(source), false);
  assert.equal(/RSVP[^.]{0,40}gebruikt AI/i.test(source), false);
  assert.ok(source.includes('gebruikt geen AI'));
  assert.ok(source.includes('2 gratis credits bij de eerste samenvatting, niet bij het openen'));
  assert.equal(source.includes('Maak de lezer leeg'), false);
  assert.ok(source.includes('✕ naast de bestandsnaam'));
  assert.ok(source.includes('↺ onder de lezer'));
  assert.ok(source.includes('komt het gereserveerde credit terug'));
  assert.ok(source.includes('alleen feiten uit de bron'));
  assert.ok(source.includes('href="/wetenschappelijke-artikelen"'));
  assert.ok(source.includes('href="/literatuuronderzoek-scriptie"'));
  assert.ok(artikelen.includes('href="/rapporten-en-beleidsstukken-lezen"'));
  assert.ok(scriptie.includes('href="/rapporten-en-beleidsstukken-lezen"'));
  const redirects = fs.readFileSync(path.resolve('public/_redirects'), 'utf8');
  const sitemap = fs.readFileSync(path.resolve('public/sitemap.xml'), 'utf8');
  const vite = fs.readFileSync(path.resolve('vite.config.ts'), 'utf8');
  assert.match(redirects, /^\/rapporten-en-beleidsstukken-lezen \/rapporten-en-beleidsstukken-lezen\/index\.html 200$/m);
  assert.match(redirects, /^\/rapporten-en-beleidsstukken-lezen\/ \/rapporten-en-beleidsstukken-lezen\/index\.html 200$/m);
  assert.ok(sitemap.includes('https://speedreader.nl/rapporten-en-beleidsstukken-lezen'));
  assert.ok(vite.includes("'rapporten-en-beleidsstukken-lezen': 'rapporten-en-beleidsstukken-lezen'"));
  assert.equal(source.includes('buy.stripe.com'), false);
  assert.equal(source.toLowerCase().includes('anonymous'), false);

  const destDir = path.resolve('dist/rapporten-en-beleidsstukken-lezen');
  const dest = path.join(destDir, 'index.html');
  const existed = fs.existsSync(dest);
  const previous = existed ? fs.readFileSync(dest) : null;
  mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(dest, source);
  try {
    await withApp({ stripe: mockStripe({}) }, async (base) => {
      for (const route of ['/rapporten-en-beleidsstukken-lezen', '/rapporten-en-beleidsstukken-lezen/']) {
        const res = await fetch(`${base}${route}`);
        assert.equal(res.status, 200, route);
        assert.match(res.headers.get('content-type') || '', /text\/html/);
        const html = await res.text();
        assert.match(html, /<h1[^>]*>[\s\S]*Rapporten en beleidsstukken lezen:[\s\S]*eerst samenvatten, dan snellezen[\s\S]*<\/h1>/);
        assert.ok(html.includes('5 credits voor €0,99 (incl. btw), met iDEAL of kaart'));
        assert.ok(html.includes('Koop 5 credits'));
        assert.ok(html.includes('Koop Starter'));
        assert.ok(html.includes('Koop Pro'));
        assert.ok(html.includes('Eerste samenvatting'));
        assert.ok(html.includes('href="/?buy=starter"'));
        assert.ok(html.includes('href="/?buy=pro"'));
        assert.ok(html.includes('href="/#upload"'));
        assert.ok(html.includes('De koopknoppen openen het gekozen pakket in de app: Starter met 5 credits of Pro met 50 credits.'));
        assert.equal(html.includes('Gratis RSVP-lezer openen'), false);
        assert.equal(html.includes('href="/#reader"'), false);
        assert.ok(html.includes('5 credits'));
        assert.ok(html.includes('50 credits'));
        assert.ok(html.includes('€0,99'));
        assert.ok(html.includes('€3,99'));
        assert.equal(html.includes('buy.stripe.com'), false);
        assert.ok(html.includes(COMPANY_LINE));
        assert.equal(html.includes('Groningen'), false);
        assert.ok(html.includes('91686210'));
        assert.ok(html.includes('NL004908763B50'));
        assert.ok(html.includes('speedreader@agentmail.to'));
        assert.ok(html.includes('rel="canonical" href="https://speedreader.nl/rapporten-en-beleidsstukken-lezen"'));
        assert.equal(/[A-Z]{2}\d{2}[A-Z]{4}\d{10}/.test(html), false);
        const hosts = [...html.matchAll(/https?:\/\/[^"'\\\s)]+/g)].map((match) => new URL(match[0]).host);
        for (const host of hosts) {
          assert.ok(host === 'speedreader.nl' || host === 'schema.org', host);
        }
        const stylesheets = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*>/g)].map((match) => match[0]);
        assert.deepEqual(stylesheets.map((tag) => tag.match(/href="([^"]+)"/)[1]), ['/tw.css', '/intent.css']);
        assert.equal(/<script[^>]*\ssrc=/.test(html), false);
        const visible = [];
        const re = /<summary>([\s\S]*?)<\/summary>\s*<p>([\s\S]*?)<\/p>/g;
        let match;
        while ((match = re.exec(html))) visible.push({ q: match[1].trim(), a: match[2].trim() });
        const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
        const data = JSON.parse(ld[1]);
        assert.equal(data['@type'], 'FAQPage');
        const structured = data.mainEntity.map((item) => ({ q: item.name, a: item.acceptedAnswer.text }));
        assert.deepEqual(structured, visible);
        assert.equal(visible.length, 4);
      }
    });
  } finally {
    if (existed) fs.writeFileSync(dest, previous);
    else fs.rmSync(destDir, { recursive: true, force: true });
  }
});

function htmlIds(html) {
  return [...String(html).matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
}

function assertUniqueIds(html, label) {
  const seen = new Set();
  for (const id of htmlIds(html)) {
    assert.equal(seen.has(id), false, `${label} duplicate id ${id}`);
    seen.add(id);
  }
}

test('homepage shell and app link audiences, the first summary, and starter credits', () => {
  const html = fs.readFileSync(path.resolve('index.html'), 'utf8');
  const app = fs.readFileSync(path.resolve('App.tsx'), 'utf8');
  for (const [label, text] of [['index.html', html], ['App.tsx', app]]) {
    assert.ok(text.includes('href="/literatuuronderzoek-scriptie"'), label);
    assert.ok(text.includes('Studenten en onderzoekers'), label);
    assert.ok(text.includes('href="/rapporten-en-beleidsstukken-lezen"'), label);
    assert.ok(text.includes('href="/studieboeken-tentamen"'), label);
    assert.ok(text.includes('Professionals'), label);
    if (label === 'index.html') {
      assert.ok(text.includes('href="#home-start-static"'), label);
      assert.equal(text.includes('href="#upload"'), false, label);
    } else {
      assert.ok(text.includes('href="#upload"'), label);
    }
    assert.ok(text.includes('Eerste samenvatting'), label);
    assert.ok(text.includes('href="/?buy=starter"'), label);
    assert.ok(text.includes('5 credits voor €0,99'), label);
    assert.ok(text.includes('50 voor €3,99'), label);
    assert.ok(text.includes('2 gratis credits bij de eerste samenvatting, niet bij het openen'), label);
    assert.equal(/wonderflux/i.test(text), false, label);
    assert.equal(/[A-Z]{2}\d{2}[A-Z]{4}\d{10}/.test(text), false, label);
    assert.equal(text.toLowerCase().includes('iban'), false, label);
  }
  const afterNoscript = html.slice(html.indexOf('</noscript>'));
  assert.ok(afterNoscript.includes('id="home-start-static"'));
  assert.ok(afterNoscript.includes('href="/literatuuronderzoek-scriptie"'));
  const staticBlock = html.slice(html.indexOf('id="home-start-static"'), html.indexOf('id="root"'));
  for (const href of ['/wetenschappelijke-artikelen', '/literatuuronderzoek-scriptie', '/rapporten-en-beleidsstukken-lezen', '/studieboeken-tentamen', '/jurisprudentie-lezen']) {
    assert.ok(staticBlock.includes(`href="${href}"`), href);
  }
  assert.ok(staticBlock.includes('id="upload"'));
  assert.ok(staticBlock.includes('id="reader"'));
  assert.ok(staticBlock.includes('Zonder JavaScript start die lezer niet.'));
  assert.ok(staticBlock.includes('href="#home-start-static"'));
  assert.equal(staticBlock.includes('href="#upload"'), false);
  assert.match(html, /querySelector\('#home-start-static #upload'\)/);
  assert.match(html, /querySelector\('#home-start-static #reader'\)/);
  assert.match(html, /removeAttribute\('id'\)/);
  const startPaths = app.slice(app.indexOf('id="start-heading"'), app.indexOf('Eerste samenvatting'));
  for (const href of ['/wetenschappelijke-artikelen', '/literatuuronderzoek-scriptie', '/rapporten-en-beleidsstukken-lezen', '/studieboeken-tentamen', '/jurisprudentie-lezen']) {
    assert.ok(startPaths.includes(`href="${href}"`), href);
  }
  assertUniqueIds(html, 'index.html');
  assertUniqueIds(app, 'App.tsx');
  const staticIds = htmlIds(html).filter((id) => id !== 'upload' && id !== 'reader');
  for (const id of staticIds) {
    assert.equal(htmlIds(app).includes(id), false, `shared id ${id}`);
  }
  assert.ok(app.includes('id="upload"'));
  assert.match(app, /<button[^>]*aria-label="Wis de geladen tekst"[^>]*>\s*<RotateCcw/);
});

test('ai-summary and the intent pages link every path, the first summary, and starter', () => {
  const summary = fs.readFileSync(path.resolve('public/ai-summary/index.html'), 'utf8');
  const paths = summary.slice(summary.indexOf('id="summary-paths-heading"'), summary.indexOf('>Packs<'));
  for (const href of ['/wetenschappelijke-artikelen', '/literatuuronderzoek-scriptie', '/rapporten-en-beleidsstukken-lezen', '/studieboeken-tentamen', '/jurisprudentie-lezen']) {
    assert.ok(paths.includes(`href="${href}"`), href);
  }
  assertUniqueIds(summary, 'ai-summary');
  assert.ok(paths.includes('Studenten en onderzoekers'));
  assert.ok(paths.includes('Professionals'));
  assert.ok(paths.includes('Wetenschappelijke artikelen'));
  assert.equal(/wonderflux/i.test(summary), false);
  for (const file of [
    'public/wetenschappelijke-artikelen/index.html',
    'public/literatuuronderzoek-scriptie/index.html',
    'public/rapporten-en-beleidsstukken-lezen/index.html',
    'public/studieboeken-tentamen/index.html',
    'public/jurisprudentie-lezen/index.html',
  ]) {
    const text = fs.readFileSync(path.resolve(file), 'utf8');
    assertUniqueIds(text, file);
    assert.ok(text.includes('Eerste samenvatting'), file);
    assert.ok(text.includes('href="/#upload"'), file);
    assert.ok(text.includes('href="/?buy=starter"'), file);
    assert.ok(text.includes('2 gratis credits bij de eerste samenvatting, niet bij het openen'), file);
    assert.equal(/wonderflux/i.test(text), false, file);
    assert.equal(text.toLowerCase().includes('iban'), false, file);
  }
});

test('GET /studieboeken-tentamen is a 200 intent page with checkout links', async () => {
  const source = fs.readFileSync(path.resolve('public/studieboeken-tentamen/index.html'), 'utf8');
  const scriptie = fs.readFileSync(path.resolve('public/literatuuronderzoek-scriptie/index.html'), 'utf8');
  assert.equal(source.split('Een samenvatting heeft minstens 150 woorden brontekst nodig.').length - 1, 3);
  assert.equal(/lees de rest met RSVP/i.test(source), false);
  assert.equal(/\bscholier(?:en)?\b/i.test(source), false);
  assert.equal(/\bminderjarig/i.test(source), false);
  assert.equal(/\bleerling(?:en)?\b/i.test(source), false);
  assert.equal(/\bcijf(?:er|ers)\b/i.test(source), false);
  assert.equal(/\bslagen\b/i.test(source), false);
  assert.equal(/\bminuten\b/i.test(source), false);
  assert.equal(/wonderflux/i.test(source), false);
  assert.equal(/RSVP[^.]{0,40}gebruikt AI/i.test(source), false);
  assert.ok(source.includes('gebruikt geen AI'));
  assert.ok(source.includes('alleen wat in de bron staat'));
  assert.ok(source.includes('alleen feiten uit de bron'));
  assert.ok(source.includes('2 gratis credits bij de eerste samenvatting, niet bij het openen'));
  assert.ok(source.includes('Credits kopen'));
  assert.ok(source.includes('Eerste samenvatting'));
  assert.ok(source.includes('href="/#upload"'));
  assert.equal(source.includes('Maak de lezer leeg'), false);
  assert.ok(source.includes('✕ naast de bestandsnaam'));
  assert.ok(source.includes('↺ onder de lezer'));
  assert.ok(source.includes('komt het gereserveerde credit terug'));
  assert.ok(source.includes('href="/literatuuronderzoek-scriptie"'));
  assert.ok(scriptie.includes('href="/studieboeken-tentamen"'));
  assertUniqueIds(source, 'studieboeken-tentamen');
  const redirects = fs.readFileSync(path.resolve('public/_redirects'), 'utf8');
  const sitemap = fs.readFileSync(path.resolve('public/sitemap.xml'), 'utf8');
  const vite = fs.readFileSync(path.resolve('vite.config.ts'), 'utf8');
  assert.match(redirects, /^\/studieboeken-tentamen \/studieboeken-tentamen\/index\.html 200$/m);
  assert.match(redirects, /^\/studieboeken-tentamen\/ \/studieboeken-tentamen\/index\.html 200$/m);
  assert.ok(sitemap.includes('https://speedreader.nl/studieboeken-tentamen'));
  assert.ok(vite.includes("'studieboeken-tentamen': 'studieboeken-tentamen'"));
  assert.equal(source.includes('buy.stripe.com'), false);
  assert.equal(source.toLowerCase().includes('anonymous'), false);

  const destDir = path.resolve('dist/studieboeken-tentamen');
  const dest = path.join(destDir, 'index.html');
  const existed = fs.existsSync(dest);
  const previous = existed ? fs.readFileSync(dest) : null;
  mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(dest, source);
  try {
    await withApp({ stripe: mockStripe({}) }, async (base) => {
      for (const route of ['/studieboeken-tentamen', '/studieboeken-tentamen/']) {
        const res = await fetch(`${base}${route}`);
        assert.equal(res.status, 200, route);
        assert.match(res.headers.get('content-type') || '', /text\/html/);
        const html = await res.text();
        assert.match(html, /<h1[^>]*>[\s\S]*Studieboeken en tentamenstof:[\s\S]*eerst snellezen, dan samenvatten[\s\S]*<\/h1>/);
        assert.ok(html.includes('Credits kopen'));
        assert.ok(html.includes('Eerste samenvatting'));
        assert.ok(html.includes('Koop Starter'));
        assert.ok(html.includes('Koop Pro'));
        assert.ok(html.includes('Gratis RSVP-lezer openen'));
        assert.ok(html.includes('href="/#upload"'));
        assert.ok(html.includes('href="/?buy=starter"'));
        assert.ok(html.includes('href="/?buy=pro"'));
        assert.ok(html.includes('href="/#reader"'));
        assert.ok(html.includes('5 credits'));
        assert.ok(html.includes('50 credits'));
        assert.ok(html.includes('€0,99'));
        assert.ok(html.includes('€3,99'));
        assert.equal(html.includes('buy.stripe.com'), false);
        assert.ok(html.includes(COMPANY_LINE));
        assert.equal(html.includes('Groningen'), false);
        assert.ok(html.includes('91686210'));
        assert.ok(html.includes('NL004908763B50'));
        assert.ok(html.includes('speedreader@agentmail.to'));
        assert.ok(html.includes('rel="canonical" href="https://speedreader.nl/studieboeken-tentamen"'));
        assert.equal(/[A-Z]{2}\d{2}[A-Z]{4}\d{10}/.test(html), false);
        assert.equal(html.toLowerCase().includes('iban'), false);
        assertUniqueIds(html, route);
        const hosts = [...html.matchAll(/https?:\/\/[^"'\\\s)]+/g)].map((match) => new URL(match[0]).host);
        for (const host of hosts) {
          assert.ok(host === 'speedreader.nl' || host === 'schema.org', host);
        }
        const stylesheets = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*>/g)].map((match) => match[0]);
        assert.deepEqual(stylesheets.map((tag) => tag.match(/href="([^"]+)"/)[1]), ['/tw.css', '/intent.css']);
        assert.equal(/<script[^>]*\ssrc=/.test(html), false);
        const visible = [];
        const re = /<summary>([\s\S]*?)<\/summary>\s*<p>([\s\S]*?)<\/p>/g;
        let match;
        while ((match = re.exec(html))) visible.push({ q: match[1].trim(), a: match[2].trim() });
        const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
        const data = JSON.parse(ld[1]);
        assert.equal(data['@type'], 'FAQPage');
        const structured = data.mainEntity.map((item) => ({ q: item.name, a: item.acceptedAnswer.text }));
        assert.deepEqual(structured, visible);
        assert.equal(visible.length, 4);
      }
    });
  } finally {
    if (existed) fs.writeFileSync(dest, previous);
    else fs.rmSync(destDir, { recursive: true, force: true });
  }
});

test('researcher and professional intent pages name iDEAL or card next to the incl. btw prices', () => {
  for (const page of ['wetenschappelijke-artikelen', 'rapporten-en-beleidsstukken-lezen']) {
    const html = fs.readFileSync(path.resolve(`public/${page}/index.html`), 'utf8');
    assert.ok(html.includes('met iDEAL of kaart'), page);
    assert.ok(html.includes('€0,99 incl. btw') && html.includes('€3,99 incl. btw'), page);
    assert.ok(!html.includes('"Offer"'), page);
  }
  const articles = fs.readFileSync(path.resolve('public/wetenschappelijke-artikelen/index.html'), 'utf8');
  assert.ok(articles.includes('Lees het abstract'));
});

test('wetenschappelijke-artikelen above-the-fold CTA names Starter price with iDEAL and honest free credits', () => {
  const html = fs.readFileSync(path.resolve('public/wetenschappelijke-artikelen/index.html'), 'utf8');
  assert.ok(html.includes('5 credits voor €0,99 (incl. btw), met iDEAL of kaart'));
  assert.ok(html.includes('>Koop 5 credits</a>') || html.includes('>\n                        Koop 5 credits\n                    </a>'));
  assert.ok(html.includes('href="/?buy=starter"'));
  assert.ok(html.includes('href="/#upload"') && html.includes('Eerste samenvatting'));
  assert.ok(html.includes('2 gratis credits bij de eerste samenvatting, niet bij het openen'));
  assert.ok(html.includes('promovendi') && html.includes('18+'));
  assert.ok(!html.includes('"Offer"'));
  assert.match(html, /"@type":\s*"FAQPage"/);
});


test('GET /jurisprudentie-lezen is a 200 intent page with above-fold Starter CTA', async () => {
  const source = fs.readFileSync(path.resolve('public/jurisprudentie-lezen/index.html'), 'utf8');
  assert.ok(source.includes('5 credits voor €0,99 (incl. btw), met iDEAL of kaart'));
  assert.ok(source.includes('Koop 5 credits'));
  assert.ok(source.includes('href="/?buy=starter"'));
  assert.ok(source.includes('href="/?buy=pro"'));
  assert.ok(source.includes('href="/#upload"') && source.includes('Eerste samenvatting'));
  assert.ok(source.includes('2 gratis credits bij de eerste samenvatting, niet bij het openen'));
  assert.ok(source.includes('rechtenstudenten van 18 jaar en ouder'));
  assert.ok(source.includes('geen juridisch advies'));
  assert.ok(source.includes("r.o."));
  assert.ok(source.includes('vertrouwelijke dossierstukken'));
  assert.ok(!source.includes('"Offer"'));
  assert.match(source, /"@type":\s*"FAQPage"/);
  assert.equal(source.includes('buy.stripe.com'), false);
  const redirects = fs.readFileSync(path.resolve('public/_redirects'), 'utf8');
  const sitemap = fs.readFileSync(path.resolve('public/sitemap.xml'), 'utf8');
  const vite = fs.readFileSync(path.resolve('vite.config.ts'), 'utf8');
  assert.match(redirects, /^\/jurisprudentie-lezen \/jurisprudentie-lezen\/index\.html 200$/m);
  assert.match(redirects, /^\/jurisprudentie-lezen\/ \/jurisprudentie-lezen\/index\.html 200$/m);
  assert.ok(sitemap.includes('https://speedreader.nl/jurisprudentie-lezen'));
  assert.ok(vite.includes("'jurisprudentie-lezen': 'jurisprudentie-lezen'"));
  assertUniqueIds(source, 'jurisprudentie-lezen');

  const destDir = path.resolve('dist/jurisprudentie-lezen');
  const dest = path.join(destDir, 'index.html');
  const existed = fs.existsSync(dest);
  const previous = existed ? fs.readFileSync(dest) : null;
  mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(dest, source);
  try {
    await withApp({ stripe: mockStripe({}) }, async (base) => {
      for (const route of ['/jurisprudentie-lezen', '/jurisprudentie-lezen/']) {
        const res = await fetch(`${base}${route}`);
        assert.equal(res.status, 200, route);
        const html = await res.text();
        assert.match(html, /<h1[^>]*>[\s\S]*Jurisprudentie en dossiers sneller doorwerken:[\s\S]*RSVP-lezen plus AI-samenvatting[\s\S]*<\/h1>/);
        assert.ok(html.includes('Koop 5 credits'));
        assert.ok(html.includes('5 credits voor €0,99 (incl. btw), met iDEAL of kaart'));
        assert.ok(html.includes(COMPANY_LINE));
        assert.ok(html.includes('rel="canonical" href="https://speedreader.nl/jurisprudentie-lezen"'));
        assert.equal(html.includes('"Offer"'), false);
      }
    });
  } finally {
    if (existed) fs.writeFileSync(dest, previous);
    else fs.rmSync(destDir, { recursive: true, force: true });
  }
});

test('rapporten, artikelen, jurisprudentie and scriptie share the above-fold pack CTAs and pack-opening copy', () => {
  const sentence = 'De koopknoppen openen het gekozen pakket in de app: Starter met 5 credits of Pro met 50 credits.';
  for (const page of ['rapporten-en-beleidsstukken-lezen', 'wetenschappelijke-artikelen', 'jurisprudentie-lezen', 'literatuuronderzoek-scriptie']) {
    const html = fs.readFileSync(path.resolve(`public/${page}/index.html`), 'utf8');
    assert.ok(html.includes('5 credits voor €0,99 (incl. btw), met iDEAL of kaart'), page);
    assert.ok(html.includes('Koop 5 credits'), page);
    assert.ok(html.includes('href="/?buy=starter"'), page);
    assert.ok(html.includes('href="/?buy=pro"'), page);
    assert.ok(html.includes('href="/#upload"') && html.includes('Eerste samenvatting'), page);
    assert.ok(html.includes('2 gratis credits bij de eerste samenvatting, niet bij het openen'), page);
    assert.ok(html.includes(sentence), page);
    assert.ok(!html.includes('"Offer"'), page);
    assert.match(html, /"@type":\s*"FAQPage"/);
  }
});

async function sentModelFor(env) {
  const previous = process.env.OPENROUTER_MODEL;
  if (env === undefined) delete process.env.OPENROUTER_MODEL;
  else process.env.OPENROUTER_MODEL = env;
  let sentBody;
  try {
    await summarizeWithOpenRouter('brontekst over het document', 'test-key', {
      fetch: async (_url, init) => {
        sentBody = JSON.parse(init.body);
        return { ok: true, json: async () => ({ choices: [{ message: { content: 'korte samenvatting' } }] }) };
      },
    });
  } finally {
    if (previous === undefined) delete process.env.OPENROUTER_MODEL;
    else process.env.OPENROUTER_MODEL = previous;
  }
  return sentBody.model;
}

test('the request body sent to OpenRouter uses google/gemini-2.5-flash-lite by default and the OPENROUTER_MODEL override when set', async () => {
  assert.equal(await sentModelFor(undefined), 'google/gemini-2.5-flash-lite');
  assert.equal(await sentModelFor('google/gemini-3.1-flash-lite'), 'google/gemini-3.1-flash-lite');
  assert.equal(await sentModelFor('   '), 'google/gemini-2.5-flash-lite');
  assert.equal(summaryModel({ OPENROUTER_MODEL: 'x/y' }), 'x/y');
  assert.equal(summaryModel({}), 'google/gemini-2.5-flash-lite');
});

function serializeLogArg(arg) {
  if (typeof arg === 'string') return arg;
  const parts = [inspect(arg, { depth: null, getters: true }), String(arg)];
  if (arg instanceof Error) {
    parts.push(String(arg.stack || ''));
    if (arg.cause !== undefined) parts.push(inspect(arg.cause, { depth: null }));
  }
  return parts.join(' ');
}

const LEAK_KEY = 'sk-or-v1-FAKE-test-key-0123456789';
const LEAK_SECRETS = ['Brontekst', 'BSN', '123456782', '-123456782', 'Bearer', 'sk-or-v1', LEAK_KEY, 'No endpoints found'];

async function runRealSummarizeFailure(upstream) {
  const sourceText = `${summaryText} Brontekst met BSN 123456782 erin.`;
  const realFetch = globalThis.fetch;
  const previousKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = LEAK_KEY;
  let called = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://openrouter.ai/')) {
      called = true;
      return upstream(sourceText);
    }
    return realFetch(url, init);
  };
  const logs = [];
  const originals = { error: console.error, warn: console.warn, log: console.log };
  const capture = (...args) => { logs.push(args.map(serializeLogArg).join(' ')); };
  console.error = capture;
  console.warn = capture;
  console.log = capture;
  let response;
  try {
    await withApp({ stripe: mockStripe({}) }, async (base) => {
      const walletId = newId();
      const res = await fetch(`${base}/api/summarize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wallet-id': walletId },
        body: JSON.stringify({ walletId, text: sourceText }),
      });
      response = {
        status: res.status,
        contentType: res.headers.get('content-type') || '',
        raw: await res.text(),
        wallet: (await getWallet(base, walletId)).body,
      };
    });
  } finally {
    console.error = originals.error;
    console.warn = originals.warn;
    console.log = originals.log;
    globalThis.fetch = realFetch;
    if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousKey;
  }
  return { ...response, called, logs, joined: logs.join('\n') };
}

function assertNoLeak(result) {
  assert.ok(result.called, 'the real summarizeWithOpenRouter called OpenRouter');
  assert.equal(result.status, 503);
  assert.match(result.contentType, /application\/json/);
  const body = JSON.parse(result.raw);
  assert.equal(body.balance, 2);
  assert.equal(result.wallet.balance, 2);
  const entry = result.logs.find((line) => line.startsWith('summarize failed'));
  assert.ok(entry, 'summarize failure is logged');
  for (const secret of LEAK_SECRETS) {
    assert.equal(result.joined.includes(secret), false, `log leaks ${secret}`);
    assert.equal(result.raw.includes(secret), false, `response leaks ${secret}`);
  }
  return entry;
}

function leakyMessage(sourceText) {
  return `No endpoints found. Bron: ${sourceText} Authorization: Bearer ${LEAK_KEY} sleutel ${LEAK_KEY} BSN 123456782`;
}

test('an upstream 404 from the real summarizeWithOpenRouter answers JSON 503, refunds the credit, and logs no upstream text', async () => {
  const result = await runRealSummarizeFailure((sourceText) => ({
    ok: false,
    status: 404,
    json: async () => ({ error: { message: leakyMessage(sourceText), code: 404 } }),
  }));
  const entry = assertNoLeak(result);
  assert.equal(JSON.parse(result.raw).error, 'summary_failed');
  assert.match(entry, /upstream_status: 404/);
});

test('an upstream error code that is BSN-like is not logged', async () => {
  for (const code of [-123456782, 123456782]) {
    const result = await runRealSummarizeFailure(() => ({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: 'bad', code } }),
    }));
    const entry = assertNoLeak(result);
    assert.match(entry, /upstream_status: 400/);
    assert.equal(entry.includes('upstream_code'), false);
  }
});

test('a fetch that throws with a cause holding secrets logs no upstream text', async () => {
  const result = await runRealSummarizeFailure((sourceText) => {
    const cause = new Error(`cause: ${leakyMessage(sourceText)}`);
    throw new Error(`fetch failed: ${leakyMessage(sourceText)}`, { cause });
  });
  assertNoLeak(result);
});

test('a non-JSON upstream body logs no upstream text', async () => {
  const result = await runRealSummarizeFailure((sourceText) => ({
    ok: false,
    status: 502,
    json: async () => { throw new SyntaxError(`Unexpected token < ${leakyMessage(sourceText)}`); },
  }));
  assertNoLeak(result);
});

test('an empty summary logs empty_summary as its own label', async () => {
  const result = await runRealSummarizeFailure(() => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: '   ' } }] }),
  }));
  const entry = assertNoLeak(result);
  assert.match(entry, /error: 'empty_summary'/);
});

test('a timed-out summary writes a safe summarize failed log line', async () => {
  const logs = [];
  const original = console.error;
  console.error = (...args) => { logs.push(args.map(serializeLogArg).join(' ')); };
  try {
    await withApp({
      stripe: mockStripe({}),
      summaryTimeoutMs: 40,
      summarize: () => new Promise(() => {}),
    }, async (base) => {
      const walletId = newId();
      const res = await summarize(base, walletId);
      assert.equal(res.status, 503);
      assert.equal(res.body.error, 'summary_timeout');
      assert.equal(res.body.balance, 2);
    });
  } finally {
    console.error = original;
  }
  const entry = logs.find((line) => line.startsWith('summarize failed'));
  assert.ok(entry, 'timeout is logged');
  assert.match(entry, /error: 'summary_timeout'/);
});

test('read-long-pdf has an English above-the-fold Starter CTA block before the old hero buttons', () => {
  const pdf = fs.readFileSync(path.resolve('public/read-long-pdf/index.html'), 'utf8');
  assert.match(pdf, /<html lang="en"/);
  const heroEnd = pdf.indexOf('<div class="flex flex-col sm:flex-row gap-3 pt-2">');
  assert.ok(heroEnd > 0);
  // Hero up to the old "Open the reader" / "AI summary" buttons.
  const hero = pdf.slice(0, heroEnd);
  const blockStart = hero.indexOf('5 credits for €0,99 (incl. VAT), with iDEAL or card. 50 credits €3,99 incl. VAT as Pro.');
  assert.ok(blockStart > 0, 'English price line missing or not above the old buttons');
  const block = hero.slice(blockStart);
  assert.match(block, /<a href="\/\?buy=starter"[^>]*>\s*Buy Starter\s*<\/a>/);
  assert.match(block, /<a href="\/\?buy=pro"[^>]*>\s*50 credits €3,99 incl\. VAT\s*<\/a>/);
  assert.match(block, /<a href="\/#upload"[^>]*>\s*First summary\s*<\/a>/);
  assert.ok(block.includes('2 free credits with your first summary, not when the page opens'));
  assert.ok(block.includes('secure Stripe checkout'));
  assert.ok(heroEnd < pdf.indexOf('Open the reader', heroEnd), 'old hero buttons kept after the block');
  assert.ok(heroEnd < pdf.indexOf('Problem → solution'));
  assert.equal(pdf.split('href="/?buy=starter"').length - 1, 1);
  const italic = '<p class="text-slate-500 text-sm italic">Long PDF or case file: upload, one word at a time, no account.</p>';
  assert.ok(hero.includes(italic), 'English italic line missing or markup changed');
  assert.ok(hero.indexOf(italic) < blockStart, 'italic line sits above the buy block');
  // Whole hero, including the italic line above the buy block, must be free of the Dutch copy.
  for (const dutch of ['Koop 5 credits', 'Eerste samenvatting', 'incl. btw', 'gratis credits', 'beveiligde betaalpagina', 'Lange PDF of dossier', 'één woord tegelijk', 'geen account']) {
    assert.ok(!hero.includes(dutch), `Dutch copy in hero: ${dutch}`);
  }
  const sitemap = fs.readFileSync(path.resolve('public/sitemap.xml'), 'utf8');
  assert.ok(sitemap.includes('https://speedreader.nl/read-long-pdf'));
});
