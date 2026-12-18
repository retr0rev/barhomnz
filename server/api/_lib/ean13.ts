/**
 * EAN-13 barcode helpers for `POST /api/products/generate-barcode`.
 *
 * Generated barcodes always use the GS1 restricted-distribution prefix `200`
 * (9 random body digits + computed check digit), so they can never collide
 * with a real retail product code.
 */

export const EAN13_PREFIX = '200';

/** Check digit of a 12-digit EAN-13 prefix (leftmost digit weight 1). */
export function ean13CheckDigit(twelveDigits: string): number {
  if (!/^\d{12}$/.test(twelveDigits)) {
    throw new TypeError('EAN-13 prefix must contain exactly 12 digits');
  }
  let sum = 0;
  for (let index = 0; index < 12; index += 1) {
    const digit = twelveDigits.charCodeAt(index) - 48;
    sum += index % 2 === 0 ? digit : digit * 3;
  }
  return (10 - (sum % 10)) % 10;
}

/** Append the computed check digit to a 12-digit body. */
export function buildEan13(twelveDigits: string): string {
  return `${twelveDigits}${ean13CheckDigit(twelveDigits)}`;
}

/** True when `code` is a 13-digit EAN-13 with a matching check digit. */
export function isValidEan13(code: string): boolean {
  if (!/^\d{13}$/.test(code)) return false;
  return ean13CheckDigit(code.slice(0, 12)) === code.charCodeAt(12) - 48;
}

/**
 * Generate one candidate EAN-13 (`200` + 9 random digits + check digit).
 * `random` is injectable for deterministic tests; the route retries when
 * the candidate already exists in `products.barcode`.
 */
export function generateEan13Candidate(random: () => number = Math.random): string {
  let body = EAN13_PREFIX;
  for (let index = 0; index < 9; index += 1) {
    const raw = Math.floor(random() * 10);
    const digit = Number.isFinite(raw) ? Math.min(9, Math.max(0, raw)) : 0;
    body += String(digit);
  }
  return buildEan13(body);
}
