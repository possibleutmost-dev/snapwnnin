// Velora (marketpaygh.online) — Ghana MoMo collections via their hosted OTP
// checkout: we initialize the payment with the player's number + name, send
// the browser to the returned checkout_url (Velora sends an SMS code, the
// player confirms there, then approves the charge on their handset), and the
// verify endpoint, signed callback and reconcile sweep confirm and credit.
//
// Contract points that matter here (from their integration sheet — no public
// docs site):
//   - Base is https://elsemat.marketpaygh.online/api (alternate:
//     https://velora.marketpaygh.online/api). Keep the trailing slash on each
//     endpoint path.
//   - Auth is `Authorization: Bearer <merchant live secret>`; the same secret
//     keys the callback signature. Their sheet names the env POTPAY_SECRET_KEY
//     (Velora is the re-platformed PotPay), so both names are accepted.
//   - Amounts are DECIMAL STRINGS in major units, two places ("200.00"), GHS.
//   - The `domain` field must be a domain whitelisted on the merchant account.
//   - Initialization returns status "otp_required" + checkout_url and sends
//     ONLY an SMS code — it never charges. The charge happens on their page.
//   - Verify is GET /payments/verify/<OUR reference>/ — keyed on our own
//     reference, so no provider id needs to be stored.
//   - After a TIMEOUT the outcome is unknown: keep the original reference and
//     verify it; never automatically initialize again (their sheet is
//     explicit). The caller distinguishes that via VeloraUncertainError.
//   - A checkout redirect, accepted init or correct OTP is NOT success —
//     credit only on verify saying status "success".

const BASE = (process.env.VELORA_BASE_URL?.trim() || 'https://elsemat.marketpaygh.online/api').replace(/\/+$/, '')

function secretKey(): string {
  const key = process.env.VELORA_SECRET_KEY?.trim() || process.env.POTPAY_SECRET_KEY?.trim()
  if (!key) throw new Error('VELORA_SECRET_KEY must be configured')
  return key
}

/** The domain whitelisted on the Velora merchant account. */
function approvedDomain(): string {
  return process.env.VELORA_DOMAIN?.trim() || 'www.snapwwin.com'
}

/** True when the deployment can talk to Velora at all. */
export function veloraConfigured(): boolean {
  return Boolean(process.env.VELORA_SECRET_KEY?.trim() || process.env.POTPAY_SECRET_KEY?.trim())
}

/**
 * Thrown when the initialize outcome is UNKNOWN (timeout / connection cut
 * mid-flight): the pending row must be kept so the sweep can verify the
 * original reference — their sheet forbids auto-creating another charge.
 */
export class VeloraUncertainError extends Error {}

function messageFrom(json: unknown): string | undefined {
  if (!json || typeof json !== 'object') return undefined
  const rec = json as Record<string, unknown>
  if (typeof rec.detail === 'string') return rec.detail
  const err = rec.error
  if (err && typeof err === 'object' && typeof (err as Record<string, unknown>).message === 'string') {
    return (err as Record<string, unknown>).message as string
  }
  if (typeof rec.message === 'string') return rec.message
  return undefined
}

export interface VeloraStart {
  /** Their hosted OTP checkout page — the browser must navigate there. */
  checkoutUrl: string
}

/**
 * Initialize a collection: Velora texts the player an SMS code and returns
 * the checkout_url where they enter it and approve. No money moves here.
 *
 * Throws with a message fit for the screen; a VeloraUncertainError means the
 * caller must KEEP the pending row for verification instead of failing it.
 */
export async function initializePayment(input: {
  reference: string
  amount: number // major units (GHS)
  phone: string
  customerName: string
  callbackUrl?: string
}): Promise<VeloraStart> {
  let res: Response
  try {
    res = await fetch(`${BASE}/payments/initialize/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        reference: input.reference,
        amount: input.amount.toFixed(2),
        currency: 'GHS',
        domain: approvedDomain(),
        phone_number: input.phone,
        customer_name: input.customerName,
        ...(input.callbackUrl ? { callback_url: input.callbackUrl } : {}),
      }),
      cache: 'no-store',
      // Their sheet: allow up to 60s for initialization; a timeout is an
      // UNKNOWN outcome, not a failure.
      signal: AbortSignal.timeout(60_000),
    })
  } catch (e) {
    console.error('[velora] initialize unreachable/timed out:', e)
    throw new VeloraUncertainError('The payment service is busy. Please try again in a minute.')
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null

  if (!res.ok) {
    const msg = messageFrom(json)
    console.error('[velora] initialize refused', res.status, msg)
    if (res.status === 401 || res.status === 403) {
      // Credentials, approval or domain whitelist — our problem, nothing the
      // player can act on.
      throw new Error('Deposits are being set up. Please try again shortly.')
    }
    if (res.status === 409) {
      // Duplicate reference — ours are timestamped so this should not
      // happen; treat as uncertain and let the sweep verify.
      throw new VeloraUncertainError('The payment service is busy. Please try again in a minute.')
    }
    if (res.status === 429) {
      throw new Error('The payment service is busy. Please wait a moment and try again.')
    }
    if (res.status >= 500) {
      // 502/503: an upstream response could not be confirmed — unknown, keep
      // the reference and verify.
      throw new VeloraUncertainError('The payment service is busy. Please try again in a minute.')
    }
    // 400: their validation message is written for humans — show it.
    throw new Error(msg || 'Could not start your payment. Please try again.')
  }

  const data = (json?.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : json) ?? {}
  const checkoutUrl = typeof data.checkout_url === 'string' ? data.checkout_url : ''
  if (!checkoutUrl) {
    console.error('[velora] initialize answered without a checkout_url', json)
    throw new VeloraUncertainError('Could not start your payment. Please try again.')
  }
  return { checkoutUrl }
}

export type VeloraStatus = 'pending' | 'successful' | 'failed'

export interface VeloraOutcome {
  status: VeloraStatus
  /** The gross amount they have on record, major units. */
  paidAmount?: number
  paidCurrency?: string
}

/**
 * Ask Velora what became of a collection, by OUR reference.
 *
 * Only status "success" is money moved; "failed" means no credit; anything
 * else (pending, otp_required, …) means keep waiting. Never throws — a poll
 * that cannot reach them is "still pending".
 */
export async function verifyPayment(reference: string): Promise<VeloraOutcome> {
  if (!veloraConfigured() || !reference) return { status: 'pending' }
  try {
    const res = await fetch(`${BASE}/payments/verify/${encodeURIComponent(reference)}/`, {
      headers: { Authorization: `Bearer ${secretKey()}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    })
    if (res.status === 404) return { status: 'pending' }
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null
    const data = (json?.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : json) ?? {}
    const raw = String(data.status ?? '').toLowerCase()

    const confirmed = raw === 'success' || raw === 'succeeded' || raw === 'successful'
    const failed = raw === 'failed' || raw === 'cancelled' || raw === 'canceled' || raw === 'expired'
    if (!confirmed && !failed && raw && !['pending', 'processing', 'otp_required'].includes(raw)) {
      console.warn('[velora] unknown verify status', raw, JSON.stringify(json))
    }

    const amount = Number(data.amount)
    return {
      status: confirmed ? 'successful' : failed ? 'failed' : 'pending',
      paidAmount: Number.isFinite(amount) && amount > 0 ? amount : undefined,
      paidCurrency: typeof data.currency === 'string' ? data.currency.toUpperCase() : undefined,
    }
  } catch (e) {
    console.error('[velora] verify threw', e)
    return { status: 'pending' }
  }
}
