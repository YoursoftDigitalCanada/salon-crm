import { describe, expect, it } from 'vitest'
import { addLine, cartBody, discountBody, emptyCart, removeLine, tally, updateLine } from './data'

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
