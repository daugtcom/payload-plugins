import { commerceAccessBridge } from '@daugtcom/payload-commerce/access'
import { createSeries, getAccess, payloadAccess } from '@daugtcom/payload-access'
import { handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { payloadCommerce } from '../src'
import { FakeStripe } from './support/fakeStripe'
import { boot, type Booted } from './support/harness'

describe('guest checkout over the real HTTP endpoints (fake Stripe)', () => {
  let b: Booted
  const stripe = new FakeStripe()
  let courseId: number | string
  let products: { course: number | string; book: number | string; sub: number | string; draft: number | string }

  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await handleEndpoints({
      config: b.payload.config, payloadInstanceCacheKey: b.dbName,
      request: new Request(`http://localhost/api${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }),
    })
    return { status: res.status, headers: res.headers, json: (await res.json().catch(() => ({}))) as any }
  }
  const login = async (email: string) => {
    const password = 'pw-pw-pw-1'
    const user = await b.payload.create({ collection: 'users', data: { email, password } as never })
    const { token } = await b.payload.login({ collection: 'users', data: { email, password } })
    return { id: user.id, auth: { Authorization: `JWT ${token}` } }
  }
  /** A visitor puts a product into a new cart, as the storefront does. */
  const guestCart = async (product: number | string, extra: Record<string, unknown> = {}) => {
    const r = await api('POST', '/carts', { currency: 'EUR', items: [{ product, quantity: 1 }], ...extra })
    expect(r.status).toBe(201)
    return { id: r.json.doc.id as number, secret: r.json.doc.secret as string }
  }
  const initiate = (cart: { id: number; secret: string }, email: string, more: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    api('POST', '/payments/stripe-checkout/initiate', { cartID: cart.id, secret: cart.secret, customerEmail: email, acceptTerms: true, ...more }, headers)
  const confirm = (sessionID: string, headers: Record<string, string> = {}) => api('POST', '/payments/stripe-checkout/confirm-order', { sessionID }, headers)
  const webhook = (sessionID: string) => api('POST', '/payments/stripe-checkout/webhook', JSON.stringify({ type: 'checkout.session.completed', data: { object: stripe.sessions.get(sessionID) } }), { 'stripe-signature': 'valid' })
  const userOf = async (email: string) => (await b.payload.find({ collection: 'users', where: { email: { equals: email } }, depth: 0, overrideAccess: true })).docs as any[]
  const ordersOf = async (customer: number | string) => (await b.payload.find({ collection: 'orders', where: { customer: { equals: customer } }, depth: 0, overrideAccess: true })).docs as any[]
  const cartById = async (id: number) => (await b.payload.findByID({ collection: 'carts', id, depth: 0, overrideAccess: true, showHiddenFields: true }).catch(() => null)) as any

  /** Stripe reports the payment and the customer it created for the guest. */
  const pay = (sessionID: string, customer = `cus_guest_${sessionID}`) => Object.assign(stripe.complete(sessionID), { customer })

  beforeAll(async () => {
    const { collections, series } = createSeries({ parent: 'courses', items: 'lessons' })
    b = await boot({
      collections,
      plugins: [
        payloadAccess({ targetCollections: ['courses'], series: [series] }),
        payloadCommerce({
          accessBridge: commerceAccessBridge, accessTargets: ['courses'],
          shippingDefaults: { mode: 'dynamic', flatRate: 5, method: 'sum', allowedCountries: ['AT', 'DE'] },
          stripe: { secretKey: 'sk_test_fake', webhookSecret: 'whsec_fake', successUrl: 'http://localhost/ok?session_id={CHECKOUT_SESSION_ID}', billingPortalReturnUrl: 'http://localhost/account', cancelUrl: 'http://localhost/cancel', ...({ stripe: stripe.asStripe() } as object) },
        }),
      ],
    })
    const p = b.payload
    courseId = (await p.create({ collection: 'courses', data: { title: 'C', slug: 'c', _status: 'published' } as never })).id
    const product = async (title: string, commerce: Record<string, unknown>, status = 'published') =>
      (await p.create({ collection: 'products', data: { title, priceInEURENABLED: true, priceInEUR: 1900, inventory: 100, _status: status, commerce } as never, ...(status === 'draft' ? { draft: true } : {}) })).id
    const rule = { target: { relationTo: 'courses', value: courseId }, mode: 'permanent' }
    products = {
      course: await product('Course', { billingType: 'one_time', accessItems: [rule] }),
      book: await product('Book', { billingType: 'one_time', requiresShipping: true }),
      sub: await product('Sub', { billingType: 'recurring', intervalCount: 1, intervalUnit: 'month', durationType: 'permanent', accessItems: [rule] }),
      draft: await product('Hidden', { billingType: 'one_time' }, 'draft'),
    }
  }, 90_000)

  afterAll(async () => {
    await b?.close()
  })

  it('a visitor cannot hand a cart to an account or open a cart without its secret', async () => {
    const victim = await login('victim@example.com')
    const cart = await guestCart(products.book, { customer: victim.id, purchasedAt: new Date().toISOString() })
    expect(await cartById(cart.id)).toMatchObject({ customer: null, purchasedAt: null })
    expect((await api('GET', `/carts/${cart.id}`)).status).not.toBe(200)
    expect((await api('GET', `/carts/${cart.id}?secret=wrong`)).status).not.toBe(200)
    expect((await api('GET', `/carts/${cart.id}?secret=${cart.secret}`)).status).toBe(200)
    await api('PATCH', `/carts/${cart.id}?secret=${cart.secret}`, { customer: victim.id })
    expect((await cartById(cart.id)).customer).toBeNull()
  })

  it('a visitor cannot add an unpublished product', async () => {
    const r = await api('POST', '/carts', { currency: 'EUR', items: [{ product: products.draft, quantity: 1 }] })
    expect(r.status).toBe(400)
  })

  it('starting the checkout needs an email, the terms, the cart secret, and no subscription', async () => {
    const cart = await guestCart(products.course)
    expect((await initiate(cart, 'nonsense')).json.code).toBe('email-required')
    expect((await initiate(cart, 'a@example.com', { acceptTerms: false })).json.code).toBe('terms-required')
    expect((await initiate({ id: cart.id, secret: 'wrong' }, 'a@example.com')).json.code).toBe('cart-not-found')
    const sub = await guestCart(products.sub)
    const r = await initiate(sub, 'a@example.com')
    expect([r.status, r.json.code]).toEqual([409, 'login-required-subscription'])
    expect(await userOf('a@example.com')).toHaveLength(0)
  })

  it('limits the checkout starts of one address', async () => {
    const cart = await guestCart(products.course)
    const statuses = []
    for (let i = 0; i < 12; i++) statuses.push((await initiate(cart, 'spam@example.com', {}, { 'x-forwarded-for': '203.0.113.9' })).status)
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true)
    expect(statuses.slice(10)).toEqual([429, 429])
  })

  it('creates the account only after payment, gives it order and access, and signs nobody in', async () => {
    const cart = await guestCart(products.course)
    const started = await initiate(cart, '  New.Buyer@Example.com ')
    expect(started.status).toBe(200)
    expect(stripe.createParams.at(-1)).toMatchObject({ customer_email: 'new.buyer@example.com', customer_creation: 'always' })
    expect(await userOf('new.buyer@example.com')).toHaveLength(0)
    expect((await confirm(started.json.sessionID)).status).not.toBe(200) // not paid yet
    expect(await userOf('new.buyer@example.com')).toHaveLength(0)

    pay(started.json.sessionID, 'cus_new')
    const done = await confirm(started.json.sessionID)
    expect(done.status).toBe(200)
    expect(done.headers.get('set-cookie')).toBeNull()

    const [user, ...others] = await userOf('new.buyer@example.com')
    expect(others).toHaveLength(0)
    expect(user).toMatchObject({ stripeCustomerID: 'cus_new', roles: ['member'] })
    const orders = await ordersOf(user.id)
    expect(orders).toHaveLength(1)
    expect(orders[0]).toMatchObject({ paymentStatus: 'paid', customerEmail: 'new.buyer@example.com' })
    expect(await getAccess(b.payload).canAccess(user.id, { relationTo: 'courses', value: courseId })).toBe(true)
    expect((await cartById(cart.id)).purchasedAt).toBeTruthy()

    // the webhook arrives too: still one order
    expect((await webhook(started.json.sessionID)).status).toBe(200)
    expect(await ordersOf(user.id)).toHaveLength(1)

    // a late repeat after the buyer changed their address opens no second account
    await b.payload.update({ collection: 'users', id: user.id, data: { email: 'renamed@example.com' } as never })
    await confirm(started.json.sessionID)
    await webhook(started.json.sessionID)
    expect(await userOf('new.buyer@example.com')).toHaveLength(0)
  })

  it('settles by webhook alone, and attaches to an existing account without linking the payer to it', async () => {
    const member = await login('old@example.com')
    const started = await initiate(await guestCart(products.course), 'OLD@example.com')
    pay(started.json.sessionID, 'cus_somebody_else')
    expect((await webhook(started.json.sessionID)).status).toBe(200)
    expect(await userOf('old@example.com')).toHaveLength(1)
    expect((await userOf('old@example.com'))[0].stripeCustomerID ?? null).toBeNull()
    expect(await ordersOf(member.id)).toHaveLength(1)
  })

  it('a guest can have the shipping priced with the session id, but not a member checkout', async () => {
    const started = await initiate(await guestCart(products.book), 'ship@example.com')
    const price = (sessionID: string) => api('POST', '/payments/stripe-checkout/shipping', { sessionID, shippingDetails: { address: { country: 'AT' } } })
    expect((await price(started.json.sessionID)).json.type).toBe('object')

    const member = await login('member-ship@example.com')
    const cart = (await b.payload.create({ collection: 'carts', data: { customer: member.id, currency: 'EUR', items: [{ product: products.book, quantity: 1 }] } as never, overrideAccess: true })).id
    const own = await api('POST', '/payments/stripe-checkout/initiate', { cartID: cart, billingAddress: {} }, member.auth)
    expect((await price(own.json.sessionID)).status).toBe(401)
  })

  it('signing in claims the guest cart and drops its secret', async () => {
    const cart = await guestCart(products.book)
    const member = await login('claim@example.com')
    expect((await api('PATCH', `/carts/${cart.id}?secret=${cart.secret}`, { customer: member.id }, member.auth)).status).toBe(200)
    expect(await cartById(cart.id)).toMatchObject({ customer: member.id, secret: null })
    expect((await api('GET', `/carts/${cart.id}?secret=${cart.secret}`)).status).not.toBe(200)
  })

  it('signing in merges the guest cart into the cart the account already has', async () => {
    const member = await login('merge@example.com')
    const own = (await b.payload.create({ collection: 'carts', data: { customer: member.id, currency: 'EUR', items: [{ product: products.course, quantity: 1 }] } as never, overrideAccess: true })).id as number
    const cart = await guestCart(products.book)
    const r = await api('POST', `/carts/${own}/merge`, { sourceCartID: cart.id, sourceSecret: cart.secret }, member.auth)
    expect(r.json.success).toBe(true)
    expect((await cartById(own)).items).toHaveLength(2)
    expect(await cartById(cart.id)).toBeNull()
  })

  const memberWithCart = async (email: string) => {
    const member = await login(email)
    const own = (await b.payload.create({ collection: 'carts', data: { customer: member.id, currency: 'EUR' } as never, overrideAccess: true })).id as number
    return { member, own }
  }
  const merge = (own: number, cart: { id: number; secret: string }, auth: Record<string, string>) => api('POST', `/carts/${own}/merge`, { sourceCartID: cart.id, sourceSecret: cart.secret }, auth)

  it('signing in ends an open guest checkout and merges its cart', async () => {
    const { member, own } = await memberWithCart('open@example.com')
    const cart = await guestCart(products.course)
    const started = await initiate(cart, 'open@example.com')
    expect((await merge(own, cart, member.auth)).status).toBe(200)
    expect(stripe.sessions.get(started.json.sessionID)!.status).toBe('expired')
    expect(await cartById(cart.id)).toBeNull()
    expect((await cartById(own)).items).toHaveLength(1)
  })

  it('a paid checkout keeps its cart: it is neither merged nor deleted, and still settles', async () => {
    const { member, own } = await memberWithCart('paid@example.com')
    const cart = await guestCart(products.course)
    const started = await initiate(cart, 'paid@example.com')
    pay(started.json.sessionID)
    expect((await merge(own, cart, member.auth)).status).toBe(409)
    expect((await api('DELETE', `/carts/${cart.id}?secret=${cart.secret}`)).status).not.toBe(200)
    expect((await cartById(own)).items ?? []).toHaveLength(0)
    expect((await webhook(started.json.sessionID)).status).toBe(200)
    expect(await ordersOf(member.id)).toHaveLength(1)
    expect((await merge(own, cart, member.auth)).status).toBe(404) // bought: the browser forgets it
  })

  it('a checkout survives the guest cart being taken over as a whole', async () => {
    const member = await login('middle@example.com')
    const cart = await guestCart(products.course)
    const started = await initiate(cart, 'middle@example.com')
    await api('PATCH', `/carts/${cart.id}?secret=${cart.secret}`, { customer: member.id }, member.auth)
    pay(started.json.sessionID)
    expect((await confirm(started.json.sessionID, member.auth)).status).toBe(200)
    expect(await ordersOf(member.id)).toHaveLength(1)
  })

  it('the secret of a member cart gives another member no right to change it', async () => {
    const other = await login('other@example.com')
    const { own } = await memberWithCart('owner2@example.com')
    await b.payload.update({ collection: 'carts', id: own, data: { secret: 'leaked' } as never, overrideAccess: true })
    const mine = await guestCart(products.book)
    expect((await merge(own, mine, other.auth)).status).not.toBe(200)
    await api('POST', `/carts/${own}/merge?secret=leaked`, { sourceCartID: mine.id, sourceSecret: mine.secret }, other.auth)
    expect((await cartById(own)).items ?? []).toHaveLength(0)
  })

  const DAY = 86_400_000
  const daysFromNow = (iso: string) => (new Date(iso).getTime() - Date.now()) / DAY
  /** Pretend time has passed, past all hooks. */
  const age = (id: number, data: Record<string, unknown>) => b.payload.db.updateOne({ collection: 'carts', id, data, returning: false })
  const cleanup = async () => {
    await b.payload.jobs.queue({ task: 'commerceGuestCartCleanup' as never, input: {} as never })
    await b.payload.jobs.run({ limit: 100 })
  }
  const past = new Date(Date.now() - DAY).toISOString()

  it('every use of a guest cart moves its expiry forward, and the visitor cannot set it', async () => {
    const cart = await guestCart(products.book, { expiresAt: '2099-01-01T00:00:00.000Z' })
    const left = async () => daysFromNow((await cartById(cart.id)).expiresAt)
    expect(await left()).toBeCloseTo(30, 1)

    await age(cart.id, { expiresAt: past })
    expect((await api('PATCH', `/carts/${cart.id}?secret=${cart.secret}`, { items: [{ product: products.book, quantity: 1 }], expiresAt: '2099-01-01T00:00:00.000Z' })).status).toBe(200)
    expect(await left()).toBeCloseTo(30, 1)

    // only looking at it, as the storefront does on a return visit: renewed, items untouched
    await age(cart.id, { expiresAt: past })
    expect((await api('GET', `/carts/${cart.id}?secret=${cart.secret}`)).status).toBe(200)
    expect(await left()).toBeCloseTo(30, 1)
    expect((await cartById(cart.id)).items).toHaveLength(1)

    // the storefront's request selects a few fields only; still renewed, and not rewritten within the same day
    const load = () => api('GET', `/carts/${cart.id}?select[items]=true&select[subtotal]=true&select[purchasedAt]=true&secret=${cart.secret}`)
    await age(cart.id, { expiresAt: past })
    expect((await load()).status).toBe(200)
    expect(await left()).toBeCloseTo(30, 1)
    const written = (await cartById(cart.id)).expiresAt
    await load()
    expect((await cartById(cart.id)).expiresAt).toBe(written)

    await age(cart.id, { expiresAt: past })
    expect((await initiate(cart, 'renew@example.com')).status).toBe(200)
    expect(await left()).toBeCloseTo(30, 1)
    expect((await cartById(cart.id)).items).toHaveLength(1)
  })

  it('a member cart does not expire, also when it was a guest cart before', async () => {
    const member = await login('expiry@example.com')
    const cart = await guestCart(products.book)
    await api('PATCH', `/carts/${cart.id}?secret=${cart.secret}`, { customer: member.id }, member.auth)
    expect((await cartById(cart.id)).expiresAt ?? null).toBeNull()
  })

  it('the cleanup job keeps an expired cart whose payment is still settling, and ends an abandoned checkout', async () => {
    const paid = await guestCart(products.course)
    const started = await initiate(paid, 'slow@example.com')
    // submitted, the money still on its way (bank debit), and already weeks old
    Object.assign(stripe.sessions.get(started.json.sessionID)!, { status: 'complete', payment_status: 'unpaid' })
    const t = (await b.payload.find({ collection: 'transactions', where: { cart: { equals: paid.id } }, overrideAccess: true })).docs[0]!
    await b.payload.db.updateOne({ collection: 'transactions', id: t.id, data: { createdAt: new Date(Date.now() - 60 * DAY).toISOString() }, returning: false })
    const abandoned = await guestCart(products.course)
    const open = await initiate(abandoned, 'gone@example.com')
    await age(paid.id, { expiresAt: past })
    await age(abandoned.id, { expiresAt: past })

    await cleanup()

    expect(await cartById(paid.id)).not.toBeNull()
    expect(await cartById(abandoned.id)).toBeNull()
    expect(stripe.sessions.get(open.json.sessionID)!.status).toBe('expired')
    pay(started.json.sessionID)
    expect((await webhook(started.json.sessionID)).status).toBe(200)
    expect(await userOf('slow@example.com')).toHaveLength(1)
  })

  it('the cleanup job deletes expired guest carts and leaves active, member and bought ones alone', async () => {
    const make = async () => (await guestCart(products.book)).id
    const [expired, active, recent, bought, legacy, member] = [await make(), await make(), await make(), await make(), await make(), await make()]
    const owner = await login('keep@example.com')
    await age(expired, { expiresAt: past })
    await age(recent, { expiresAt: new Date(Date.now() + DAY).toISOString() })
    await age(bought, { expiresAt: past, purchasedAt: past })
    await age(legacy, { expiresAt: null, updatedAt: new Date(Date.now() - 31 * DAY).toISOString() })
    await age(member, { expiresAt: past, customer: owner.id })

    await cleanup()

    expect(await cartById(expired)).toBeNull()
    expect(await cartById(legacy)).toBeNull()
    for (const id of [active, recent, bought, member]) expect(await cartById(id)).not.toBeNull()
  })

  const checkoutOf = async (sessionID: string) => (await b.payload.find({ collection: 'transactions', where: { 'stripeCheckout.sessionID': { equals: sessionID } }, depth: 0, overrideAccess: true })).docs[0] as any
  const start = async (email: string) => {
    const cart = await guestCart(products.course)
    const r = await initiate(cart, email)
    return { cart, sessionID: r.json.sessionID as string, id: (await checkoutOf(r.json.sessionID)).id as number }
  }
  const backdate = (id: number, data: Record<string, unknown> = {}, days = 31) => b.payload.db.updateOne({ collection: 'transactions', id, data: { ...data, updatedAt: new Date(Date.now() - days * DAY).toISOString() }, returning: false })
  const cleanupCheckouts = async () => {
    await b.payload.jobs.queue({ task: 'commerceCheckoutCleanup' as never, input: {} as never })
    await b.payload.jobs.run({ limit: 100 })
  }
  const stripeStatus = (sessionID: string, data: Record<string, unknown>) => Object.assign(stripe.sessions.get(sessionID)!, data)

  it('the checkout cleanup deletes old checkouts that ended without a sale', async () => {
    const gone = []
    for (const status of ['failed', 'cancelled', 'expired']) {
      const t = await start(`${status}@example.com`)
      await backdate(t.id, { status })
      gone.push(t)
    }
    const abandoned = await start('walked-away@example.com')
    stripeStatus(abandoned.sessionID, { status: 'expired' })
    await backdate(abandoned.id)
    const recent = await start('yesterday@example.com')
    stripeStatus(recent.sessionID, { status: 'expired' })
    await backdate(recent.id, {}, 1)

    await cleanupCheckouts()

    for (const t of [...gone, abandoned]) expect(await checkoutOf(t.sessionID)).toBeUndefined()
    expect(await checkoutOf(recent.sessionID)).toBeDefined()
  })

  it('the checkout cleanup keeps sales, anything in processing, and pending ones Stripe has not expired', async () => {
    const sold = await start('sold@example.com')
    pay(sold.sessionID)
    await webhook(sold.sessionID)
    await backdate(sold.id)
    const refunded = await start('refunded@example.com')
    await backdate(refunded.id, { status: 'refunded' })
    const stuck = await start('stuck@example.com')
    stripeStatus(stuck.sessionID, { status: 'expired' })
    await backdate(stuck.id, { status: 'processing' }, 400)
    const unsettled = await start('debit@example.com')
    stripeStatus(unsettled.sessionID, { status: 'complete' })
    await backdate(unsettled.id)
    const open = await start('still-open@example.com')
    await backdate(open.id)
    const unknown = await start('unknown@example.com')
    stripe.sessions.delete(unknown.sessionID)
    await backdate(unknown.id)

    await cleanupCheckouts()

    for (const t of [sold, refunded, stuck, unsettled, open, unknown]) expect(await checkoutOf(t.sessionID)).toBeDefined()
  })

  it('processing is left alone by the Stripe events and keeps its cart from the cart cleanup', async () => {
    const stuck = await start('crash@example.com')
    await backdate(stuck.id, { status: 'processing' }, 400)
    for (const type of ['checkout.session.expired', 'checkout.session.async_payment_failed']) {
      await api('POST', '/payments/stripe-checkout/webhook', JSON.stringify({ type, data: { object: stripe.sessions.get(stuck.sessionID) } }), { 'stripe-signature': 'valid' })
    }
    expect((await checkoutOf(stuck.sessionID)).status).toBe('processing')
    await age(stuck.cart.id, { expiresAt: past })
    await cleanup()
    // neither a REST delete nor code takes the cart away
    expect((await api('DELETE', `/carts/${stuck.cart.id}?secret=${stuck.cart.secret}`)).status).not.toBe(200)
    await expect(b.payload.delete({ collection: 'carts', id: stuck.cart.id, overrideAccess: true })).rejects.toThrow()
    expect(await cartById(stuck.cart.id)).not.toBeNull()
    expect((await checkoutOf(stuck.sessionID)).cart).toBe(stuck.cart.id)
  })
})

describe('with guestCheckout: false the shop stays member only', () => {
  let b: Booted

  beforeAll(async () => {
    b = await boot({ collections: [], plugins: [payloadCommerce({ guestCheckout: false, stripe: { secretKey: 'sk_test_fake', webhookSecret: 'whsec_fake', successUrl: 'http://localhost/ok', cancelUrl: 'http://localhost/cancel', ...({ stripe: new FakeStripe().asStripe() } as object) } })] })
  }, 90_000)

  afterAll(async () => {
    await b?.close()
  })

  it('refuses guest carts, checkout starts and confirmations', async () => {
    const post = async (path: string, body: unknown) => (await handleEndpoints({ config: b.payload.config, payloadInstanceCacheKey: b.dbName, request: new Request(`http://localhost/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })).status
    expect(await post('/carts', { currency: 'EUR' })).toBe(403)
    expect(await post('/payments/stripe-checkout/initiate', { cartID: 1, customerEmail: 'a@example.com', acceptTerms: true })).toBe(401)
    expect(await post('/payments/stripe-checkout/confirm-order', { sessionID: 'cs_x' })).toBe(401)
    expect(await post('/payments/stripe-checkout/shipping', { sessionID: 'cs_x' })).toBe(401)
  })
})
