export const SUMMARY_CHAR_LIMIT = 35000;
export const SUMMARY_MIN_WORDS = 150;
export const SUMMARY_MAX_WORDS = 600;
export const DEFAULT_SUMMARY_MODEL = 'google/gemini-2.5-flash-lite';

/** Read per call, so OPENROUTER_MODEL changes take effect without a restart of the module. */
export function summaryModel(env = process.env) {
  const override = typeof env.OPENROUTER_MODEL === 'string' ? env.OPENROUTER_MODEL.trim() : '';
  return override || DEFAULT_SUMMARY_MODEL;
}

export const SUMMARY_MODEL = summaryModel();
export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const SUMMARY_TOO_SHORT = `Deze tekst is te kort voor een samenvatting. Gebruik minstens ${SUMMARY_MIN_WORDS} woorden.`;
export const SUMMARY_RULES =
  'Gebruik alleen feiten uit de bron. Verzin geen nieuwe feiten, meningen of bijvoeglijke naamwoorden zoals innovatief. Schrijf platte tekst zonder markdown: geen **, geen # en geen opsommingstekens. De samenvatting is nooit langer dan de bron, ongeveer hooguit een derde van de bronlengte, en maximaal 600 woorden.';
/** The summary follows the language of the source text instead of forcing Dutch. */
export const SUMMARY_LANGUAGE_RULE =
  'Antwoord in dezelfde taal als de brontekst: is de brontekst Nederlands, antwoord dan in het Nederlands; is de brontekst Engels, antwoord dan in het Engels; in het algemeen in de taal van de brontekst. Vertaal de samenvatting niet naar een andere taal.';

export const SUMMARY_SYSTEM =
  `Je bent een executive summary bot. Geef een vloeiende tekst terug voor snellezen. ${SUMMARY_RULES} ${SUMMARY_LANGUAGE_RULE}`;

export function summaryWordCount(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function summaryWordBudget(text) {
  const words = summaryWordCount(String(text ?? '').slice(0, SUMMARY_CHAR_LIMIT));
  if (!words) return 0;
  const third = Math.max(1, Math.floor(words / 3));
  return Math.min(SUMMARY_MAX_WORDS, words, third);
}

export function buildSummaryPrompt(text) {
  const clipped = String(text ?? '').slice(0, SUMMARY_CHAR_LIMIT);
  const budget = summaryWordBudget(clipped);
  const budgetLabel = budget === 1 ? '1 woord' : `${budget} woorden`;
  return `Taak: Vat dit document samen voor een snellezer. Focus op kernboodschappen. ${SUMMARY_RULES} Gebruik hooguit ${budgetLabel}. ${SUMMARY_LANGUAGE_RULE} Document: ${clipped}`;
}

function stripLineMarkers(text) {
  const lines = text.split('\n');
  const numbers = lines.map((line) => {
    const match = /^\s*(\d+)[.)]\s+\S/.exec(line);
    return match ? Number(match[1]) : null;
  });
  const dropNumber = new Array(lines.length).fill(false);
  let index = 0;
  while (index < lines.length) {
    if (numbers[index] !== 1) {
      index += 1;
      continue;
    }
    let end = index;
    let expect = 1;
    while (end < lines.length && numbers[end] === expect) {
      end += 1;
      expect += 1;
    }
    if (end - index >= 2) {
      for (let cursor = index; cursor < end; cursor += 1) dropNumber[cursor] = true;
    }
    index = end > index ? end : index + 1;
  }
  return lines.map((line, cursor) => {
    let next = stripBulletMarker(line.replace(/^#{1,6}\s*/, ''));
    if (dropNumber[cursor]) next = next.replace(/^\s*\d+[.)]\s+/, '');
    return next;
  }).join('\n');
}

function stripBulletMarker(line) {
  const match = /^(\s*)([-*+•])(\s+)/.exec(line);
  if (!match) return line;
  const rest = line.slice(match[0].length);
  if (match[2] === '-' && /^\d/.test(rest)) return line;
  return rest;
}

function stripPairedBold(text) {
  return text.replace(
    /(?<=^|[\s\p{P}])\*\*(?!\s)((?:(?!\*\*).)+?)(?<!\s)\*\*(?=[\s\p{P}]|$)/gu,
    (match, inner, offset, source) => (offset > 0 && source[offset - 1] === '/' ? match : inner),
  );
}

export function stripSummaryMarkdown(text) {
  return stripLineMarkers(stripPairedBold(String(text ?? '')));
}

export const SUMMARY_TIMEOUT_MS = 60_000;
export const SUMMARY_UNAVAILABLE = 'Summaries are temporarily unavailable';

export async function summarizeWithOpenRouter(text, apiKey = process.env.OPENROUTER_API_KEY, options = {}) {
  if (!apiKey) {
    const err = new Error('summaries_unavailable');
    err.status = 503;
    err.public = true;
    throw err;
  }
  const timeoutMs = options.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await (options.fetch || fetch)(OPENROUTER_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'HTTP-Referer': 'https://speedreader.nl',
        'X-Title': 'Speedreader',
      },
      body: JSON.stringify({
        model: summaryModel(),
        max_tokens: 2000,
        messages: [
          { role: 'system', content: SUMMARY_SYSTEM },
          { role: 'user', content: buildSummaryPrompt(text) },
        ],
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(`openrouter_${res.status}`);
      err.status = 502;
      err.upstreamStatus = res.status;
      const upstreamCode = data?.error?.code;
      if (typeof upstreamCode === 'number' && Number.isInteger(upstreamCode)) err.upstreamCode = upstreamCode;
      throw err;
    }
    const response = { text: data?.choices?.[0]?.message?.content || '' };
    const summary = stripSummaryMarkdown(response.text || '');
    if (!summary.trim()) {
      const err = new Error('empty_summary');
      err.status = 502;
      err.public = true;
      throw err;
    }
    return summary;
  } catch (err) {
    if (controller.signal.aborted) {
      const timeoutErr = new Error('summary_timeout');
      timeoutErr.status = 504;
      timeoutErr.public = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener('abort', onParentAbort);
  }
}

/** @deprecated name kept for older imports */
export const summarizeWithGemini = summarizeWithOpenRouter;
