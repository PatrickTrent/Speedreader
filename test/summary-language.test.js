import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSummaryPrompt,
  SUMMARY_LANGUAGE_RULE,
  SUMMARY_RULES,
  SUMMARY_SYSTEM,
  summarizeWithOpenRouter,
} from '../lib/summarize.js';

const NL_DOC = Array.from({ length: 40 }, (_, i) =>
  `De gemeente heeft in week ${i + 1} onderzocht hoe bewoners de nieuwe fietsroute gebruiken en welke knelpunten zij daarbij ervaren.`,
).join(' ');
const EN_DOC = Array.from({ length: 40 }, (_, i) =>
  `In week ${i + 1} the council studied how residents use the new cycle route and which problems they experience along the way.`,
).join(' ');

/** Hardcoded Dutch-output or translate-to-Dutch instructions that must not come back. */
const FORCED_DUTCH = [
  /Antwoord in het Nederlands/i,
  /in het Nederlands\b/i,
  /Nederlandstalig/i,
  /\bin Dutch\b/i,
  /\banswer in Dutch\b/i,
  /naar (?:het )?Nederlands\b/i,
  /\b(?:into|to) Dutch\b/i,
];

/** The prompt itself must be written in English, so the model is not pulled towards Dutch. */
const DUTCH_PROMPT_WORDS = /\b(?:Gebruik|samenvatting|brontekst|bron|woorden|woord|Antwoord|Vertaal|Nederlands|dezelfde|hooguit|platte|tekst|Taak|Vat)\b/;

function assertFollowsSourceLanguage(label, content) {
  assert.ok(content.includes(SUMMARY_LANGUAGE_RULE), `${label}: language rule missing`);
  assert.match(content, /in exactly the same language as the source document/, label);
  assert.match(content, /never translate it/, label);
  assert.match(content, /If the source document is English, the summary must be English\./, label);
  assert.match(content, /If the source document is Dutch, the summary must be Dutch\./, label);
  for (const pattern of FORCED_DUTCH) {
    assert.doesNotMatch(content, pattern, `${label}: forced Dutch instruction ${pattern}`);
  }
}

function assertKeepsQualityRules(label, content) {
  assert.ok(content.includes(SUMMARY_RULES), `${label}: quality rules missing`);
  for (const rule of [
    'only facts from the source',
    'Do not invent new facts',
    'without markdown',
    'never longer than the source',
    'one third of the source length',
    'at most 600 words',
  ]) {
    assert.ok(content.includes(rule), `${label}: missing rule "${rule}"`);
  }
}

test('built summary prompts ask for the language of the source, not Dutch', () => {
  assertFollowsSourceLanguage('system', SUMMARY_SYSTEM);
  assertKeepsQualityRules('system', SUMMARY_SYSTEM);
  assert.doesNotMatch(SUMMARY_SYSTEM, DUTCH_PROMPT_WORDS, 'system: Dutch prompt wording');
  assert.doesNotMatch(SUMMARY_RULES, DUTCH_PROMPT_WORDS, 'rules: Dutch prompt wording');
  for (const [label, doc] of [['nl', NL_DOC], ['en', EN_DOC]]) {
    const prompt = buildSummaryPrompt(doc);
    assertFollowsSourceLanguage(`user ${label}`, prompt);
    assertKeepsQualityRules(`user ${label}`, prompt);
    assert.match(prompt, /Use at most \d+ words?\b/, label);
    assert.ok(prompt.endsWith(`Source document:\n${doc}`), `${label}: document appended unchanged`);
    assert.doesNotMatch(prompt.slice(0, prompt.indexOf('Source document:\n')), DUTCH_PROMPT_WORDS, `${label}: Dutch prompt wording`);
  }
});

for (const [label, doc, reply] of [
  ['nl', NL_DOC, 'De gemeente onderzocht het gebruik van de nieuwe fietsroute.'],
  ['en', EN_DOC, 'The council studied how residents use the new cycle route.'],
]) {
  test(`OpenRouter payload for a ${label.toUpperCase()} document asks for the source language`, async () => {
    let sent;
    const summary = await summarizeWithOpenRouter(doc, 'test-key', {
      fetch: async (_url, init) => {
        sent = JSON.parse(init.body);
        return { ok: true, json: async () => ({ choices: [{ message: { content: reply } }] }) };
      },
    });
    assert.equal(summary, reply);
    assert.equal(sent.messages.length, 2);
    assert.equal(sent.messages[0].role, 'system');
    assert.equal(sent.messages[1].role, 'user');
    assert.equal(sent.messages[0].content, SUMMARY_SYSTEM);
    assert.equal(sent.messages[1].content, buildSummaryPrompt(doc));
    assertFollowsSourceLanguage(`${label} payload system`, sent.messages[0].content);
    assertFollowsSourceLanguage(`${label} payload user`, sent.messages[1].content);
    assertKeepsQualityRules(`${label} payload system`, sent.messages[0].content);
    assertKeepsQualityRules(`${label} payload user`, sent.messages[1].content);
    assert.ok(sent.messages[1].content.endsWith(`Source document:\n${doc}`));
  });
}

test('a translate-into-Dutch instruction in the prompt is rejected', () => {
  for (const bad of [
    'Vertaal de samenvatting naar het Nederlands.',
    'Vertaal het document naar het Nederlands.',
    'Translate the summary into Dutch.',
    'Translate to Dutch.',
    'Vertaal de samenvatting naar Nederlands.',
    'Schrijf de samenvatting in het Nederlands.',
  ]) {
    assert.throws(() => assertFollowsSourceLanguage('mutation', `${SUMMARY_SYSTEM} ${bad}`), `${bad} should fail`);
  }
  assert.doesNotThrow(() => assertFollowsSourceLanguage('system', SUMMARY_SYSTEM));
  assert.ok(SUMMARY_SYSTEM.includes('Write the summary in exactly the same language as the source document, and never translate it.'));
});

const INTENT_PAGES = [
  'wetenschappelijke-artikelen',
  'literatuuronderzoek-scriptie',
  'rapporten-en-beleidsstukken-lezen',
  'studieboeken-tentamen',
  'jurisprudentie-lezen',
];
const LANGUAGE_FOLLOWS_SOURCE =
  'De AI-samenvatting volgt de taal van de brontekst: een Nederlandse tekst krijgt een Nederlandse samenvatting en een Engelse tekst een Engelse samenvatting. De samenvatting wordt niet automatisch vertaald.';

test('intent pages say the summary follows the source language, in body and JSON-LD', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  for (const page of INTENT_PAGES) {
    const html = fs.readFileSync(path.resolve(`public/${page}/index.html`), 'utf8');
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.ok(blocks.length >= 1, `${page}: JSON-LD missing`);
    const parsed = blocks.map((m) => JSON.parse(m[1]));
    const faq = parsed.find((d) => d['@type'] === 'FAQPage');
    assert.ok(faq, `${page}: FAQPage JSON-LD missing`);
    const body = html.replace(/<script[\s\S]*?<\/script>/g, '');
    for (const old of [/in het Nederlands gevraagd/i, /in het Nederlands\b/i, /Engels in blijven staan/i]) {
      assert.doesNotMatch(body, old, `${page}: old Dutch-summary claim in body ${old}`);
      assert.doesNotMatch(JSON.stringify(parsed), old, `${page}: old Dutch-summary claim in JSON-LD ${old}`);
    }
    const inBody = body.split(LANGUAGE_FOLLOWS_SOURCE).length - 1;
    const inLd = faq.mainEntity.filter((q) => String(q.acceptedAnswer?.text ?? '').includes(LANGUAGE_FOLLOWS_SOURCE)).length;
    assert.equal(inBody, 2, `${page}: language explanation expected in steps and visible FAQ`);
    assert.equal(inLd, 1, `${page}: language explanation expected in JSON-LD FAQ`);
    // Visible FAQ answer and JSON-LD FAQ answer must say the same thing.
    const visible = [...body.matchAll(/<p>(Vraag[\s\S]*?|Je neemt[\s\S]*?)<\/p>/g)].map((m) => m[1]);
    for (const q of faq.mainEntity) {
      const answer = q.acceptedAnswer?.text ?? '';
      if (answer.includes(LANGUAGE_FOLLOWS_SOURCE)) {
        assert.ok(visible.includes(answer), `${page}: JSON-LD FAQ answer differs from visible FAQ`);
      }
    }
  }
});
