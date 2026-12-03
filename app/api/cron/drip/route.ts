/**
 * GET /api/cron/drip — every minute (Vercel Cron): due drip-campaign steps for every company, nothing else.
 * Kept apart from /api/cron/meta so sending never waits behind a long Meta sync; per-enrolment leases make an
 * overlap with meta's own drip pass (or the in-app tick) harmless. Needs `Authorization: Bearer $CRON_SECRET`.
 */
import { NextResponse } from 'next/server';
import { recordJobRejected, recordJobRun, summarize } from '@/server/platform/health';
import { safeEqual } from '@/server/core/utils';
import { runDripCron } from '@/server/modules/dripCampaigns';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Finish inside the minute, so runs never pile up. */
const BUDGET_MS = 50_000;

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || !safeEqual(req.headers.get('authorization') || '', `Bearer ${secret}`)) {
    await recordJobRejected('drip');
    return NextResponse.json({ status: 'error', code: 'AUTH_REQUIRED', message: 'Unauthorized' }, { status: 401 });
  }
  const started = Date.now();
  try {
    const data = await runDripCron(new Date(), BUDGET_MS);
    await recordJobRun('drip', started, true, Object.keys(data).length ? summarize(data) : 'nothing due');
    return NextResponse.json({ status: 'success', data });
  } catch (e: any) {
    console.error('[cron:drip]', e);
    await recordJobRun('drip', started, false, 'Drip cron failed', e?.message || String(e));
    return NextResponse.json({ status: 'error', code: 'INTERNAL', message: 'Drip cron failed' }, { status: 500 });
  }
}
