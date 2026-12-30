/**
 * Guest checkout: buy with an email address only.
 *
 * - A guest's cart is Payload's guest cart (no owner, opened with its secret).
 * - No account is created before money has arrived: typing an address into the checkout must never create a user
 *   (the same rule as the passwordless registration, where the emailed code has to be used first).
 * - After payment the order belongs to the account of that address, which is created then if it is new. An account is
 *   needed because orders, invoices and content access (entitlements) hang on a user.
 * - The buyer is never signed in by buying. Whoever owns the mailbox signs in with the emailed code; so paying with
 *   somebody else's address reveals nothing.
 */
import { randomBytes } from 'node:crypto'
import { addDataAndFileToRequest, createLocalReq, type Endpoint, type PayloadRequest } from 'payload'
import type Stripe from 'stripe'
import { stripeOf, type StripeCheckoutConfig } from './adapters/stripeCheckout/config'
import { guestCartTtlDays, renewGuestCart } from './jobs/guestCarts'

type Id = string | number
type Doc = Record<string, unknown> & { id: Id }
const idOf = (v: unknown): Id => (v && typeof v === 'object' ? (v as { id: Id }).id : (v as Id))

export const normalizeEmail = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '')
export const isEmail = (v: string): boolean => v.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v)

/** Checkout starts of guests per IP address (in memory, per process): each one creates a Stripe session. */
const MAX_STARTS = 10
const WINDOW = 10 * 60_000
const starts = new Map<string, number[]>()

function limited(req: PayloadRequest): boolean {
  const ip = req.headers?.get('cf-connecting-ip') ?? req.headers?.get('x-forwarded-for')?.split(',')[0]?.trim()
  if (!ip) return false // no proxy header: nothing to tell visitors apart by
  const now = Date.now()
  if (starts.size > 5000) starts.clear()
  const hits = (starts.get(ip) ?? []).filter((t) => now - t < WINDOW)
  hits.push(now)
  starts.set(ip, hits)
  return hits.length > MAX_STARTS
}

/** The guest's cart, only with its secret. */
async function guestCart(req: PayloadRequest, cfg: StripeCheckoutConfig, cartID: unknown, secret: unknown): Promise<Doc | null> {
  if ((typeof cartID !== 'string' && typeof cartID !== 'number') || typeof secret !== 'string' || !secret) return null
  const found = await req.payload.find({ collection: cfg.cartsSlug as never, where: { and: [{ id: { equals: cartID } }, { secret: { equals: secret } }] }, limit: 1, depth: 1, overrideAccess: true }).catch(() => null)
  return (found?.docs[0] as unknown as Doc | undefined) ?? null
}

const refuse = (status: number, code: string, message: string) => Response.json({ code, message }, { status })

/** One stuck in `processing` needs its cart for whoever looks into it: neither is touched. */
export async function inProcessing(req: PayloadRequest, cartID: Id): Promise<boolean> {
  const found = await req.payload.find({ collection: 'transactions' as never, where: { and: [{ cart: { equals: cartID } }, { status: { equals: 'processing' } }] }, limit: 1, depth: 0, overrideAccess: true, req })
  return found.docs.length > 0
}

/**
 * Frees a cart for deletion: ends its guest checkouts that are still open. False when one was already submitted, because
 * settlement needs that cart then (and its items are bought: they must not be copied into another cart).
 */
export async function releaseCart(req: PayloadRequest, cfg: StripeCheckoutConfig, cartID: Id): Promise<boolean> {
  if (await inProcessing(req, cartID)) return false
  // however old: a paid checkout whose order could not be booked stays `pending` and needs its cart
  const pending = await req.payload.find({ collection: 'transactions' as never, where: { and: [{ cart: { equals: cartID } }, { customer: { exists: false } }, { status: { equals: 'pending' } }] }, limit: 0, pagination: false, depth: 0, overrideAccess: true })
  for (const transaction of pending.docs as unknown as { stripeCheckout?: { sessionID?: string } }[]) {
    const id = transaction.stripeCheckout?.sessionID
    if (!id) continue
    try {
      const session = await stripeOf(cfg).checkout.sessions.retrieve(id)
      if (session.status === 'complete') return false
      if (session.status === 'open') await stripeOf(cfg).checkout.sessions.expire(id)
    } catch (error) {
      req.payload.logger.warn({ err: error, msg: 'Could not end an open guest checkout, keeping its cart', session: id })
      return false
    }
  }
  return true
}

/** Before the ecommerce plugin's cart merge: a cart that is being paid for is not copied anywhere. */
export function withGuestMerge(endpoint: Endpoint, cfg: StripeCheckoutConfig): Endpoint {
  return {
    ...endpoint,
    handler: async (req) => {
      if (!req.user) return endpoint.handler(req)
      await addDataAndFileToRequest(req)
      const data = { ...(req.data as Record<string, unknown> | undefined) }
      // only for who proves the secret: nobody else may end a checkout
      const source = await guestCart(req, cfg, data.sourceCartID, data.sourceSecret)
      if (source) {
        if (source.purchasedAt) return refuse(404, 'cart-purchased', 'This cart is already bought')
        if (!(await releaseCart(req, cfg, source.id))) return refuse(409, 'checkout-in-progress', 'This cart has a checkout in progress')
      }
      const local = await createLocalReq({ user: req.user as never, locale: req.locale ?? undefined, context: req.context, req: { data, query: req.query, headers: req.headers } }, req.payload)
      local.routeParams = req.routeParams
      return endpoint.handler(local)
    },
  }
}

/** Checks what only a guest needs before the ecommerce plugin's `initiate` runs. Members pass straight through. */
export function withGuestInitiate(endpoint: Endpoint, cfg: StripeCheckoutConfig): Endpoint {
  return {
    ...endpoint,
    handler: async (req) => {
      if (req.user) return endpoint.handler(req)
      await addDataAndFileToRequest(req)
      const data = { ...(req.data as Record<string, unknown> | undefined) }
      if (!cfg.guestCheckout) return refuse(401, 'login-required', 'Login required')
      const email = normalizeEmail(data.customerEmail)
      if (!isEmail(email)) return refuse(400, 'email-required', 'A valid email address is required')
      if (data.acceptTerms !== true) return refuse(400, 'terms-required', 'The terms have to be accepted')
      if (limited(req)) return refuse(429, 'too-many-requests', 'Too many attempts, please try again later')
      const cart = await guestCart(req, cfg, data.cartID, data.secret)
      if (!cart) return refuse(404, 'cart-not-found', 'Cart not found')
      for (const item of (cart.items as { product?: { commerce?: { billingType?: string }; _status?: string } }[] | undefined) ?? []) {
        if (item.product?._status === 'draft') return refuse(400, 'unavailable', 'A product in the cart is not available')
        // a subscription has to be manageable (billing portal), so it needs a signed-in member from the start
        if (item.product?.commerce?.billingType === 'recurring') return refuse(409, 'login-required-subscription', 'Subscriptions need an account: please sign in')
      }
      // paying keeps the cart alive: settlement needs it
      await renewGuestCart(req.payload, cfg.cartsSlug, cart as { id: Id; expiresAt?: string }, guestCartTtlDays(cfg.guestCartTtlDays))
      const local = await createLocalReq({ locale: req.locale ?? undefined, context: req.context, req: { data: { ...data, customerEmail: email }, headers: req.headers } }, req.payload)
      return endpoint.handler(local)
    },
  }
}

/**
 * The account a paid guest checkout belongs to: the existing one of that address, else a new one.
 * Written outside the settlement transaction, so that the browser return and the webhook can race without aborting it.
 */
export async function findOrCreateBuyer(req: PayloadRequest, cfg: StripeCheckoutConfig, transaction: Doc, session: Stripe.Checkout.Session): Promise<Id> {
  const { payload } = req
  const email = normalizeEmail(transaction.customerEmail)
  if (!isEmail(email)) throw new Error('A guest checkout needs the buyer email')
  const find = async () => (await payload.find({ collection: cfg.usersSlug as never, where: { email: { equals: email } }, limit: 1, depth: 0, overrideAccess: true })).docs[0] as unknown as Doc | undefined
  const existing = await find()
  // an existing account is left as it is: in particular it is never linked to the payer's Stripe customer
  if (existing) return existing.id

  const passwordless = (payload.config.custom as { daugtPasswordless?: { terms?: { version?: string }; defaultRoles?: string[] } } | undefined)?.daugtPasswordless
  const terms = passwordless?.terms
  const stripeCustomer = typeof session.customer === 'string' ? session.customer : session.customer?.id
  try {
    const created = await payload.create({
      collection: cfg.usersSlug as never,
      data: {
        email,
        password: randomBytes(32).toString('base64url'), // unusable: they sign in with the emailed code
        hasPassword: false,
        roles: passwordless?.defaultRoles ?? ['member'],
        ...(stripeCustomer ? { stripeCustomerID: stripeCustomer } : {}),
        // accepted with the checkbox of the checkout, at the time it was started
        termsAcceptedAt: (transaction.createdAt as string | undefined) ?? new Date().toISOString(),
        ...(terms?.version ? { termsVersion: terms.version } : {}),
      } as never,
      disableVerificationEmail: true,
      overrideAccess: true,
    })
    return (created as unknown as Doc).id
  } catch (error) {
    const raced = await find()
    if (raced) return raced.id
    throw error
  }
}

/** How to call the plugin's `confirm-order` for a checkout that was started as a guest. */
export async function guestConfirmation(req: PayloadRequest, cfg: StripeCheckoutConfig, transaction: Doc, sessionID: string): Promise<{ user?: Doc; data: Record<string, unknown> } | null> {
  if (!transaction.cart) return null
  const cart = (await req.payload.findByID({ collection: cfg.cartsSlug as never, id: idOf(transaction.cart), depth: 0, overrideAccess: true, showHiddenFields: true }).catch(() => null)) as unknown as Doc | null
  if (!cart) return null
  const data: Record<string, unknown> = { cartID: cart.id, sessionID, customerEmail: transaction.customerEmail }
  // the buyer may have signed in meanwhile and taken the cart with them: then it is opened as its owner
  if (cart.customer) {
    const owner = (await req.payload.findByID({ collection: cfg.usersSlug as never, id: idOf(cart.customer), depth: 0, overrideAccess: true })) as unknown as Doc
    return { user: { ...owner, collection: cfg.usersSlug }, data }
  }
  return { data: { ...data, secret: cart.secret } }
}
