import { NextResponse } from 'next/server'
import { verifyAndCreditVelora } from '@/lib/velora-credit'

export const dynamic = 'force-dynamic'

/**
 * Deposit status poll — re-verifies against Velora's authenticated verify
 * endpoint (keyed on our reference) and credits (once) on a confirmed
 * success. Safe to call as often as the client polls; every path through it
 * is idempotent.
 */
export async function GET(request: Request) {
  const reference = new URL(request.url).searchParams.get('reference') ?? ''
  const result = await verifyAndCreditVelora(reference)
  return NextResponse.json(result)
}
