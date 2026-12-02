/** JustConnect AI call scores: attached to the call from the webhook event, caught up by the sync cursor, newest score wins. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: () => {} }));

import { startTestDb } from './helpers/mongo';
import { CFG } from '../server/core/config';
import { col } from '../server/core/db';
import { setSecret, settingsAll } from '../server/core/settings';
import type { Ctx } from '../server/core/auth';
import { attachJcScore, handleJcScored, ingestJcCall, sanitizeJcScore, syncJcScores, type JcCall } from '../server/modules/jcCalls';

let t: Awaited<ReturnType<typeof startTestDb>>;
let admin: Ctx;
let sent: Array<{ method: string; path: string }> = [];
let scorePages: any[][] = [];
let scoringForbidden = false;

const CALL = (id = 'jc-100'): JcCall => ({
  id, direction: 'inbound', status: 'answered', customer: '9876501234',
  agent: { id: 'ag1', name: 'Priya S', extension: '1002' },
  startedAt: '2026-11-24T09:38:57.410Z', endedAt: '2026-11-24T09:41:00.000Z', talkSeconds: 120, updatedAt: '2026-11-24T09:41:10.000Z',
});

const SCORE = (over: Record<string, unknown> = {}) => ({
  id: 'sc1', call: 'jc-100', scoredAt: '2026-11-24T09:42:31.118Z', startedAt: '2026-11-24T09:38:57.410Z',
  agent: { name: 'Priya S', extension: '1002' }, department: 'sales',
  score: 67, beforeDeductions: 82, grade: 'good', gradeLabel: 'Good', scriptAdherence: 80,
  criteria: [
    { key: 'understanding', label: 'Understanding the need', score: 9, weight: 12, why: 'Asked about needs first.' },
    { key: 'objections', label: 'Handling objections', score: null, weight: 12, why: 'No objection was raised.' },
  ],
  penalties: [{ key: 'false-promise', label: 'Unsupported promise', points: 15, quote: 'We will definitely have it ready.', why: 'Promised a date the agent could not confirm.' }],
  summary: 'The caller needs help after a fall.', coaching: 'Fix the exact visit time before ending the call.',
  ...over,
});

const callDoc = (jcId = 'jc-100') => col<any>(CFG.COLL.CALLS).then((c) => c.findOne({ provider: 'JustConnect', providerCallId: jcId }));

beforeAll(async () => {
  t = await startTestDb();
});
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 300));
  await t.stop();
});
beforeEach(async () => {
  await t.reset();
  admin = await t.ctx('Admin', 'Asha Admin');
  sent = [];
  scorePages = [];
  scoringForbidden = false;
  await setSecret('JUSTCONNECT_API_KEY', 'jc_key', admin);
  vi.stubGlobal('fetch', async (url: string, init: any = {}) => {
    const u = new URL(url);
    const path = u.pathname.replace('/api/v1', '');
    sent.push({ method: init.method || 'GET', path: path + u.search });
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/agents') return json(200, { items: [{ id: 'ag1', name: 'Priya S', role: 'agent', extension: '1002', email: 'p@x.in', loginId: 'P', status: 'online', canCallOut: true }] });
    if (path === '/call-scores') {
      if (scoringForbidden) return json(403, { error: 'AI call scoring is not part of your account.' });
      const page = Number(u.searchParams.get('page') || 1);
      return json(200, { items: scorePages[page - 1] || [], hasMore: page < scorePages.length });
    }
    if (path.startsWith('/call-logs/')) return json(200, { call: CALL(decodeURIComponent(path.split('/')[2])) });
    return json(404, { error: 'no' });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('sanitize', () => {
  it('keeps the guide shape, bounds the text, and keeps null for a criterion that did not apply', () => {
    const s = sanitizeJcScore(SCORE({ summary: 'x'.repeat(5000) }))!;
    expect(s).toMatchObject({ id: 'sc1', call: 'jc-100', score: 67, beforeDeductions: 82, grade: 'good', scriptAdherence: 80 });
    expect(s.criteria[1].score).toBeNull(); // "did not apply" stays null, never 0
    expect(s.summary.length).toBeLessThanOrEqual(1200);
    expect(sanitizeJcScore({ id: 'x' })).toBeNull(); // essentials missing
  });
});

describe('attaching', () => {
  it('saves the score on its call; a newer re-score replaces it, an older one does not', async () => {
    await ingestJcCall(CALL());
    expect((await attachJcScore(SCORE())).attached).toBe(true);
    expect((await callDoc())!.aiScore).toMatchObject({ id: 'sc1', score: 67, gradeLabel: 'Good' });

    await attachJcScore(SCORE({ score: 72, scoredAt: '2026-11-24T10:00:00.000Z' })); // re-scored later
    expect((await callDoc())!.aiScore.score).toBe(72);
    await attachJcScore(SCORE({ score: 10, scoredAt: '2026-11-24T09:00:00.000Z' })); // stale repeat
    expect((await callDoc())!.aiScore.score).toBe(72);
  });

  it('a score that beats the call sync ingests the call first, then attaches', async () => {
    const r = await handleJcScored(SCORE({ call: 'jc-200' }));
    expect(r.attached).toBe(true);
    const doc = await callDoc('jc-200');
    expect(doc).toBeTruthy(); // the call was fetched from /call-logs/{id} and saved
    expect(doc!.aiScore.id).toBe('sc1');
  });
});

describe('catch-up sync', () => {
  it('pages through /call-scores, saves every score, and moves the cursor to the newest scoredAt', async () => {
    await ingestJcCall(CALL('jc-100'));
    await ingestJcCall(CALL('jc-101'));
    // the default cursor starts 3 days back, so the fixtures must be newer than that
    const older = new Date(Date.now() - 2 * 3600_000).toISOString();
    const newest = new Date(Date.now() - 3600_000).toISOString();
    scorePages = [
      [SCORE({ id: 'sc1', call: 'jc-100', scoredAt: older })],
      [SCORE({ id: 'sc2', call: 'jc-101', scoredAt: newest })],
    ];
    const r = await syncJcScores();
    expect(r.saved).toBe(2);
    expect((await callDoc('jc-101'))!.aiScore.id).toBe('sc2');
    expect((await settingsAll()).jcScoresCursor).toBe(newest);
    expect(sent.filter((x) => x.path.startsWith('/call-scores')).length).toBe(2); // two pages
  });

  it('an account without scoring (403) is skipped quietly, and no cursor is written', async () => {
    scoringForbidden = true;
    const r = await syncJcScores();
    expect(r).toMatchObject({ saved: 0, skipped: 'no scoring' });
    expect((await settingsAll()).jcScoresCursor).toBeUndefined();
  });
});
