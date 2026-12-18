import { NextResponse } from 'next/server'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { verifyAndCreditVelora } from '@/lib/velora-credit'

export const dynamic = 'force-dynamic'

/**
 * Velora signed success callback, registered per-payment via callback_url:
 *   https://www.snapwwin.com/api/payments/velora/webhook
 *
 * The signature is X-AlphaPay-Signature: hex HMAC-SHA256 of the exact raw
 * request body, keyed with the MERCHANT SECRET (the same Bearer key), so the
 * body is read as RAW TEXT and never reserialized before verifying. There is
 * no timestamp in the scheme, so a replay of a genuine body verifies — which
 * is harmless, because the event is never trusted by itself: crediting goes
 * through verifyAndCreditVelora, which re-reads their authenticated verify
 * endpoint and is idempotent. Delivery is best effort; the reconcile sweep
 * is the real safety net.
 */
export async function POST(request: Request) {
  const secret = process.env.VELORA_SECRET_KEY?.trim() || process.env.POTPAY_SECRET_KEY?.trim()
  if (!secret) {
    // Refuse everything until the secret is configured — an unverifiable
    // callback must never be able to influence a wallet.
    console.error('[velora/webhook] VELORA_SECRET_KEY is not set')
    return NextResponse.json({ error: 'webhook not configured' }, { status: 503 })
  }

  const rawBody = await request.text()
  const signature = (request.headers.get('x-alphapay-signature') ?? '').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(signature)) {
    return NextResponse.json({ error: 'bad signature' }, { status: 401 })
  }

  const expected = createHmac('sha256', secret).update(rawBody).digest()
  const supplied = Buffer.from(signature, 'hex')
  if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) {
    return NextResponse.json({ error: 'bad signature' }, { status: 401 })
  }

  let event: { event?: string; data?: { reference?: string } }
  try {
    event = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 })
  }

  const reference = (event.data?.reference ?? '').trim()
  if (!reference) return NextResponse.json({ ok: true, skipped: 'no reference' })

  // Whatever the event claims, the verifier re-reads their API and acts on
  // the live status — so unknown event names route through it too.
  try {
    const result = await verifyAndCreditVelora(reference)
    return NextResponse.json({ ok: true, status: result.status })
  } catch (e) {
    console.error('[velora/webhook] verify failed:', e)
    return NextResponse.json({ error: 'verify failed' }, { status: 500 })
  }
}
