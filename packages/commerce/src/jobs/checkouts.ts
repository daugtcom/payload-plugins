/**
 * Checkouts that never led to an order are deleted after a while (they hold the buyer's email address and cart).
 *
 * Status of a transaction:
 * - `failed`, `cancelled`, `expired`: deleted.
 * - `pending`: deleted only when Stripe says its session expired. "Pending" alone proves nothing: money may be on its way
 *   (bank debit), or be taken while booking the order failed.
 * - `processing`: never read for deletion, never changed. The ecommerce plugin does not reset it, because which side effects
 *   already happened cannot be known; somebody has to look (see its README).
 * - `succeeded`, `refunded`, and anything with an order: the record of a sale, kept.
 */
import type { Payload, PayloadRequest, TaskConfig } from 'payload'
import { stripeOf, type StripeCheckoutConfig } from '../adapters/stripeCheckout/config'

export const CLEANUP_CHECKOUTS_TASK = 'commerceCheckoutCleanup'

const DAY = 86_400_000
export const DEFAULT_CHECKOUT_TTL_DAYS = 30
export const MIN_CHECKOUT_TTL_DAYS = 14

export const checkoutTtlDays = (days?: number): number => (typeof days === 'number' && Number.isFinite(days) ? Math.max(MIN_CHECKOUT_TTL_DAYS, days) : DEFAULT_CHECKOUT_TTL_DAYS)

type Transaction = { id: number | string; status: string; order?: unknown; stripeCheckout?: { sessionID?: string } }

/** May this never-settled `pending` checkout go? Anything unclear keeps it. */
async function sessionExpired(payload: Payload, cfg: StripeCheckoutConfig, transaction: Transaction): Promise<boolean> {
  const id = transaction.stripeCheckout?.sessionID
  if (!id) return false // not started by this adapter: origin unknown
  try {
    return (await stripeOf(cfg).checkout.sessions.retrieve(id)).status === 'expired'
  } catch (error) {
    payload.logger.warn({ err: error, msg: 'Could not ask Stripe about an old checkout, keeping it', transaction: transaction.id })
    return false
  }
}

export async function deleteAbandonedCheckouts(req: PayloadRequest, cfg: StripeCheckoutConfig, ttlDays: number, now = new Date()): Promise<number> {
  const { payload } = req
  const old = await payload.find({
    collection: 'transactions' as never,
    where: { and: [{ status: { in: ['pending', 'failed', 'cancelled', 'expired'] } }, { order: { exists: false } }, { updatedAt: { less_than: new Date(now.getTime() - ttlDays * DAY).toISOString() } }] } as never,
    limit: 0,
    pagination: false,
    depth: 0,
    overrideAccess: true,
  })
  let deleted = 0
  for (const transaction of old.docs as unknown as Transaction[]) {
    try {
      if (transaction.status === 'pending' && !(await sessionExpired(payload, cfg, transaction))) continue
      const linked = await payload.find({ collection: cfg.ordersSlug as never, where: { transactions: { equals: transaction.id } } as never, limit: 1, depth: 0, overrideAccess: true })
      if (linked.docs.length) continue
      // the status condition skips one that changed since it was read (not atomic)
      const res = await payload.delete({ collection: 'transactions' as never, where: { and: [{ id: { equals: transaction.id } }, { status: { equals: transaction.status } }] } as never, overrideAccess: true })
      deleted += res.docs.length
      // a bulk delete reports failures instead of throwing
      if (res.errors.length) payload.logger.warn({ msg: 'An abandoned checkout could not be deleted', transaction: transaction.id, errors: res.errors })
    } catch (error) {
      payload.logger.warn({ err: error, msg: 'An abandoned checkout could not be deleted', transaction: transaction.id })
    }
  }
  return deleted
}

export const checkoutCleanupTask = (cfg: StripeCheckoutConfig, ttlDays: number): TaskConfig => ({
  slug: CLEANUP_CHECKOUTS_TASK,
  schedule: [{ cron: '53 3 * * *', queue: 'default' }],
  handler: async ({ req }: { req: PayloadRequest }) => ({ output: { deleted: await deleteAbandonedCheckouts(req, cfg, ttlDays) } }),
}) as unknown as TaskConfig
