import { describe, expect, it } from 'vitest'
import type { FxRate } from '../../shared/types'
import { DecimalParseError } from '../../src/components/ShiftBar'
import {
  parseMoneyInput,
  saleErrorKey,
  validateCheckout,
  type ValidateCheckoutInput,
} from '../../src/lib/checkout'

const tlRate = (unitsPerUsd: string): FxRate => ({
  id: 1,
  currency: 'TL',
  effectiveDate: '2026-12-09',
  unitsPerUsd,
})

/** A fully valid cash-USD ticket; each case overrides one field. */
function validInput(overrides: Partial<ValidateCheckoutInput> = {}): ValidateCheckoutInput {
  return {
    cartEmpty: false,
    shiftOpen: true,
    currency: 'USD',
    ratePresent: true,
    discountMinor: 0,
    tenderedMinor: null,
    method: 'cash',
    shamcashNo: '',
    totalDueMinor: 6000,
    ...overrides,
  }
}

describe('parseMoneyInput', () => {
  it("'' (and blank text) parses to 0", () => {
    expect(parseMoneyInput('', 'USD')).toBe(0)
    expect(parseMoneyInput('   ', 'TL')).toBe(0)
    expect(parseMoneyInput('', 'SYP')).toBe(0)
  })

  it("'12.5' USD -> 1250 minor", () => {
    expect(parseMoneyInput('12.5', 'USD')).toBe(1250)
    expect(parseMoneyInput('12', 'USD')).toBe(1200)
    expect(parseMoneyInput('0.07', 'USD')).toBe(7)
  })

  it("SYP '100.5' throws with reason 'digits' (0 minor digits)", () => {
    expect(() => parseMoneyInput('100.5', 'SYP')).toThrow(DecimalParseError)
    try {
      parseMoneyInput('100.5', 'SYP')
    } catch (error) {
      expect((error as DecimalParseError).reason).toBe('digits')
    }
  })

  it("TL '0.001' throws with reason 'digits' (2 minor digits)", () => {
    expect(() => parseMoneyInput('0.001', 'TL')).toThrow(DecimalParseError)
    try {
      parseMoneyInput('0.001', 'TL')
    } catch (error) {
      expect((error as DecimalParseError).reason).toBe('digits')
    }
  })

  it('propagates invalid-number failures as DecimalParseError', () => {
    for (const bad of ['abc', '-5', '1.2.3', '1,000']) {
      expect(() => parseMoneyInput(bad, 'USD')).toThrow(DecimalParseError)
    }
  })

  it('parses SYP whole pounds and TL minor units exactly', () => {
    expect(parseMoneyInput('145000', 'SYP')).toBe(145000)
    expect(parseMoneyInput('192.50', 'TL')).toBe(19250)
  })
})

describe('validateCheckout', () => {
  it('accepts a valid cash ticket (null failure)', () => {
    expect(validateCheckout(validInput())).toBeNull()
  })

  it('EMPTY_CART wins over every other failure', () => {
    expect(
      validateCheckout(validInput({ cartEmpty: true, shiftOpen: false, discountMinor: null })),
    ).toEqual({ code: 'EMPTY_CART' })
  })

  it('shiftOpen=false -> NO_OPEN_SHIFT; null (unknown) -> SHIFT_UNKNOWN (CTA disabled while loading)', () => {
    expect(validateCheckout(validInput({ shiftOpen: false }))).toEqual({ code: 'NO_OPEN_SHIFT' })
    expect(validateCheckout(validInput({ shiftOpen: null }))).toEqual({ code: 'SHIFT_UNKNOWN' })
  })

  it('no-open-shift wins over rate/discount failures', () => {
    expect(
      validateCheckout(validInput({ shiftOpen: false, currency: 'TL', ratePresent: false })),
    ).toEqual({ code: 'NO_OPEN_SHIFT' })
  })

  it('non-USD without a rate -> RATE_NOT_SET; USD ignores ratePresent', () => {
    expect(validateCheckout(validInput({ currency: 'TL', ratePresent: false }))).toEqual({
      code: 'RATE_NOT_SET',
    })
    expect(validateCheckout(validInput({ currency: 'SYP', ratePresent: false }))).toEqual({
      code: 'RATE_NOT_SET',
    })
    expect(validateCheckout(validInput({ currency: 'USD', ratePresent: false }))).toBeNull()
  })

  it('rate failure wins over an unparsable discount', () => {
    expect(
      validateCheckout(
        validInput({ currency: 'TL', ratePresent: false, discountMinor: null }),
      ),
    ).toEqual({ code: 'RATE_NOT_SET' })
  })

  it('unparsable discount (null) -> INVALID_DISCOUNT; so do negative/non-integer values', () => {
    expect(validateCheckout(validInput({ discountMinor: null }))).toEqual({
      code: 'INVALID_DISCOUNT',
    })
    expect(validateCheckout(validInput({ discountMinor: -1 }))).toEqual({
      code: 'INVALID_DISCOUNT',
    })
    expect(validateCheckout(validInput({ discountMinor: 1.5 }))).toEqual({
      code: 'INVALID_DISCOUNT',
    })
  })

  it('discount above the converted subtotal -> DISCOUNT_EXCEEDS_SUBTOTAL (converted provided)', () => {
    expect(
      validateCheckout(validInput({ discountMinor: 6001, convertedSubtotalMinor: 6000 })),
    ).toEqual({ code: 'DISCOUNT_EXCEEDS_SUBTOTAL' })
    // Exactly the converted subtotal is allowed (due 0, cash).
    expect(
      validateCheckout(
        validInput({ discountMinor: 6000, convertedSubtotalMinor: 6000, totalDueMinor: 0 }),
      ),
    ).toBeNull()
  })

  it('discount above the converted subtotal -> DISCOUNT_EXCEEDS_SUBTOTAL (via previewTotals)', () => {
    const rate = tlRate('38.50')
    expect(
      validateCheckout(
        validInput({
          currency: 'TL',
          ratePresent: true,
          discountMinor: 231001,
          totalDueMinor: null,
          subtotalUsdCents: 6000,
          rate,
        }),
      ),
    ).toEqual({ code: 'DISCOUNT_EXCEEDS_SUBTOTAL' })
    // TL vector: discount 19250 on 6000c at 38.50 -> due 211750, valid.
    expect(
      validateCheckout(
        validInput({
          currency: 'TL',
          ratePresent: true,
          discountMinor: 19250,
          totalDueMinor: 211750,
          subtotalUsdCents: 6000,
          rate,
        }),
      ),
    ).toBeNull()
  })

  it('discount-exceeds wins over a missing ShamCash number', () => {
    expect(
      validateCheckout(
        validInput({
          method: 'shamcash',
          discountMinor: 6001,
          convertedSubtotalMinor: 6000,
        }),
      ),
    ).toEqual({ code: 'DISCOUNT_EXCEEDS_SUBTOTAL' })
  })

  it('ShamCash without a receipt number -> SHAMCASH_NO_REQUIRED (blank counts as missing)', () => {
    expect(validateCheckout(validInput({ method: 'shamcash', shamcashNo: '' }))).toEqual({
      code: 'SHAMCASH_NO_REQUIRED',
    })
    expect(validateCheckout(validInput({ method: 'shamcash', shamcashNo: '   ' }))).toEqual({
      code: 'SHAMCASH_NO_REQUIRED',
    })
    expect(validateCheckout(validInput({ method: 'shamcash', shamcashNo: '00123' }))).toBeNull()
    // Cash never needs a ShamCash number.
    expect(validateCheckout(validInput({ method: 'cash', shamcashNo: '' }))).toBeNull()
  })

  it('cash tendered below the due -> INSUFFICIENT_TENDER; equal/above is fine', () => {
    expect(validateCheckout(validInput({ tenderedMinor: 5999 }))).toEqual({
      code: 'INSUFFICIENT_TENDER',
    })
    expect(validateCheckout(validInput({ tenderedMinor: 6000 }))).toBeNull()
    expect(validateCheckout(validInput({ tenderedMinor: 7000 }))).toBeNull()
  })

  it('no tender entered (null) or no previewable due (null) never blocks as insufficient tender', () => {
    expect(validateCheckout(validInput({ tenderedMinor: null }))).toBeNull()
    expect(validateCheckout(validInput({ tenderedMinor: 0, totalDueMinor: null }))).toBeNull()
  })

  it('ShamCash ignores the tendered amount entirely', () => {
    expect(
      validateCheckout(
        validInput({ method: 'shamcash', shamcashNo: '00123', tenderedMinor: 1 }),
      ),
    ).toBeNull()
  })

  it('first-failure order: shift > rate > discount > shamcash > tender', () => {
    expect(
      validateCheckout(validInput({ method: 'shamcash', discountMinor: null })),
    ).toEqual({ code: 'INVALID_DISCOUNT' })
    expect(
      validateCheckout(
        validInput({ method: 'cash', tenderedMinor: 1, shamcashNo: '' }),
      ),
    ).toEqual({ code: 'INSUFFICIENT_TENDER' })
  })
})

describe('saleErrorKey', () => {
  it('maps every Task 11 server code to its checkout.* suffix', () => {
    expect(saleErrorKey('NO_OPEN_SHIFT')).toBe('errNoOpenShift')
    expect(saleErrorKey('RATE_NOT_SET')).toBe('errRateNotSet')
    expect(saleErrorKey('INSUFFICIENT_STOCK')).toBe('errInsufficientStock')
    expect(saleErrorKey('DISCOUNT_EXCEEDS_SUBTOTAL')).toBe('errDiscountExceeds')
    expect(saleErrorKey('INSUFFICIENT_TENDER')).toBe('errInsufficientTender')
    expect(saleErrorKey('ZERO_TOTAL_SHAMCASH')).toBe('errZeroTotalShamcash')
    expect(saleErrorKey('SHAMCASH_NO_REQUIRED')).toBe('errShamcashRequired')
    expect(saleErrorKey('DUPLICATE_SHAMCASH')).toBe('errDuplicateShamcash')
    expect(saleErrorKey('PRODUCT_NOT_FOUND')).toBe('errProductNotFound')
  })

  it('maps client/envelope codes', () => {
    expect(saleErrorKey('VALIDATION_ERROR')).toBe('errValidation')
    expect(saleErrorKey('NETWORK_ERROR')).toBe('errNetwork')
    expect(saleErrorKey('HTTP_ERROR')).toBe('errGeneric')
    expect(saleErrorKey('EMPTY_CART')).toBe('errEmptyCart')
  })

  it('falls back to errGeneric for unknown codes', () => {
    expect(saleErrorKey('SOMETHING_ELSE')).toBe('errGeneric')
    expect(saleErrorKey('')).toBe('errGeneric')
    expect(saleErrorKey('INTERNAL_ERROR')).toBe('errGeneric')
  })
})
