import { NextResponse } from 'next/server'
import { listPaymentsForUser } from '@/lib/payments-store'
import { verifyAndCreditVelora } from '@/lib/velora-credit'

export const dynamic = 'force-dynamic'

/**
 * Safety net: re-check the user's recent pending Velora deposits and credit
 * any that settled while they were away. Called on account-page load.
 *
 * This matters more than usual for Velora: the player completes the charge
 * on THEIR checkout page and then walks back to us by hand, so the sweep is
 * the normal crediting path when the callback is delayed or undelivered.
 *
 * Idempotent — verifyAndCreditVelora guards against double-credit.
 */
export async function POST(request: Request) {
  let body: { userId?: string }
  try {
    body = (await request.json()) as { userId?: string }
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 })
  }
  const userId = (body.userId ?? '').trim()
  if (!userId) return NextResponse.json({ error: 'userId required' }, { status: 400 })

  let payments
  try {
    payments = await listPaymentsForUser(userId)
  } catch (e) {
    console.error('[velora/reconcile] list failed:', e)
    return NextResponse.json({ credited: 0, checked: 0 })
  }

  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  const pending = payments.filter(
    (p) =>
      p.type === 'deposit' &&
      p.provider === 'velora' &&
      p.status === 'pending' &&
      new Date(p.createdAt).getTime() >= cutoff,
  )

  let credited = 0
  for (const p of pending) {
    try {
      const r = await verifyAndCreditVelora(p.reference)
      if (r.status === 'success' || r.status === 'already-credited') credited++
    } catch {
      /* skip; will retry on next load */
    }
  }

  return NextResponse.json({ credited, checked: pending.length })
}
