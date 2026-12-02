/** Team Chat: private 1:1 messages between teammates — unread counts, read marks, presence from sessions, lead sharing. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestDb } from './helpers/mongo';
import { CFG } from '../server/core/config';
import { col } from '../server/core/db';
import { createUser, login, validateSession, type Ctx } from '../server/core/auth';
import { teamChatPeople, teamChatSend, teamChatThread, teamChatUnread } from '../server/modules/teamChat';

let t: Awaited<ReturnType<typeof startTestDb>>;
let asha: Ctx; // Admin
let ravi: Ctx; // Agent
let meera: Ctx; // Agent

const id = (c: Ctx) => c.user!.id;
const session = (userId: string, agoMs: number, endedReason?: string) =>
  col<any>(CFG.COLL.SESSIONS).then((c) => c.insertOne({ tokenHash: 'h' + Math.random(), userId, createdAt: new Date(), expiresAt: new Date(Date.now() + 3600e3), lastSeen: new Date(Date.now() - agoMs), userAgent: 'vitest', ip: '::1', ...(endedReason ? { endedReason } : {}) }));

beforeAll(async () => {
  t = await startTestDb();
});
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 300));
  await t.stop();
});
beforeEach(async () => {
  await t.reset();
  asha = await t.ctx('Admin', 'Asha Admin');
  ravi = await t.ctx('RM', 'Ravi Kumar');
  meera = await t.ctx('RM', 'Meera Shah');
});

describe('sending and reading', () => {
  it('delivers a message, counts it unread, and marks it Seen when the other person opens the thread', async () => {
    const { message } = await teamChatSend({ to: id(ravi), text: 'Site visit at 4pm?' }, asha);
    expect(message).toMatchObject({ text: 'Site visit at 4pm?', mine: true, readAt: '' });

    expect((await teamChatUnread(ravi)).unread).toBe(1);
    expect((await teamChatUnread(asha)).unread).toBe(0);

    // Ravi opens the thread: he sees the message and it becomes read
    const his = await teamChatThread({ withId: id(asha) }, ravi);
    expect(his.messages).toHaveLength(1);
    expect(his.messages[0]).toMatchObject({ text: 'Site visit at 4pm?', mine: false });
    expect((await teamChatUnread(ravi)).unread).toBe(0);

    // Asha now sees the Seen mark
    const hers = await teamChatThread({ withId: id(ravi) }, asha);
    expect(hers.messages[0].mine).toBe(true);
    expect(hers.messages[0].readAt).not.toBe('');
  });

  it('keeps conversations private: a thread only ever contains the two participants', async () => {
    await teamChatSend({ to: id(ravi), text: 'between asha and ravi' }, asha);
    await teamChatSend({ to: id(meera), text: 'between asha and meera' }, asha);
    const meeraSees = await teamChatThread({ withId: id(asha) }, meera);
    expect(meeraSees.messages.map((m) => m.text)).toEqual(['between asha and meera']);
    const raviWithMeera = await teamChatThread({ withId: id(meera) }, ravi);
    expect(raviWithMeera.messages).toHaveLength(0);
  });

  it('refuses a message to yourself, to nobody, to an unknown or disabled account, and an empty one', async () => {
    await expect(teamChatSend({ to: id(asha), text: 'hi' }, asha)).rejects.toThrow(/yourself/i);
    await expect(teamChatSend({ text: 'hi' }, asha)).rejects.toThrow(/pick a person/i);
    await expect(teamChatSend({ to: 'USR-9999', text: 'hi' }, asha)).rejects.toThrow(/not on your team/i);
    await expect(teamChatSend({ to: id(ravi) }, asha)).rejects.toThrow(/write a message/i);
    await (await col<any>(CFG.COLL.USERS)).updateOne({ _id: id(ravi) }, { $set: { status: 'Disabled' } });
    await expect(teamChatSend({ to: id(ravi), text: 'hi' }, asha)).rejects.toThrow(/disabled/i);
  });

  it('a shared lead rides on the message (and a made-up lead id is refused)', async () => {
    await (await col<any>(CFG.COLL.LEADS)).insertOne({ _id: 'ENQ-0001', name: 'Mr Buyer' });
    const { message } = await teamChatSend({ to: id(ravi), leadId: 'ENQ-0001' }, asha);
    expect(message.leadId).toBe('ENQ-0001');
    await expect(teamChatSend({ to: id(ravi), leadId: 'ENQ-NOPE' }, asha)).rejects.toThrow(/lead no longer exists/i);
    const his = await teamChatThread({ withId: id(asha) }, ravi);
    expect(his.messages[0].leadId).toBe('ENQ-0001');
  });
});

describe('the people list', () => {
  it('shows everyone but me with unread counts and the last line, unread conversations first', async () => {
    await teamChatSend({ to: id(asha), text: 'first' }, ravi);
    await teamChatSend({ to: id(asha), text: 'are you free?' }, ravi);
    const people = await teamChatPeople(asha);
    expect(people.map((p) => p.id)).not.toContain(id(asha));
    const raviRow = people.find((p) => p.id === id(ravi))!;
    expect(raviRow).toMatchObject({ unread: 2, lastText: 'are you free?', lastFromMe: false });
    expect(people[0].id).toBe(id(ravi)); // the unread conversation sorts to the top
    const meeraRow = people.find((p) => p.id === id(meera))!;
    expect(meeraRow).toMatchObject({ unread: 0, lastText: '' });
  });

  it('presence comes from the session table: a fresh session is online, an old or ended one is not', async () => {
    await session(id(ravi), 30_000); // active half a minute ago → online
    await session(id(meera), 2 * 3600_000); // two hours ago → offline, but last seen is known
    const people = await teamChatPeople(asha);
    expect(people.find((p) => p.id === id(ravi))).toMatchObject({ online: true });
    const meeraRow = people.find((p) => p.id === id(meera))!;
    expect(meeraRow.online).toBe(false);
    expect(meeraRow.lastSeenAt).not.toBe('');

    await t.reset();
    asha = await t.ctx('Admin', 'Asha Admin');
    ravi = await t.ctx('RM', 'Ravi Kumar');
    await session(id(ravi), 30_000, 'ended_by_user'); // signed out → not online
    const again = await teamChatPeople(asha);
    expect(again.find((p) => p.id === id(ravi))!.online).toBe(false);
  });

  it('using the CRM keeps a long-lived session online: validateSession refreshes last seen (regression)', async () => {
    await createUser({ name: 'Priya S', email: 'priya@test.local', password: 'correct-horse-1', role: 'RM', mustChangePassword: false }, null);
    const r = await login('priya@test.local', 'correct-horse-1', { userAgent: 'vitest', ip: '::1' });
    // the session is weeks from expiring, so the sliding-expiry branch does not run; last seen must still refresh
    await (await col<any>(CFG.COLL.SESSIONS)).updateMany({}, { $set: { lastSeen: new Date(Date.now() - 2 * 3600_000), lastActive: new Date(Date.now() - 2 * 3600_000) } });
    const before = await teamChatPeople(asha);
    expect(before.find((p) => p.name === 'Priya S')!.online).toBe(false);
    await validateSession(r.token); // any request from her browser (a poll, a click)
    const after = await teamChatPeople(asha);
    expect(after.find((p) => p.name === 'Priya S')!.online).toBe(true);
  });
});
