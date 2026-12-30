/**
 * Guest carts expire like sessions. `expiresAt` moves forward whenever the visitor uses the cart; a daily job deletes what
 * ran out. Member carts and bought carts never expire.
 */
import type { Payload, PayloadRequest, TaskConfig } from 'payload'

export const CLEANUP_GUEST_CARTS_TASK = 'commerceGuestCartCleanup'

const DAY = 86_400_000
export const DEFAULT_GUEST_CART_TTL_DAYS = 30
/** A submitted bank debit can take this long to settle and needs its cart until then: no shorter lifetime. */
export const MIN_GUEST_CART_TTL_DAYS = 14

export const guestCartTtlDays = (days?: number): number => (typeof days === 'number' && Number.isFinite(days) ? Math.max(MIN_GUEST_CART_TTL_DAYS, days) : DEFAULT_GUEST_CART_TTL_DAYS)
export const guestCartExpiry = (ttlDays: number, now = new Date()): string => new Date(now.getTime() + ttlDays * DAY).toISOString()

/**
 * Use without a change (opening the shop, starting the checkout) also keeps a cart alive. Written at most once a day, and
 * straight to the database: no hooks, so reading a cart cannot recurse or recalculate it.
 */
export async function renewGuestCart(payload: Payload, cartsSlug: string, cart: { id: number | string; expiresAt?: string | null }, ttlDays: number): Promise<void> {
  // a read with `select` (the storefront's) does not carry the field
  const expiresAt = cart.expiresAt !== undefined ? cart.expiresAt : ((await payload.db.findOne({ collection: cartsSlug as never, where: { id: { equals: cart.id } } })) as { expiresAt?: string | null } | null)?.expiresAt
  if (expiresAt && new Date(expiresAt).getTime() > Date.now() + (ttlDays - 1) * DAY) return
  await payload.db.updateOne({ collection: cartsSlug as never, id: cart.id, data: { expiresAt: guestCartExpiry(ttlDays) }, returning: false })
}

/** Asked for every expired cart: false keeps it, because a checkout of it may still have to settle. */
export type MayDelete = (req: PayloadRequest, cartID: number | string) => Promise<boolean>

export async function deleteExpiredGuestCarts(req: PayloadRequest, cartsSlug: string, ttlDays: number, mayDelete: MayDelete = async () => true, now = new Date()): Promise<number> {
  const { payload } = req
  const idleSince = new Date(now.getTime() - ttlDays * DAY).toISOString()
  const expired = await payload.find({
    collection: cartsSlug as never,
    where: {
      and: [
        { customer: { exists: false } },
        { purchasedAt: { exists: false } },
        // the second branch: carts without an owner from before the field existed
        { or: [{ expiresAt: { less_than: now.toISOString() } }, { and: [{ expiresAt: { exists: false } }, { updatedAt: { less_than: idleSince } }] }] },
      ],
    } as never,
    limit: 0,
    pagination: false,
    depth: 0,
    overrideAccess: true,
  })
  let deleted = 0
  for (const { id } of expired.docs as unknown as { id: number | string }[]) {
    try {
      if (!(await mayDelete(req, id))) continue
      await payload.delete({ collection: cartsSlug as never, id, overrideAccess: true })
      deleted++
    } catch (error) {
      payload.logger.warn({ err: error, msg: 'An expired guest cart could not be deleted', cart: id })
    }
  }
  return deleted
}

export const guestCartCleanupTask = (cartsSlug: string, ttlDays: number, mayDelete?: MayDelete): TaskConfig => ({
  slug: CLEANUP_GUEST_CARTS_TASK,
  schedule: [{ cron: '43 3 * * *', queue: 'default' }],
  handler: async ({ req }: { req: PayloadRequest }) => ({ output: { deleted: await deleteExpiredGuestCarts(req, cartsSlug, ttlDays, mayDelete) } }),
}) as unknown as TaskConfig
