/**
 * POST /api/engine/aicall?company=<companyId> — the AI Caller voice engine's two calls (voice-agent/ service):
 *   { op: "claim" }  → the next queued call with the compiled brain prompt (null when none / feature off)
 *   { op: "result", jobId, answered, durationSec, transcript, summary, outcome } → recorded on the lead
 * Auth: `Authorization: Bearer $AICALL_ENGINE_SECRET` (set the same value on the CRM and the engine).
 */
import { NextResponse } from 'next/server';
import { runWithTenant } from '@/server/core/tenant';
import { safeEqual } from '@/server/core/utils';
import { getTenantById } from '@/server/platform/registry';
import { engineClaim, engineResult } from '@/server/modules/aiCaller';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: Request) {
  const secret = process.env.AICALL_ENGINE_SECRET?.trim();
  if (!secret || !safeEqual(req.headers.get('authorization') || '', `Bearer ${secret}`)) {
    return NextResponse.json({ status: 'error', code: 'AUTH_REQUIRED', message: 'Unauthorized' }, { status: 401 });
  }
  const companyId = new URL(req.url).searchParams.get('company') || '';
  const tenant = await getTenantById(companyId);
  if (!tenant || tenant.status !== 'Active') return NextResponse.json({ status: 'error', code: 'NOT_FOUND', message: 'Unknown company' }, { status: 404 });
  if (!(tenant.features as any)?.aiCopilot) return NextResponse.json({ status: 'error', code: 'FORBIDDEN', message: "AI features are not in this company's plan" }, { status: 403 });
  let body: any = {};
  try { body = await req.json(); } catch { /* empty body */ }
  try {
    const data = await runWithTenant(tenant, async () => {
      if (body?.op === 'claim') return engineClaim();
      if (body?.op === 'result') return engineResult(body);
      throw new Error('op must be "claim" or "result"');
    });
    return NextResponse.json({ status: 'success', data });
  } catch (e: any) {
    const message = String(e?.message || e);
    return NextResponse.json({ status: 'error', code: e?.code || 'INTERNAL', message }, { status: e?.code === 'NOT_FOUND' ? 404 : 400 });
  }
}
