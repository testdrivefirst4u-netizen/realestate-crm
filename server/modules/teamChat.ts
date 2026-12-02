/**
 * Team Chat — private 1:1 messages between the company's own people (like Zoho Cliq, inside the CRM).
 *
 * What makes it CRM-native rather than a generic messenger:
 * - presence comes from the session table (anyone with the CRM open is simply "online" — nothing to toggle);
 * - a message can carry a lead, which the other side opens in one tap;
 * - reading a thread marks it read, and the sender sees "Seen".
 *
 * Messages are only ever readable by their two participants (every query is pinned to the signed-in user's id).
 * No events or audit entries are written for message content — private chats stay out of the company-wide feeds;
 * a realtime nudge (no content) tells open tabs to re-poll.
 */
import { after } from 'next/server';
import type { ActionMap } from '../core/actions';
import { photoValue, type Ctx } from '../core/auth';
import { CFG } from '../core/config';
import { col } from '../core/db';
import { fail } from '../core/errors';
import { publishRealtime } from '../core/realtime';
import { currentTenant, runWithTenant, tenantKey } from '../core/tenant';
import { shortId, str, truncate } from '../core/utils';
import { sendPush } from './push';

const MAX_TEXT = 2000;
const THREAD_LIMIT = 200;
/** A person counts as online when any of their devices talked to the server this recently. */
const ONLINE_MS = 3 * 60_000;
/** Sessions older than this are ignored when working out "last seen" (keeps the query small). */
const SEEN_WINDOW_MS = 30 * 86_400_000;

interface TeamMsgDoc { _id: string; pair: string; from: string; to: string; text: string; leadId?: string; at: Date; readAt?: Date | null }
interface UserRow { _id: string; name: string; role: string; status: string; avatar?: string; support?: boolean }
interface SessionRow { userId: string; lastSeen?: Date; lastActive?: Date; endedReason?: string }

const msgs = () => col<TeamMsgDoc>('teamMessages');
/** The two user ids in a fixed order — one key per conversation whoever wrote first. */
const pairOf = (a: string, b: string) => [a, b].sort().join('|');

const teamChatIndex = new Map<string, Promise<unknown>>();
async function ensureIndexes(): Promise<void> {
  const k = tenantKey();
  if (!teamChatIndex.has(k)) {
    teamChatIndex.set(k, msgs().then(async (c) => {
      await c.createIndex({ pair: 1, at: -1 });
      await c.createIndex({ to: 1, readAt: 1 });
    }).catch((e) => { teamChatIndex.delete(k); console.error('[teamChat] index', e?.message); }));
  }
  await teamChatIndex.get(k);
}

const meId = (ctx: Ctx): string => {
  const id = str(ctx.user?.id);
  if (!id) throw fail('AUTH_REQUIRED', 'Please sign in');
  return id;
};

export interface TeamChatPerson {
  id: string; name: string; role: string; avatar: string;
  online: boolean;
  /** ISO time of their last activity on any device ('' when never seen). */
  lastSeenAt: string;
  /** Messages from them that I have not read yet. */
  unread: number;
  /** The conversation's latest line ('' when we have never chatted). */
  lastText: string;
  lastAt: string;
  lastFromMe: boolean;
}

export interface TeamChatMessage { id: string; from: string; text: string; leadId: string; at: string; readAt: string; mine: boolean }

/** When was each user last active, and are they online now — from the session table (no toggle to forget). */
async function presenceByUser(): Promise<Map<string, { online: boolean; lastSeenAt: Date }>> {
  const now = Date.now();
  const rows = await (await col<SessionRow>(CFG.COLL.SESSIONS))
    .find({ lastSeen: { $gt: new Date(now - SEEN_WINDOW_MS) } } as any, { projection: { userId: 1, lastSeen: 1, lastActive: 1, endedReason: 1 } })
    .toArray();
  const out = new Map<string, { online: boolean; lastSeenAt: Date }>();
  for (const s of rows) {
    const seen = new Date(Math.max(s.lastSeen?.getTime() || 0, s.lastActive?.getTime() || 0));
    const online = !s.endedReason && now - seen.getTime() < ONLINE_MS;
    const prev = out.get(s.userId);
    if (!prev || seen > prev.lastSeenAt || (online && !prev.online)) out.set(s.userId, { online: online || !!prev?.online, lastSeenAt: prev && prev.lastSeenAt > seen ? prev.lastSeenAt : seen });
  }
  return out;
}

/** Everyone I can message: the team with presence, my unread count from each and our conversation's last line. */
export async function teamChatPeople(ctx: Ctx): Promise<TeamChatPerson[]> {
  const me = meId(ctx);
  await ensureIndexes();
  const [users, presence, unreadRows, lastRows] = await Promise.all([
    (await col<UserRow>(CFG.COLL.USERS)).find({ support: { $ne: true }, status: { $ne: 'Disabled' }, _id: { $ne: me } } as any, { projection: { name: 1, role: 1, avatar: 1 } }).sort({ name: 1 }).toArray(),
    presenceByUser(),
    (await msgs()).aggregate<{ _id: string; n: number }>([{ $match: { to: me, readAt: null } }, { $group: { _id: '$from', n: { $sum: 1 } } }]).toArray(),
    (await msgs()).aggregate<{ _id: string; text: string; leadId?: string; at: Date; from: string }>([
      { $match: { $or: [{ from: me }, { to: me }] } },
      { $sort: { at: -1 } },
      { $group: { _id: '$pair', text: { $first: '$text' }, leadId: { $first: '$leadId' }, at: { $first: '$at' }, from: { $first: '$from' } } },
    ]).toArray(),
  ]);
  const unread = new Map(unreadRows.map((r) => [r._id, r.n]));
  const last = new Map(lastRows.map((r) => [r._id, r]));
  const rows: TeamChatPerson[] = users.map((u) => {
    const p = presence.get(u._id);
    const l = last.get(pairOf(me, u._id));
    return {
      id: u._id, name: u.name, role: str(u.role) || 'RM', avatar: photoValue(u.avatar),
      online: !!p?.online,
      lastSeenAt: p?.lastSeenAt ? p.lastSeenAt.toISOString() : '',
      unread: unread.get(u._id) || 0,
      lastText: l ? (l.text || (l.leadId ? 'Shared a lead' : '')) : '',
      lastAt: l?.at ? l.at.toISOString() : '',
      lastFromMe: !!l && l.from === me,
    };
  });
  // unread conversations first, then by most recent message, then online people, then by name
  return rows.sort((a, b) => (b.unread && !a.unread ? 1 : a.unread && !b.unread ? -1 : 0) || (b.lastAt || '').localeCompare(a.lastAt || '') || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

const serialize = (m: TeamMsgDoc, me: string): TeamChatMessage => ({
  id: m._id, from: m.from, text: m.text, leadId: m.leadId || '', at: m.at.toISOString(), readAt: m.readAt ? m.readAt.toISOString() : '', mine: m.from === me,
});

/**
 * The conversation with one person (oldest first). Fetching it marks their messages to me as read.
 * With `since`, only messages after that time are returned (the polling path).
 */
export async function teamChatThread(d: { withId?: string; since?: string }, ctx: Ctx): Promise<{ messages: TeamChatMessage[] }> {
  const me = meId(ctx);
  const other = str(d?.withId);
  if (!other || other === me) throw fail('VALIDATION', 'Pick a person to chat with.');
  await ensureIndexes();
  const pair = pairOf(me, other);
  const since = d?.since ? new Date(d.since) : null;
  const c = await msgs();
  const rows = since && !Number.isNaN(since.getTime())
    ? await c.find({ pair, at: { $gt: since } }).sort({ at: 1 }).limit(THREAD_LIMIT).toArray()
    : (await c.find({ pair }).sort({ at: -1 }).limit(THREAD_LIMIT).toArray()).reverse();
  const r = await c.updateMany({ pair, to: me, readAt: null }, { $set: { readAt: new Date() } });
  if (r.modifiedCount) void publishRealtime('team_chat_read', 'TeamChat', pair).catch(() => undefined);
  return { messages: rows.map((m) => serialize(m, me)) };
}

/** Send a message (text, a lead, or both) to one teammate. */
export async function teamChatSend(d: { to?: string; text?: string; leadId?: string }, ctx: Ctx): Promise<{ message: TeamChatMessage }> {
  const me = meId(ctx);
  const to = str(d?.to);
  const text = truncate(str(d?.text).trim(), MAX_TEXT);
  const leadId = str(d?.leadId);
  if (!to) throw fail('VALIDATION', 'Pick a person to send to.');
  if (to === me) throw fail('VALIDATION', 'That would be a message to yourself.');
  if (!text && !leadId) throw fail('VALIDATION', 'Write a message first.');
  const target = await (await col<UserRow>(CFG.COLL.USERS)).findOne({ _id: to, support: { $ne: true } } as any, { projection: { status: 1 } });
  if (!target) throw fail('NOT_FOUND', 'That person is not on your team.');
  if (target.status === 'Disabled') throw fail('VALIDATION', 'That account is disabled.');
  if (leadId && !(await (await col(CFG.COLL.LEADS)).findOne({ _id: leadId } as any, { projection: { _id: 1 } }))) throw fail('NOT_FOUND', 'That lead no longer exists.');
  await ensureIndexes();
  const doc: TeamMsgDoc = { _id: shortId('TM'), pair: pairOf(me, to), from: me, to, text, ...(leadId ? { leadId } : {}), at: new Date(), readAt: null };
  await (await msgs()).insertOne(doc);
  void publishRealtime('team_chat', 'TeamChat', doc.pair).catch(() => undefined);
  // a phone/desktop notification for the receiver, like WhatsApp's — after the response, so the sender never waits.
  // One notification per conversation (tag): a newer message replaces the last, not a pile.
  const t = currentTenant();
  const payload = { title: str(ctx.user?.name) || 'Team Chat', body: text || 'Shared a lead with you', url: '/teamchat', tag: `teamchat-${doc.pair}` };
  const notify = () => (t ? runWithTenant(t, () => sendPush([to], payload)) : sendPush([to], payload)).catch(() => undefined);
  try { after(notify); } catch { void notify(); }
  return { message: serialize(doc, me) };
}

/** How many messages are waiting for me in all conversations — the sidebar badge. */
export async function teamChatUnread(ctx: Ctx): Promise<{ unread: number }> {
  const me = meId(ctx);
  return { unread: await (await msgs()).countDocuments({ to: me, readAt: null }) };
}

export const actions: ActionMap = {
  teamChatPeople: { fn: (_d, ctx: Ctx) => teamChatPeople(ctx) },
  teamChatThread: { fn: (d, ctx: Ctx) => teamChatThread(d, ctx) },
  teamChatSend: { fn: (d, ctx: Ctx) => teamChatSend(d, ctx) },
  teamChatUnread: { fn: (_d, ctx: Ctx) => teamChatUnread(ctx) },
};
