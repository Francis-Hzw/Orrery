import { createHash } from "node:crypto"

/**
 * Token estimation.
 *
 * This is an estimate, deliberately: it decides *eligibility* (is this body big
 * enough to be worth a round trip to get back), and it is what the context panel
 * reports as an estimate. Nothing in this harness records the model's own
 * `usage_metadata.input_tokens`, so there is no authoritative number to compare
 * against yet - which is exactly why a threshold tuned on this estimate must
 * never be quoted in the model's units.
 *
 * chars/4 badly undercounts CJK, which this project's own text is full of, so
 * CJK ranges are counted as one token each and everything else by length.
 */

const CJK = /[㐀-䶿一-鿿぀-ヿ가-힯豈-﫿]/g

export function estimateTokens(text: string): number {
  let cjk = 0
  for (const match of text.matchAll(CJK)) {
    // matchAll yields one entry per character because the class has no
    // quantifier, so counting matches counts characters.
    cjk += match[0].length
  }

  const rest = text.length - cjk
  return cjk + Math.ceil(rest / 4)
}

/** A short, stable fingerprint so a re-read of unchanged content is recognisable. */
export function contentHash(text: string): string {
  // Not cryptographic - it only has to distinguish "same file content" from
  // "file changed since I last looked", which a truncated digest does fine.
  return createHash("sha256").update(text).digest("hex").slice(0, 16)
}
