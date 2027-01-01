import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FREE_CREDITS } from '../lib/wallets.js';

const read = (file) => fs.readFileSync(path.resolve(file), 'utf8');

test('literatuuronderzoek-scriptie explains free credits and packs near the price CTAs and in the FAQ', () => {
  const html = read('public/literatuuronderzoek-scriptie/index.html');
  assert.equal(FREE_CREDITS, 2);
  const http = read('lib/http.js');
  assert.match(http, /\[priceIds\.SMALL\]: 5/);
  assert.match(http, /\[priceIds\.LARGE\]: 50/);
  assert.match(http, /STRIPE_AMOUNT_STARTER \|\| 99/);
  assert.match(http, /STRIPE_AMOUNT_PRO \|\| 399/);

  const free = `Een nieuwe browser krijgt ${FREE_CREDITS} gratis credits bij de eerste samenvatting, niet bij het openen.`;
  for (const pattern of [/vijf keer/i, /5 keer/i, /24 uur/i, /per netwerk/i]) {
    assert.doesNotMatch(html, pattern, `network limit must not appear on the page: ${pattern}`);
  }
  const checkCredits = (label, text) => {
    assert.ok(text.includes('Eén AI-samenvatting kost 1 credit.'), `${label}: cost per summary`);
    assert.ok(text.includes(free), `${label}: free credits`);
    assert.ok(text.includes('5 credits voor €0,99 incl. btw'), `${label}: Starter price`);
    assert.ok(text.includes('50 credits voor €3,99 incl. btw'), `${label}: Pro price`);
  };

  const sections = [...html.matchAll(/<section\b[^>]*>([\s\S]*?)<\/section>/g)].map((m) => m[1]);
  const pricing = sections.filter((s) => /<h2[^>]*>Prijzen<\/h2>/.test(s));
  assert.equal(pricing.length, 1, 'one pricing section');
  const intro = pricing[0].match(/<h2[^>]*>Prijzen<\/h2>\s*<p[^>]*>([\s\S]*?)<\/p>/);
  assert.ok(intro, 'pricing intro');
  checkCredits('pricing', intro[1]);
  assert.match(pricing[0], /<a [^>]*href="\/#upload"[^>]*>upload een PDF of plak tekst in de app<\/a>/);
  assert.equal(pricing[0].split('href="/?buy=starter"').length - 1, 1);
  assert.equal(pricing[0].split('href="/?buy=pro"').length - 1, 1);
  assert.match(html, /<a href="\/#upload"[^>]*>\s*Eerste samenvatting\s*<\/a>/);

  const json = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(json['@type'], 'FAQPage');
  const question = json.mainEntity.find((q) => q.name === 'Wat kost een samenvatting?');
  assert.ok(question, 'pricing FAQ in JSON-LD');
  const visible = html.match(/<summary>Wat kost een samenvatting\?<\/summary>\s*<p>([\s\S]*?)<\/p>/);
  assert.ok(visible, 'visible pricing FAQ');
  assert.equal(question.acceptedAnswer.text, visible[1]);
  checkCredits('FAQ', visible[1]);

  assert.doesNotMatch(html, /"@type"\s*:\s*"(?:Offer|AggregateOffer)"/);
  assert.ok(!JSON.stringify(json).includes('"offers"'));
  assert.ok(read('public/sitemap.xml').includes('https://speedreader.nl/literatuuronderzoek-scriptie'));
});
