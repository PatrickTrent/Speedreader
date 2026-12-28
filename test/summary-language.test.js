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

/** Hardcoded Dutch-output instructions that must not come back. */
const FORCED_DUTCH = [
  /Antwoord in het Nederlands/i,
  /(?<!antwoord dan )in het Nederlands\b/i,
  /Nederlandstalig/i,
  /\bin Dutch\b/i,
  /\banswer in Dutch\b/i,
];

function assertFollowsSourceLanguage(label, content) {
  assert.ok(content.includes(SUMMARY_LANGUAGE_RULE), `${label}: language rule missing`);
  assert.match(content, /dezelfde taal als de brontekst/, label);
  assert.match(content, /brontekst Engels, antwoord dan in het Engels/, label);
  for (const pattern of FORCED_DUTCH) {
    assert.doesNotMatch(content, pattern, `${label}: forced Dutch instruction ${pattern}`);
  }
}

function assertKeepsQualityRules(label, content) {
  assert.ok(content.includes(SUMMARY_RULES), `${label}: quality rules missing`);
  for (const rule of [
    'alleen feiten uit de bron',
    'Verzin geen nieuwe feiten',
    'zonder markdown',
    'nooit langer dan de bron',
    'een derde van de bronlengte',
    'maximaal 600 woorden',
  ]) {
    assert.ok(content.includes(rule), `${label}: missing rule "${rule}"`);
  }
}

test('built summary prompts ask for the language of the source, not Dutch', () => {
  assertFollowsSourceLanguage('system', SUMMARY_SYSTEM);
  assertKeepsQualityRules('system', SUMMARY_SYSTEM);
  for (const [label, doc] of [['nl', NL_DOC], ['en', EN_DOC]]) {
    const prompt = buildSummaryPrompt(doc);
    assertFollowsSourceLanguage(`user ${label}`, prompt);
    assertKeepsQualityRules(`user ${label}`, prompt);
    assert.match(prompt, /Gebruik hooguit \d+ woord/, label);
    assert.ok(prompt.endsWith(`Document: ${doc}`), `${label}: document appended unchanged`);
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
    assert.ok(sent.messages[1].content.endsWith(`Document: ${doc}`));
  });
}
