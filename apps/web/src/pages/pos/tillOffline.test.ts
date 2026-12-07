import { describe, expect, it } from 'vitest'
import { addLine, type Cart, emptyCart, updateLine } from './data'
import { offlineQuote, offlineSaleBody, type PriceBook } from './tillOffline'

const hst = { components: [{ code: 'HST', name: 'HST', rate: '13' }], inclusive: false }
const book: PriceBook = {
  at: '2026-12-07T10:00:00.000Z',
  currency: 'CAD',
  india: false,
  branch: { id: 'b1', name: 'Main', region: 'ON' },
  services: [{ id: 'cut', name: 'Cut', price: '500.00', staffPrices: { bela: '650.00' }, ...hst }],
  products: [{ id: 'sh', name: 'Shampoo', price: '24.00', sku: null, barcode: '400111', ...hst }],
  staff: [
    { id: 'asha', name: 'Asha' },
    { id: 'bela', name: 'Bela' },
  ],
}

describe('the offline till works the money out as the server does', () => {
  it('menu prices, a stylist’s own price, tax, discounts and a tip', () => {
    let c: Cart = addLine(addLine(addLine(emptyCart(), { type: 'service', refId: 'cut', name: 'Cut' }), { type: 'product', refId: 'sh', name: 'Shampoo' }), { type: 'product', refId: 'sh', name: 'Shampoo' })
    let q = offlineQuote(book, c)!
    expect([q.subtotal, q.taxTotal, q.total, q.due]).toEqual(['548.00', '71.24', '619.24', '619.24'])
    expect(q.items.map((i) => [i.name, i.qty, i.unitPrice, i.taxRate])).toEqual([
      ['Cut', 1, '500.00', '13'],
      ['Shampoo', 2, '24.00', '13'],
    ])
    c = updateLine(c, c.lines[0]!.key, { staffId: 'bela', discount: { type: 'percent', value: '10' } })
    c = { ...c, cartDiscount: { type: 'fixed', amount: '10' }, tip: '5' }
    q = offlineQuote(book, c)!
    // Bela's cut 650 less 10 % = 585; with the shampoos 633, less 10 = 623; HST 80.99; tip 5.
    expect([q.subtotal, q.discountTotal, q.taxTotal, q.tipTotal, q.total]).toEqual(['698.00', '75.00', '80.99', '5.00', '708.99'])
  })

  it('nothing it can’t sell offline; the body carries the prices it showed', () => {
    expect(offlineQuote(book, addLine(emptyCart(), { type: 'service', refId: 'gone', name: 'Gone' }))).toBeNull()
    expect(offlineQuote(book, addLine(emptyCart(), { type: 'membership', refId: 'm', name: 'Gold' }))).toBeNull()
    const c = updateLine(addLine(emptyCart(), { type: 'service', refId: 'cut', name: 'Cut' }), 'x', {})
    const withStylist = updateLine(c, c.lines[0]!.key, { staffId: 'bela' })
    expect(offlineSaleBody(book, { ...withStylist, clientId: 'someone', coupon: 'SAVE' }, [{ method: 'cash', amount: ' 800 ' }])).toEqual({
      branchId: 'b1',
      items: [{ type: 'service', refId: 'cut', qty: 1, staffId: 'bela', discount: null, unitPrice: '650.00' }],
      cartDiscount: null,
      payments: [{ method: 'cash', amount: '800' }],
    })
  })
})
