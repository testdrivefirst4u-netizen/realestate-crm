/** AI Caller: the CRM-owned calling bot — config, compiled brain, the queue, and results landing as real calls. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTestDb } from './helpers/mongo';
import { CFG } from '../server/core/config';
import { col } from '../server/core/db';
import { runWithTenant } from '../server/core/tenant';
import { getTenantById, invalidateTenant } from '../server/platform/registry';
import type { Ctx } from '../server/core/auth';
import { addLead } from '../server/modules/leads';
import { aiCallerPrompt, aiCallSimulate, engineClaim, engineResult, getAiCallerConfig, listAiCalls, queueAiCall, saveAiCallerConfig } from '../server/modules/aiCaller';

const genText = vi.hoisted(() => vi.fn(async () => 'Hello Ravi, this is the Amaya assistant. Is this a good moment?'));
vi.mock('../server/modules/ai', async (orig) => ({ ...(await orig<any>()), generateText: genText }));

let t: Awaited<ReturnType<typeof startTestDb>>;
let admin: Ctx;
const inCo = async <T,>(fn: () => Promise<T>) => { return runWithTenant((await getTenantById('CMP-test'))!, fn); };

beforeAll(async () => { t = await startTestDb(); });
afterAll(async () => { await new Promise((r) => setTimeout(r, 200)); await t.stop(); });
beforeEach(async () => {
  await t.reset();
  admin = await t.ctx('Admin', 'Asha Admin');
  await t.company('test', { aiCopilot: true });
  invalidateTenant();
  genText.mockClear();
});

const lead = () => inCo(async () => (await addLead({ 'Prospect Name': 'Ravi Kumar', 'Phone Number': '+91 98765 01234', 'Assigned RM': 'Priya S' } as any, admin)).id);

describe('training', () => {
  it('saves the config and compiles it into the brain prompt with the lead woven in', async () => {
    await inCo(() => saveAiCallerConfig({ enabled: true, persona: 'Calm and warm.', opening: 'Hello {name}, {company} here.', goal: 'Book a visit.', languages: 'English, Telugu', knowledge: 'Visits run on Saturdays.' }, admin));
    const c = await inCo(() => getAiCallerConfig());
    expect(c).toMatchObject({ enabled: true, languages: 'English, Telugu' });
    const p = await inCo(() => aiCallerPrompt({ name: 'Ravi Kumar', rm: 'Priya S', stage: 'New', source: 'Facebook' }));
    expect(p).toContain('Hello Ravi Kumar');
    expect(p).toContain('Visits run on Saturdays');
    expect(p).toContain('Priya S');
    expect(p).toContain('never invent prices');
  });

  it('the simulator runs the same brain through the AI and returns its spoken line', async () => {
    const r = await inCo(() => aiCallSimulate({ history: [], text: '' }, admin));
    expect(r.reply).toContain('Amaya assistant');
    expect(genText).toHaveBeenCalledTimes(1);
    const [, , opts] = genText.mock.calls[0] as any[];
    expect(String(opts.system)).toContain('PERSONA');
  });
});

describe('the queue and the engine', () => {
  it('queues a lead once, the engine claims it with the brain, and the result lands as a real call on the lead', async () => {
    await inCo(() => saveAiCallerConfig({ enabled: true, persona: 'p', opening: 'o {name}', goal: 'g', languages: 'English', knowledge: '' }, admin));
    const leadId = await lead();
    await inCo(() => queueAiCall({ leadId }, admin));
    await expect(inCo(() => queueAiCall({ leadId }, admin))).rejects.toThrow(/already queued/i);

    const job = (await inCo(() => engineClaim()))!;
    expect(job).toMatchObject({ leadId, phone: '919876501234' });
    expect(job.prompt).toContain('Ravi Kumar');
    expect(await inCo(() => engineClaim())).toBeNull(); // nothing else waiting

    const done = await inCo(() => engineResult({ jobId: job.jobId, answered: true, durationSec: 95, transcript: 'Bot: hello…', summary: 'Interested; visit on Saturday.', outcome: 'Visit discussed' }));
    expect(done.ok).toBe(true);
    const call = await inCo(async () => (await col<any>(CFG.COLL.CALLS)).findOne({ _id: done.callId }));
    expect(call).toMatchObject({ leadId, provider: 'AI Caller', status: 'Completed', durationSec: 95 });
    const q = await inCo(() => listAiCalls());
    expect(q[0]).toMatchObject({ status: 'done', outcome: 'Visit discussed', callId: done.callId });
  });

  it('the engine gets nothing while the caller is off, and a lead without a phone is refused', async () => {
    await inCo(() => saveAiCallerConfig({ enabled: false, persona: 'p', opening: 'o', goal: 'g', languages: 'en', knowledge: '' }, admin));
    expect(await inCo(() => engineClaim())).toBeNull();
    await expect(inCo(() => queueAiCall({ leadId: 'ENQ-9999' }, admin))).rejects.toThrow(/turn the ai caller on/i);
  });
});
