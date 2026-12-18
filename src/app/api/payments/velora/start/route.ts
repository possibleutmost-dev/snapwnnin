import { NextResponse } from 'next/server'
import { findUserById } from '@/lib/users-store'
import { markPaymentFailed, recordPayment } from '@/lib/payments-store'
import { initializePayment, VeloraUncertainError } from '@/lib/velora'
import { getMinDeposit } from '@/lib/deposit-settings'

export const dynamic = 'force-dynamic'

interface Body {
  userId?: string
  amount?: number
  phone?: string
  network?: string // accepted but unused — Velora detects the network itself
}

/**
 * Ghana MoMo deposit via Velora's hosted OTP checkout: write the pending row
 * FIRST (their sheet: save the order before initializing, so a timed-out
 * initialize can still be verified by reference), initialize the collection,
 * and hand the browser the checkout_url where the player enters the SMS code
 * and approves. The verify poll, signed callback and reconcile sweep credit.
 */
export async function POST(request: Request) {
  let body: Body
  try {
    body = (await request.json()) as Body
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 })
  }

  const userId = (body.userId ?? '').trim()
  const amount = Number(body.amount)
  const phone = (body.phone ?? '').trim()

  if (!userId) return NextResponse.json({ error: 'userId required' }, { status: 400 })
  if (!Number.isFinite(amount) || amount <= 0) {
    return NextResponse.json({ error: 'amount must be > 0' }, { status: 400 })
  }
  if (!Number.isInteger(amount)) {
    // Velora only takes whole GHS amounts (confirmed live: "Enter a whole
    // amount from GHS 5 to GHS 1,500.").
    return NextResponse.json(
      { error: 'Enter a whole amount in GHS (no pesewas) for this deposit.' },
      { status: 400 },
    )
  }
  if (!phone) return NextResponse.json({ error: 'phone required' }, { status: 400 })

  const user = await findUserById(userId)
  if (!user) return NextResponse.json({ error: 'user not found' }, { status: 404 })
  if (user.currency !== 'GHS') {
    return NextResponse.json({ error: 'mobile money is Ghana-only' }, { status: 400 })
  }

  const minDeposit = await getMinDeposit(user.country)
  if (amount < minDeposit) {
    return NextResponse.json(
      { error: `minimum deposit is ${user.currency} ${minDeposit.toFixed(2)}` },
      { status: 400 },
    )
  }

  const reference = `VL-DEP-${userId.slice(0, 8)}-${Date.now()}`
  const origin = new URL(request.url).origin

  // Pending row BEFORE the initialize: if the call times out, the charge may
  // still exist on their side, and verification is by this reference.
  let rowId: string | null = null
  try {
    const row = await recordPayment({
      userId,
      reference,
      amount,
      type: 'deposit',
      status: 'pending',
      provider: 'velora',
      currency: user.currency,
      metadata: {
        flow: 'momo-velora',
        purpose: 'deposit',
        userName: user.name,
      },
    })
    rowId = row?.id ?? null
  } catch (e) {
    console.error('[velora/start] pending ledger write failed:', e)
    return NextResponse.json({ error: 'could not start your payment' }, { status: 500 })
  }

  let started
  try {
    started = await initializePayment({
      reference,
      amount,
      phone,
      customerName: user.name?.trim() || 'SnapWin Customer',
      callbackUrl: `${origin}/api/payments/velora/webhook`,
    })
  } catch (e) {
    console.error('[velora/start] initialize failed:', e)
    if (!(e instanceof VeloraUncertainError) && rowId) {
      // A definite refusal (validation, auth, limits): close the row so it
      // never clutters the pending queue. An UNCERTAIN outcome keeps the row
      // for the sweep to verify — their sheet forbids re-initializing.
      try {
        await markPaymentFailed(rowId, 'velora refused the initialize')
      } catch (err) {
        console.error('[velora/start] could not close refused row:', err)
      }
    }
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'could not start your payment' },
      { status: 502 },
    )
  }

  return NextResponse.json(
    {
      reference,
      status: 'started',
      redirect: started.checkoutUrl,
      instruction:
        'Enter the code Velora sent you by SMS on the secure page, then approve the charge on your phone.',
    },
    { status: 201 },
  )
}
