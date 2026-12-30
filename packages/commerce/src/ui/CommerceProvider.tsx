'use client'

import { EcommerceProvider, useEcommerce } from '@payloadcms/plugin-ecommerce/client/react'
import { CART_KEY, claimGuestCart, SECRET_KEY, storedGuestCart } from './guestCart'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode, type ComponentProps } from 'react'

const currenciesConfig = { defaultCurrency: 'EUR', supportedCurrencies: [{ code: 'EUR', decimals: 2, label: 'Euro', symbol: '€' }] }
const paymentMethods = [{ name: 'stripe-checkout', label: 'Stripe', initiatePayment: true, confirmOrder: true }]
const api: NonNullable<ComponentProps<typeof EcommerceProvider>['api']> = {
  cartsFetchQuery: {
    depth: 2,
    select: { items: true, subtotal: true, purchasedAt: true },
    populate: { products: { title: true, slug: true, gallery: true, commerce: true, priceInEUR: true } },
  },
}

const SessionContext = createContext({ ready: false, guest: false, restore: async () => {}, logout: () => {} })
export const useCommerceSession = () => useContext(SessionContext)

/**
 * Member carts live in Payload's active-cart join, never in a browser cart ID. A guest's cart is remembered in the browser
 * (ID and secret) until they buy or sign in. `guestCheckout` must match the plugin option (default true).
 */
export function CommerceProvider({ children, userID, guestCheckout = true }: { children: ReactNode; userID: string | number | null; guestCheckout?: boolean }) {
  const guest = userID === null && guestCheckout
  return <EcommerceProvider key={userID ?? 'guest'} currenciesConfig={currenciesConfig} paymentMethods={paymentMethods} api={api} syncLocalStorage={guest}>
    <MemberSession userID={userID} guest={guest}>{children}</MemberSession>
  </EcommerceProvider>
}

function MemberSession({ children, userID, guest }: { children: ReactNode; userID: string | number | null; guest: boolean }) {
  const { onLogin, onLogout, cart } = useEcommerce()
  const [ready, setReady] = useState(false)
  const callbacks = useRef({ onLogin, onLogout })
  callbacks.current = { onLogin, onLogout }
  const pending = useRef<Promise<void> | null>(null)
  const restore = useCallback(() => {
    if (guest) return Promise.resolve() // the provider restores the guest cart from the browser itself
    if (pending.current) return pending.current
    setReady(false)
    // Clearing the session only drops provider references. It never edits a purchased cart.
    callbacks.current.onLogout()
    pending.current = (userID === null ? Promise.resolve() : claimGuestCart(window.localStorage).catch(() => {}).then(() => callbacks.current.onLogin()))
      .finally(() => { pending.current = null; setReady(true) })
    return pending.current
  }, [userID, guest])

  useEffect(() => {
    // Remove the cookie left by the pre-provider storefront.
    document.cookie = 'site-cart=; path=/; max-age=0; samesite=lax'
    void restore().catch(() => {})
    const focus = () => { void restore().catch(() => {}) }
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [restore])

  // A guest is ready once the stored cart has arrived (or there is none): adding before that would start a second cart.
  const cartID = cart?.id
  useEffect(() => {
    if (!guest) return
    const done = () => Boolean(cartID) || !storedGuestCart(window.localStorage)
    if (done()) { setReady(true); return }
    const started = Date.now()
    let checked = false
    const timer = window.setInterval(() => {
      if (done()) { window.clearInterval(timer); setReady(true); return }
      if (checked || Date.now() - started < 1500) return
      checked = true
      // Forget the stored cart only when the server says it is gone. A slow one is waited for: adding now would replace it.
      const stored = storedGuestCart(window.localStorage)!
      void fetch(`/api/carts/${stored.id}?depth=0&secret=${encodeURIComponent(stored.secret)}`).then((res) => {
        if (res.status !== 404 && res.status !== 403) return
        window.clearInterval(timer)
        callbacks.current.onLogout()
        window.localStorage.removeItem(CART_KEY)
        window.localStorage.removeItem(SECRET_KEY)
        setReady(true)
      }).catch(() => {})
    }, 100)
    return () => window.clearInterval(timer)
  }, [guest, cartID])

  useEffect(() => {
    if (!cart?.purchasedAt) return
    if (guest) callbacks.current.onLogout() // forget the bought cart, the next one starts empty
    else void restore().catch(() => {})
  }, [cart?.purchasedAt, restore, guest])

  return <SessionContext value={{ ready, guest, restore, logout: onLogout }}>{children}</SessionContext>
}
