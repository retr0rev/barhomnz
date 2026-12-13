import { describe, expect, it } from 'vitest'
import { ApiRequestError } from '../../src/lib/api'
import { DecimalParseError } from '../../src/components/ShiftBar'
import {
  isAmbiguousSaleError,
  parseMoneyInput,
  saleErrorKey,
  validateCheckout,
  type ValidateCheckoutInput,
} from '../../src/lib/checkout'

/** A fully valid cash-USD ticket; each case overrides one field. */
function validInput(overrides: Partial<ValidateCheckoutInput> = {}): ValidateCheckoutInput {
  return {
    cartEmpty: false,
    shiftOpen: true,
    currency: 'USD',
    ratePresent: true,
    priceError: null,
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
      validateCheckout(validInput({ cartEmpty: true, shiftOpen: false, priceError: 'PRICE_REQUIRED' })),
    ).toEqual({ code: 'EMPTY_CART' })
  })

  it('shiftOpen=false -> NO_OPEN_SHIFT; null (unknown) -> SHIFT_UNKNOWN (CTA disabled while loading)', () => {
    expect(validateCheckout(validInput({ shiftOpen: false }))).toEqual({ code: 'NO_OPEN_SHIFT' })
    expect(validateCheckout(validInput({ shiftOpen: null }))).toEqual({ code: 'SHIFT_UNKNOWN' })
  })

  it('no-open-shift wins over rate/price failures', () => {
    expect(
      validateCheckout(
        validInput({
          shiftOpen: false,
          currency: 'TL',
          ratePresent: false,
          priceError: 'PRICE_REQUIRED',
        }),
      ),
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

  it('rate failure wins over an unpriced line', () => {
    expect(
      validateCheckout(
        validInput({ currency: 'TL', ratePresent: false, priceError: 'PRICE_REQUIRED' }),
      ),
    ).toEqual({ code: 'RATE_NOT_SET' })
  })

  it('unpriced line -> PRICE_REQUIRED; at/below cost -> PRICE_NOT_ABOVE_COST', () => {
    expect(validateCheckout(validInput({ priceError: 'PRICE_REQUIRED' }))).toEqual({
      code: 'PRICE_REQUIRED',
    })
    expect(validateCheckout(validInput({ priceError: 'PRICE_NOT_ABOVE_COST' }))).toEqual({
      code: 'PRICE_NOT_ABOVE_COST',
    })
  })

  it('price failure wins over a missing ShamCash number', () => {
    expect(
      validateCheckout(
        validInput({ method: 'shamcash', priceError: 'PRICE_NOT_ABOVE_COST' }),
      ),
    ).toEqual({ code: 'PRICE_NOT_ABOVE_COST' })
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

  it('first-failure order: shift > rate > price > shamcash > tender', () => {
    expect(
      validateCheckout(validInput({ method: 'shamcash', priceError: 'PRICE_REQUIRED' })),
    ).toEqual({ code: 'PRICE_REQUIRED' })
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
    expect(saleErrorKey('PRICE_REQUIRED')).toBe('errPriceRequired')
    expect(saleErrorKey('PRICE_NOT_ABOVE_COST')).toBe('errPriceNotAboveCost')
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

describe('isAmbiguousSaleError', () => {
  it('treats a transport failure (status 0) as ambiguous', () => {
    expect(isAmbiguousSaleError(new ApiRequestError('NETWORK_ERROR', 0, 'offline'))).toBe(true)
  })

  it('treats any 5xx as ambiguous (the batch may have committed)', () => {
    expect(isAmbiguousSaleError(new ApiRequestError('HTTP_ERROR', 500, 'boom'))).toBe(true)
    expect(isAmbiguousSaleError(new ApiRequestError('INTERNAL_ERROR', 503, 'down'))).toBe(true)
    expect(isAmbiguousSaleError(new ApiRequestError('HTTP_ERROR', 599, 'edge'))).toBe(true)
  })

  it('treats every 4xx as definitive (nothing was posted)', () => {
    expect(isAmbiguousSaleError(new ApiRequestError('VALIDATION_ERROR', 400, 'bad'))).toBe(false)
    expect(isAmbiguousSaleError(new ApiRequestError('NO_OPEN_SHIFT', 422, 'closed'))).toBe(false)
    expect(isAmbiguousSaleError(new ApiRequestError('DUPLICATE_SHAMCASH', 409, 'dup'))).toBe(false)
    expect(isAmbiguousSaleError(new ApiRequestError('SALE_NOT_FOUND', 404, 'gone'))).toBe(false)
  })

  it('treats a non-API throw as ambiguous (unknown transport)', () => {
    expect(isAmbiguousSaleError(new Error('boom'))).toBe(true)
    expect(isAmbiguousSaleError('offline')).toBe(true)
    expect(isAmbiguousSaleError(undefined)).toBe(true)
  })
})
