import { describe, expect, it } from 'vitest'
import { addLine, cartBody, discountBody, emptyCart, overShort, removeLine, tally, updateLine } from './data'

describe('the POS cart', () => {
  it('adds, counts up the same item, updates and removes lines', () => {
    let c = addLine(emptyCart(), { type: 'service', refId: 's1', name: 'Cut' })
    c = addLine(c, { type: 'service', refId: 's1', name: 'Cut' })
    expect(c.lines).toHaveLength(1)
    expect(c.lines[0]!.qty).toBe(2)
    // Once it has its own stylist, the next one is a new line.
    c = updateLine(c, c.lines[0]!.key, { staffId: 'st1' })
    c = addLine(c, { type: 'service', refId: 's1', name: 'Cut' })
    expect(c.lines.map((l) => [l.qty, l.staffId])).toEqual([
      [2, 'st1'],
      [1, null],
    ])
    c = updateLine(c, c.lines[1]!.key, { qty: 0 })
    expect(c.lines[1]!.qty).toBe(1)
    c = updateLine(c, c.lines[1]!.key, { qty: 5000 })
    expect(c.lines[1]!.qty).toBe(999)
    c = removeLine(c, c.lines[0]!.key)
    expect(c.lines).toHaveLength(1)
  })

  it('sends only finished discounts and a real tip', () => {
    expect(discountBody({ type: 'percent', value: '12.5' })).toEqual({ type: 'percent', value: '12.5' })
    expect(discountBody({ type: 'percent', value: '101' })).toBeNull()
    expect(discountBody({ type: 'percent', value: '' })).toBeNull()
    expect(discountBody({ type: 'fixed', amount: '5.555' })).toBeNull()
    expect(discountBody({ type: 'fixed', amount: '0' })).toBeNull()
    const c = { ...addLine(emptyCart(), { type: 'product', refId: 'p1', name: 'Wax' }), tip: '2.5', cartDiscount: { type: 'fixed' as const, amount: '1' } }
    expect(cartBody(c, 'b1')).toEqual({
      branchId: 'b1',
      clientId: null,
      appointmentId: null,
      items: [{ type: 'product', refId: 'p1', qty: 1, staffId: null, discount: null }],
      cartDiscount: { type: 'fixed', amount: '1' },
      tip: '2.5',
    })
    expect(cartBody({ ...c, tip: 'abc' })).not.toHaveProperty('tip')
  })

  it('tallies split payments: what is left, cash change, and card over the amount due', () => {
    expect(tally('565.00', [{ method: 'card', amount: '300' }])).toMatchObject({ paid: '300.00', left: '265.00', change: '0.00', complete: false })
    expect(tally('565.00', [{ method: 'card', amount: '300' }, { method: 'cash', amount: '300' }])).toMatchObject({ left: '0.00', change: '35.00', complete: true, tooMuchNonCash: false })
    expect(tally('565.00', [{ method: 'card', amount: '600' }])).toMatchObject({ tooMuchNonCash: true })
    expect(tally('0.10', [{ method: 'cash', amount: '0.1' }, { method: 'cash', amount: 'x' }])).toMatchObject({ change: '0.00', complete: true })
  })
})

import { refundBody, saleQuery } from './data'

describe('sales history helpers', () => {
  it('builds the list query from what is set', () => {
    expect(saleQuery({ q: ' mira ', status: '', from: '', to: '' })).toBe('?limit=25&q=mira')
    expect(saleQuery({ q: '', status: 'paid', from: '2026-12-01', to: '2026-12-07' }, 'abc')).toBe('?limit=25&status=paid&from=2026-12-01&to=2026-12-07&before=abc')
  })
  it('a refund of everything sends no lines; a refund of lines sends only those picked', () => {
    expect(refundBody('all', { a: 1 }, { tip: true, restock: true, reason: ' Unhappy ' })).toEqual({ reason: 'Unhappy', restock: true })
    expect(refundBody('lines', { a: 2, b: 0 }, { tip: false, restock: false, reason: 'x' })).toEqual({ items: [{ itemId: 'a', qty: 2 }], tip: false, restock: false, reason: 'x' })
  })
})

describe('overShort', () => {
  it('counted minus expected in cents: over is +, short is −; nothing until the count is an amount', () => {
    expect(overShort('675.50', '675.50')).toBe(0)
    expect(overShort('700', '675.50')).toBe(2450)
    expect(overShort('0.29', '0.30')).toBe(-1)
    expect(overShort('', '10.00')).toBeNull()
    expect(overShort('12.345', '10.00')).toBeNull()
    expect(overShort('-5', '10.00')).toBeNull()
  })
})
