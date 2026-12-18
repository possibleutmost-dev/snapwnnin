// Verify-then-credit for Velora Ghana MoMo deposits.
//
// Velora's verify endpoint is keyed on OUR reference, so the pending row's
// reference is the only handle needed. The wallet moves ONLY when their
// authenticated verify endpoint reports status "success" — their sheet is
// explicit that an accepted initialization, a correct OTP, a redirect or a
// callback is a claim, not proof. Idempotent via markPaymentResolved.

import { findPaymentByReference, markPaymentFailed, markPaymentResolved } from '@/lib/payments-store'
import { verifyPayment } from '@/lib/velora'
import { applyDepositCredit } from '@/lib/deposit-credit'

export interface VeloraCreditResult {
  status: string
  ok: boolean
  reference: string
}

export async function verifyAndCreditVelora(ref: string): Promise<VeloraCreditResult> {
  const reference = (ref ?? '').trim()
  if (!reference) return { status: 'missing-reference', ok: false, reference }

  const pending = await findPaymentByReference(reference)
  if (!pending) return { status: 'unknown-reference', ok: false, reference }
  if (pending.status === 'success') return { status: 'already-credited', ok: true, reference }

  const outcome = await verifyPayment(reference)
  if (outcome.status === 'failed') {
    // Close it, or it is swept again on every account-page load and sits in
    // the operator's pending queue for ever looking like an unapproved
    // charge. The player retries as a NEW reference, never this one.
    try {
      await markPaymentFailed(pending.id, 'velora reported the collection failed')
    } catch (e) {
      console.error('[velora-credit] could not close failed payment:', e)
    }
    return { status: 'failed', ok: false, reference }
  }
  if (outcome.status !== 'successful') return { status: 'pending', ok: false, reference }

  // Guard the amount and currency before anything moves — their sheet says
  // to require the exact gross amount and GHS before crediting.
  if (outcome.paidCurrency && pending.currency && outcome.paidCurrency !== pending.currency) {
    return { status: 'currency-mismatch', ok: false, reference }
  }
  if (typeof outcome.paidAmount === 'number' && outcome.paidAmount + 0.01 < pending.amount) {
    return { status: 'amount-mismatch', ok: false, reference }
  }
  if (!pending.userId) return { status: 'no-user', ok: false, reference }

  try {
    const resolved = await markPaymentResolved(pending.id, 'velora auto-verify')
    if (!resolved) return { status: 'already-credited', ok: true, reference }
    await applyDepositCredit(pending.userId, pending.amount, { reference })
  } catch (e) {
    console.error('[velora-credit] credit pipeline failed:', e)
    return { status: 'credit-failed', ok: false, reference }
  }
  return { status: 'success', ok: true, reference }
}
