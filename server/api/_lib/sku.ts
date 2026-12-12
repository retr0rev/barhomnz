/**
 * Automatic product codes.
 *
 * A product created without a code gets the next `A-0001`-style code, the
 * same family the Excel opening-stock import already uses, so the two paths
 * never disagree about what an auto code looks like.
 *
 * Uniqueness is enforced twice: the sequence is derived from the highest
 * existing auto code, and the insert retries with the next candidate if a
 * concurrent create took it first (the SKU unique index is the backstop).
 */

export const AUTO_SKU_PREFIX = 'A-';

/** `7` → `A-0007` (grows past 9999 without truncating). */
export function formatAutoSku(sequence: number): string {
  return `${AUTO_SKU_PREFIX}${String(sequence).padStart(4, '0')}`;
}

/** `A-0007` → 7; anything else → null. */
export function parseAutoSku(sku: string): number | null {
  const match = /^A-(\d+)$/.exec(sku.trim());
  return match ? Number(match[1]) : null;
}

/**
 * Highest auto-code sequence currently used. Non-numeric `A-…` codes are
 * ignored by the CAST, so only `A-<digits>` participates.
 */
export async function highestAutoSku(db: DatabaseHandle): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(MAX(CAST(SUBSTR(sku, 3) AS INTEGER)), 0) AS max_seq
         FROM products
        WHERE sku GLOB 'A-[0-9]*'`,
    )
    .first<{ max_seq: number }>();
  const value = Number(row?.max_seq ?? 0);
  return Number.isFinite(value) ? value : 0;
}

/**
 * Next unused auto code. Walks forward from the highest existing sequence,
 * skipping anything already taken (manual codes can collide with the shape).
 */
export async function nextAutoSku(db: DatabaseHandle): Promise<string> {
  let sequence = await highestAutoSku(db);
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    sequence += 1;
    const candidate = formatAutoSku(sequence);
    const taken = await db
      .prepare('SELECT 1 AS taken FROM products WHERE sku = ? COLLATE NOCASE')
      .bind(candidate)
      .first<{ taken: number }>();
    if (!taken) return candidate;
  }
  throw new Error('Could not allocate an automatic product code');
}
