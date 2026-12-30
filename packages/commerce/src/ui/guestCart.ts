/** The guest's cart as Payload's provider keeps it in the browser, and how a sign-in takes it over. */
export const CART_KEY = 'cart'
export const SECRET_KEY = `${CART_KEY}_secret`

type Store = Pick<Storage, 'getItem' | 'removeItem'>

export const storedGuestCart = (store: Store): { id: string; secret: string } | null => {
  const id = store.getItem(CART_KEY)
  const secret = store.getItem(SECRET_KEY)
  return id && secret ? { id, secret } : null
}

/**
 * After a sign-in: the guest cart becomes the member's cart, or is merged into the cart the account already has
 * (nothing is overwritten). The browser forgets it only when the server took it, so a failure is retried later.
 */
export async function claimGuestCart(store: Store, request: typeof fetch = fetch): Promise<'none' | 'claimed' | 'merged' | 'kept'> {
  const guest = storedGuestCart(store)
  if (!guest) return 'none'
  const forget = () => { store.removeItem(CART_KEY); store.removeItem(SECRET_KEY) }
  const json = { 'content-type': 'application/json' }
  const me = await request('/api/users/me?depth=0', { credentials: 'include' })
  const user = me.ok ? ((await me.json()) as { user?: { id: number | string; cart?: { docs?: (number | string | { id: number | string })[] } } | null }).user : null
  if (!user) return 'kept'
  const first = user.cart?.docs?.[0]
  const own = first && typeof first === 'object' ? first.id : first
  const merge = own !== undefined && String(own) !== guest.id
  const res = merge
    ? await request(`/api/carts/${own}/merge`, { method: 'POST', credentials: 'include', headers: json, body: JSON.stringify({ sourceCartID: guest.id, sourceSecret: guest.secret }) })
    : await request(`/api/carts/${guest.id}?secret=${encodeURIComponent(guest.secret)}`, { method: 'PATCH', credentials: 'include', headers: json, body: JSON.stringify({ customer: user.id }) })
  if (!res.ok && res.status !== 404) return 'kept'
  forget()
  return res.ok ? (merge ? 'merged' : 'claimed') : 'none'
}
