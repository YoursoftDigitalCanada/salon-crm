import { describe, expect, it } from 'vitest'
import { inventoryRoute, zodPaths } from './data'

const id = '0b6f4c1e-3f1a-4d7e-9a2b-5c8d7e6f1a2b'

describe('inventoryRoute', () => {
  it('reads the page and id from the path after /inventory', () => {
    expect(inventoryRoute(undefined)).toEqual({ page: 'products' })
    expect(inventoryRoute('')).toEqual({ page: 'products' })
    expect(inventoryRoute(id)).toEqual({ page: 'product', id })
    expect(inventoryRoute('orders')).toEqual({ page: 'orders' })
    expect(inventoryRoute(`orders/${id}`)).toEqual({ page: 'order', id })
    expect(inventoryRoute('orders/nope')).toEqual({ page: 'orders' })
    expect(inventoryRoute('suppliers')).toEqual({ page: 'suppliers' })
    expect(inventoryRoute('counts')).toEqual({ page: 'counts' })
    expect(inventoryRoute(`counts/${id}`)).toEqual({ page: 'count', id })
    expect(inventoryRoute('anything')).toEqual({ page: 'products' })
  })
})

describe('zodPaths', () => {
  it('keys errors by their whole path, the first one of each', () => {
    expect(
      zodPaths([
        { path: ['items', 1, 'qty'], message: 'More than 0' },
        { path: ['items', 1, 'qty'], message: 'Too large' },
        { path: ['supplierId'], message: 'Pick a supplier' },
        { path: [], message: 'Nothing to change' },
      ]),
    ).toEqual({ 'items.1.qty': 'More than 0', supplierId: 'Pick a supplier' })
  })
})
