/**
 * AI Caller voice engine — the small always-on service YOU run (see README.md).
 * Loop: claim the next queued call from the CRM → make the call → report the result to the CRM.
 *
 * Out of the box it runs in DRY-RUN (no telephony): claims jobs, prints the brain prompt, reports "not answered".
 * Wire `connectCall()` to Exotel + Gemini Live to go live; nothing else changes.
 */
const CRM_URL = (process.env.CRM_URL || '').replace(/\/+$/, '');
const SECRET = process.env.AICALL_ENGINE_SECRET || '';
const COMPANY = process.env.COMPANY_ID || '';
const POLL_MS = Number(process.env.POLL_MS || 15000);

if (!CRM_URL || !SECRET || !COMPANY) {
  console.error('Set CRM_URL, AICALL_ENGINE_SECRET and COMPANY_ID. See README.md');
  process.exit(1);
}

const api = async (body) => {
  const res = await fetch(`${CRM_URL}/api/engine/aicall?company=${encodeURIComponent(COMPANY)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${json?.message || ''}`);
  return json.data;
};

/**
 * THE integration point. Dial `phone`, run the conversation from `job.prompt` (system instruction), and resolve
 * with the outcome. Bridge: Exotel voice stream (WebSocket of call audio) ⇄ Gemini Live realtime session using
 * process.env.GEMINI_API_KEY. Until then: dry-run.
 */
async function connectCall(job) {
  console.log(`\n—— DRY RUN: would call +${job.phone} (lead ${job.leadId}) ——`);
  console.log('Brain prompt the bot would speak from:\n');
  console.log(job.prompt.slice(0, 1500) + (job.prompt.length > 1500 ? '\n…' : ''));
  console.log('\n—— wire connectCall() to Exotel + Gemini Live to make this real ——\n');
  return { answered: false, durationSec: 0, transcript: '', summary: 'Dry run — no telephony configured yet.', outcome: 'Dry run' };
}

async function tick() {
  const job = await api({ op: 'claim' });
  if (!job) return false;
  console.log(`claimed ${job.jobId} → +${job.phone}`);
  let result;
  try {
    result = await connectCall(job);
  } catch (e) {
    result = { answered: false, durationSec: 0, transcript: '', summary: '', outcome: `Engine error: ${String(e.message || e).slice(0, 200)}` };
  }
  await api({ op: 'result', jobId: job.jobId, ...result });
  console.log(`reported ${job.jobId}: ${result.outcome}`);
  return true;
}

console.log(`AI Caller engine → ${CRM_URL} (company ${COMPANY}), polling every ${POLL_MS / 1000}s`);
(async function loop() {
  for (;;) {
    try {
      // drain the queue, then sleep
      while (await tick()) { /* next job */ }
    } catch (e) {
      console.error('tick failed:', String(e.message || e));
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
})();
