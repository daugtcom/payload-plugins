import { describe, expect, it, vi } from 'vitest'
import { claimGuestCart } from '../src/ui/guestCart'

const store = (values: Record<string, string>) => ({ getItem: (k: string) => values[k] ?? null, removeItem: (k: string) => { delete values[k] }, values })
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('claimGuestCart', () => {
  it('does nothing without a stored guest cart', async () => {
    const request = vi.fn()
    expect(await claimGuestCart(store({}), request)).toBe('none')
    expect(request).not.toHaveBeenCalled()
  })

  it('merges into the account cart, otherwise takes the guest cart over', async () => {
    const withCart = store({ cart: '7', cart_secret: 's' })
    const merge = vi.fn().mockResolvedValueOnce(reply({ user: { id: 1, cart: { docs: [3] } } })).mockResolvedValueOnce(reply({ success: true }))
    expect(await claimGuestCart(withCart, merge)).toBe('merged')
    expect(merge.mock.calls[1]![0]).toBe('/api/carts/3/merge')
    expect(withCart.values).toEqual({})

    const without = store({ cart: '7', cart_secret: 's' })
    const take = vi.fn().mockResolvedValueOnce(reply({ user: { id: 1, cart: { docs: [] } } })).mockResolvedValueOnce(reply({ doc: {} }))
    expect(await claimGuestCart(without, take)).toBe('claimed')
    expect(take.mock.calls[1]![0]).toBe('/api/carts/7?secret=s')
  })

  it('keeps the cart for later when the server fails, and forgets one that is gone', async () => {
    const failing = store({ cart: '7', cart_secret: 's' })
    expect(await claimGuestCart(failing, vi.fn().mockResolvedValueOnce(reply({ user: { id: 1 } })).mockResolvedValueOnce(reply({}, 500)))).toBe('kept')
    expect(failing.values).toEqual({ cart: '7', cart_secret: 's' })
    const gone = store({ cart: '7', cart_secret: 's' })
    await claimGuestCart(gone, vi.fn().mockResolvedValueOnce(reply({ user: { id: 1 } })).mockResolvedValueOnce(reply({}, 404)))
    expect(gone.values).toEqual({})
  })
})
