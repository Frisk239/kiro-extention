/**
 * Character -> token ESTIMATION.
 *
 * Kiro does not persist real token counts anywhere on disk. It computes them
 * (see model-response-metrics in kiro.kiro-agent) but only forwards them to
 * remote telemetry -- they never reach ~/.kiro. So every token number produced
 * by this module is an ESTIMATE derived from character counts, and must be
 * labelled as such wherever it is displayed.
 *
 * Two buckets, because BPE tokenizers behave very differently on CJK vs
 * latin/code text:
 *   - CJK (Han / Hiragana / Katakana / Hangul + fullwidth punctuation)
 *   - everything else (latin prose, code, JSON, whitespace)
 */

export const DEFAULT_CHARS_PER_TOKEN = {
  cjk: 1.5,
  other: 3.8,
};

const CJK_RE =
  /[\u3000-\u303F\u3040-\u30FF\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\uAC00-\uD7AF]/;

/** Count CJK vs other characters in a string. */
export function classifyChars(s) {
  let cjk = 0;
  for (const ch of s) {
    if (CJK_RE.test(ch)) cjk++;
  }
  return { cjk, other: [...s].length - cjk };
}

/**
 * Estimate tokens for a string.
 * Returns { tokens, cjkChars, otherChars, chars }.
 */
export function estimateTokens(s, ratios = DEFAULT_CHARS_PER_TOKEN) {
  if (!s) return { tokens: 0, cjkChars: 0, otherChars: 0, chars: 0 };
  const { cjk, other } = classifyChars(s);
  return {
    tokens: cjk / ratios.cjk + other / ratios.other,
    cjkChars: cjk,
    otherChars: other,
    chars: cjk + other,
  };
}

/**
 * Estimate tokens from already-bucketed character counts (cheap, for aggregation).
 */
export function tokensFromCounts(cjkChars, otherChars, ratios = DEFAULT_CHARS_PER_TOKEN) {
  return cjkChars / ratios.cjk + otherChars / ratios.other;
}

/**
 * Blended chars-per-token actually observed in a corpus, useful for showing the
 * user what ratio their own text implies.
 */
export function blendedRatio(cjkChars, otherChars, ratios = DEFAULT_CHARS_PER_TOKEN) {
  const total = cjkChars + otherChars;
  if (!total) return null;
  return total / tokensFromCounts(cjkChars, otherChars, ratios);
}
