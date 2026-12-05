/** Chat360 (WhatsApp): webhook ingest + de-duplication + lead mapping, outbound send, contacts, webhook route auth. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../server/modules/leads', () => ({
  findLeadByPhone: vi.fn(async () => null),
  getLead: vi.fn(async () => null),
  addLead: vi.fn(),
  updateLead: vi.fn(),
  actions: {},
}));
vi.mock('../server/modules/storage', () => ({ saveFile: vi.fn(), readFile: vi.fn(), actions: {} }));
vi.mock('../server/modules/records', () => ({ saveRecord: vi.fn(), actions: {} }));

import { startTestDb } from './helpers/mongo';
import { col } from '../server/core/db';
import { CFG } from '../server/core/config';
import { getSettings, settingSet, updateSettings } from '../server/core/settings';
import type { Ctx } from '../server/core/auth';
import * as leads from '../server/modules/leads';
import { apiKeyShapeProblem, backfillFromChat360, enquiredForFrom, businessNumberFrom, contacts, extractName, extractText, fixPlaceholderNames, handleWebhook, mapChat360Message, nameFromReply, syncConversation, mapContact, markRead, messages, send, chat360Balance, createTemplateDraft, templateNames, templateParamData, test as chatTest, webhookStats } from '../server/modules/chat360';
import { POST as webhookPOST } from '../app/api/webhooks/chat360/route';

let t: Awaited<ReturnType<typeof startTestDb>>;
let ctx: Ctx;

const LEAD = { 'Enquiry ID': 'ENQ-0007', 'Prospect Name': 'Meera Rao', 'Phone Number': '+919876501234', 'Assigned RM': 'Asha', 'Lead Stage': 'Warm' };
const inbound = (over: Record<string, any> = {}) => ({
  event_type: 'message_received', event_response_id: 'evt-1', m_id: 'wamid.in1', sender_num: '919876501234', profile_name: 'Meera',
  wab_response: { type: 'text', text: { body: 'Hello, is a 2 BHK available?' } }, created: '2026-10-01T10:00:00Z', ...over,
});

beforeAll(async () => {
  t = await startTestDb();
});
afterAll(async () => {
  await t.stop();
});
beforeEach(async () => {
  await t.reset();
  vi.mocked(leads.findLeadByPhone).mockReset().mockResolvedValue(null);
  vi.mocked(leads.getLead).mockReset().mockResolvedValue(null);
  vi.mocked(leads.addLead).mockReset().mockImplementation(async (data: any) => ({ id: 'ENQ-0100', lead: { ...data, 'Enquiry ID': 'ENQ-0100' }, version: '1' }));
  await settingSet('chat360AutoCreateLeads', 'true', 'test');
  await settingSet('chat360DefaultRM', 'Asha', 'test');
  await settingSet('chat360DefaultSource', 'Chat360', 'test');
  await t.company();
  await t.secret('CHAT360_API_KEY', 'c360-key');
  await t.secret('CHAT360_WEBHOOK_SECRET', 'hook-secret');
  ctx = await t.ctx('RM', 'Ravi');
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Enquired For from a chatbot answer', () => {
  it('a friend is Friend; relatives are Relative (Relatives is no longer an option)', () => {
    expect(enquiredForFrom('For a friend')).toBe('Friend');
    expect(enquiredForFrom('For Relatives')).toBe('Relative');
    expect(enquiredForFrom('For my parents')).toBe('Parents');
    expect(enquiredForFrom('Myself')).toBe('Self');
  });
});

describe('message text', () => {
  it('reads button / list replies, photos, locations and reactions instead of "[Message]"', () => {
    const wr = (wab_response: any) => extractText({ wab_response });
    expect(wr({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'b1', title: '2 BHK' } } })).toBe('2 BHK');
    expect(wr({ type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'l1', title: 'Site visit', description: 'This weekend' } } })).toBe('Site visit — This weekend');
    expect(wr({ type: 'button', button: { payload: 'x', text: 'Call me' } })).toBe('Call me');
    expect(wr({ type: 'image', image: { id: 'm1', mime_type: 'image/jpeg' } })).toBe('📷 Photo');
    expect(wr({ type: 'document', document: { id: 'm2', filename: 'Floor plan.pdf' } })).toBe('📄 Floor plan.pdf');
    expect(wr({ type: 'location', location: { latitude: 17.4, longitude: 78.3, name: 'Kondapur' } })).toBe('📍 Kondapur (17.4, 78.3)');
    expect(wr({ type: 'reaction', reaction: { emoji: '👍', message_id: 'w' } })).toBe('Reacted 👍');
    expect(wr({ type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { response_json: '{"budget":"1 Cr","flow_token":"t"}' } } })).toBe('budget: 1 Cr');
  });

  it('keeps outgoing interactive messages the bot sends that OFFER buttons or a list (previously dropped)', () => {
    const wr = (wab_response: any) => extractText({ wab_response });
    // bot offering buttons, with a body question → body text kept
    expect(wr({ type: 'interactive', interactive: { type: 'button', body: { text: 'Who are you looking for?' }, action: { buttons: [{ type: 'reply', reply: { id: '1', title: 'For Yourself' } }, { reply: { title: 'For Parents' } }] } } }))
      .toBe('Who are you looking for?');
    // bot offering buttons with no readable body → the options are kept so the message is not lost
    expect(wr({ type: 'button', action: { buttons: [{ reply: { title: 'Confirm Site Visit' } }, { reply: { title: 'Talk to Advisor' } }] } }))
      .toBe('Options: Confirm Site Visit / Talk to Advisor');
    // bot offering a list
    expect(wr({ type: 'interactive', interactive: { type: 'list', action: { sections: [{ rows: [{ id: 'a', title: 'Option A' }, { id: 'b', title: 'Option B' }] }] } } }))
      .toBe('Options: Option A / Option B');
    // bot/agent text sent as a plain string
    expect(extractText({ message: 'Welcome to AMAYA by Vera Vita.' })).toBe('Welcome to AMAYA by Vera Vita.');
  });

  it('reads the real Chat360 MULTI_CHOICE shape: the question from questionText, not the first button label', () => {
    // the actual `data` object Chat360 history returns for a button-list bot message
    const data = {
      buttons: [{ text: 'For Yourself' }, { text: 'For Parents' }, { text: 'For Relatives' }, { text: 'Investment Purpose' }],
      nodeType: 'MULTI_CHOICE',
      list_data: { sections: [{ rows: [{ id: 'For Yourself', title: 'For Yourself' }, { id: 'For Parents', title: 'For Parents' }], title: 'Who are you looking for?' }] },
      questionText: 'Thank you Sandeep Chandra.\n<strong>Who are you looking for?</strong>',
    };
    expect(extractText(data)).toBe('Thank you Sandeep Chandra.\nWho are you looking for?');
    // through the history parser, with the data under extra.data and no plain text
    const mapped = mapChat360Message({ sender: 'bot', message_id: 'mc-1', text: '', message_type: 'MULTI_CHOICE', created_on: '2026-11-10T08:37:25', extra: { data } });
    expect(mapped).toMatchObject({ direction: 'Outbound', agent: 'Chat360 Bot', text: 'Thank you Sandeep Chandra.\nWho are you looking for?' });
    // a list message whose question is only the section title (no questionText)
    expect(extractText({ list_data: { sections: [{ title: 'Would you like:', rows: [{ title: 'Confirm Site Visit' }, { title: 'Talk to Sales Advisor' }] }] } })).toBe('Would you like:');
  });

  it('times a history message by Chat360 unix timestamp (its text dates mix UTC and IST unmarked)', () => {
    const secs = mapChat360Message({ sender: 'bot', message_id: 'ts-1', text: 'Hi', message_type: 'text', created_on: '10/11/2026 08:37:25', extra: { data: {} }, timestamp_int: '1794299845.511479' });
    expect(secs?.at?.toISOString().slice(0, 19)).toBe('2026-11-10T08:37:25');
    const ms = mapChat360Message({ sender: 'bot', message_id: 'ts-2', text: 'Hi', message_type: 'text', created_on: 'bogus', extra: { data: {} }, timestampInt: 1794299845511.479 });
    expect(ms?.at?.toISOString().slice(0, 19)).toBe('2026-11-10T08:37:25');
  });

  it('orders messages that share the same minute by arrival order, not at random (bot reply never jumps ahead of the message that triggered it)', async () => {
    const coll = await col(CFG.COLL.CHAT_MESSAGES);
    const minute = new Date('2026-11-10T02:04:00.000Z'); // Chat360 stamps only to the minute → these three tie
    // insert in a scrambled order; the true order is user "Hello" → bot "Welcome" → user "Sandeep" (by createdAt/arrival)
    await coll.insertMany([
      { _id: 'T2' as any, direction: 'Outbound', phone: '+919111100001', phoneLast10: '9111100001', text: 'Welcome to AMAYA', timestamp: minute, createdAt: new Date('2026-11-10T02:04:31Z') },
      { _id: 'T1' as any, direction: 'Inbound', phone: '+919111100001', phoneLast10: '9111100001', text: 'Hello', timestamp: minute, createdAt: new Date('2026-11-10T02:04:30Z') },
      { _id: 'T3' as any, direction: 'Inbound', phone: '+919111100001', phoneLast10: '9111100001', text: 'Sandeep Chandra', timestamp: minute, createdAt: new Date('2026-11-10T02:04:32Z') },
    ]);
    expect((await messages('9111100001')).map((m) => m.text)).toEqual(['Hello', 'Welcome to AMAYA', 'Sandeep Chandra']);
  });

  it('a message stored as "[Message]" is read again from its saved payload', async () => {
    await (await col(CFG.COLL.CHAT_MESSAGES)).insertOne({
      _id: 'M1' as any, direction: 'Inbound', phone: '+919876501234', phoneLast10: '9876501234', text: '[Message]', timestamp: new Date(),
      raw: JSON.stringify({ wab_response: { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'b', title: 'Purchase' } } } }),
    });
    expect((await messages('9876501234'))[0].text).toBe('Purchase');
  });
});

describe('webhook ingest', () => {
  it('auto-creates a lead, stores the message once, counts unread and logs timeline/event', async () => {
    const r: any = await handleWebhook(inbound());
    expect(r).toEqual({ ok: true, leadId: 'ENQ-0100' });
    expect(leads.addLead).toHaveBeenCalledTimes(1);
    const [data, actor] = vi.mocked(leads.addLead).mock.calls[0] as any[];
    expect(data).toMatchObject({ 'Prospect Name': 'Meera', 'Phone Number': '+919876501234', 'Enquiry Source': 'Chat360', 'Assigned RM': 'Asha', 'Lead Stage': 'New', 'Brochure Shared': 'No' });
    expect(actor.user.name).toBe('Chat360');

    // Chat360 retry with the same event id → duplicate, nothing changes
    expect(await handleWebhook(inbound())).toEqual({ ok: true, duplicate: true });
    expect(leads.addLead).toHaveBeenCalledTimes(1);

    const msgs = await messages('9876501234');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ direction: 'Inbound', text: 'Hello, is a 2 BHK available?', leadId: 'ENQ-0100', contactName: 'Meera', status: 'received', timestamp: '2026-10-01T10:00:00.000Z' });
    const cs = await contacts();
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ phone: '919876501234', leadId: 'ENQ-0100', unreadCount: 1, status: 'Open' });

    await handleWebhook(inbound({ event_response_id: 'evt-2', m_id: 'wamid.in2' }));
    expect((await contacts())[0].unreadCount).toBe(2);
    expect(await (await col(CFG.COLL.TIMELINE)).countDocuments({ leadId: 'ENQ-0100', type: 'chat_received' })).toBe(2);
    expect(await (await col(CFG.COLL.EVENTS)).countDocuments({ type: 'chat_received' })).toBe(2);

    await markRead('+91 98765 01234');
    expect((await contacts())[0].unreadCount).toBe(0);
  });

  it('parallel deliveries of the same event are stored once', async () => {
    const results: any[] = await Promise.all([handleWebhook(inbound()), handleWebhook(inbound()), handleWebhook(inbound())]);
    expect(results.filter((r) => r.duplicate)).toHaveLength(2);
    expect(await (await col(CFG.COLL.CHAT_MESSAGES)).countDocuments({})).toBe(1);
    expect((await contacts())[0].unreadCount).toBe(1);
  });

  it('links to an existing lead and never creates one when auto-create is off', async () => {
    vi.mocked(leads.findLeadByPhone).mockResolvedValue(LEAD);
    const r: any = await handleWebhook(inbound());
    expect(r.leadId).toBe('ENQ-0007');
    expect(leads.addLead).not.toHaveBeenCalled();
    expect((await contacts())[0]).toMatchObject({ leadId: 'ENQ-0007', assignedRM: 'Asha' });

    vi.mocked(leads.findLeadByPhone).mockResolvedValue(null);
    await settingSet('chat360AutoCreateLeads', 'false', 'test');
    const r2: any = await handleWebhook(inbound({ event_response_id: 'evt-9', sender_num: '918888777766' }));
    expect(r2).toEqual({ ok: true, leadId: null });
    expect(leads.addLead).not.toHaveBeenCalled();
  });

  it('keeps only a truncated raw payload and ignores payloads without a phone', async () => {
    await handleWebhook(inbound({ padding: 'x'.repeat(20000) }));
    const doc: any = await (await col(CFG.COLL.CHAT_MESSAGES)).findOne({});
    expect(doc.raw.length).toBeLessThanOrEqual(4000);
    expect(await handleWebhook({ event_type: 'message_received', event_response_id: 'z' })).toEqual({ ok: true, ignored: 'no-phone' });
  });

  it('applies delivery/read status to messages we sent and logs console-sent messages', async () => {
    await settingSet('chat360BusinessNumber', '919000000001', 'test');
    await settingSet('chat360LoginEmail', 'crm@amaya.test', 'test');
    await t.secret('CHAT360_LOGIN_PASSWORD', 'pw-status');
    fakeChat360({ session: () => new Response(JSON.stringify({ message_id: 'wamid.out1' }), { status: 200 }) });
    await send({ phone: '9876501234', text: 'Hi Meera' }, ctx);
    await handleWebhook({ event_type: 'sent_message_read', event_response_id: 'evt-r', m_id: 'wamid.out1', receiver_num: '919876501234' });
    expect((await messages('9876501234'))[0].status).toBe('read');
    // console message (not sent from the CRM) is recorded once
    const console1 = { event_type: 'session_message_sent', event_response_id: 'evt-c', m_id: 'wamid.c1', receiver_num: '919876501234', wab_response: { text: { body: 'From console' } } };
    await handleWebhook(console1);
    await handleWebhook(console1);
    const all = await messages('9876501234');
    expect(all.filter((m) => m.agent === 'Chat360 Console')).toHaveLength(1);
    // our own CRM-sent message echoed back as session_message_sent is not duplicated
    await handleWebhook({ event_type: 'session_message_sent', event_response_id: 'evt-o', m_id: 'wamid.out1', receiver_num: '919876501234' });
    expect((await messages('9876501234')).filter((m) => m.direction === 'Outbound')).toHaveLength(2);
  });

  it('the whole conversation: the Chat360 chatbot and campaigns show as sent messages, never as the customer', async () => {
    vi.mocked(leads.findLeadByPhone).mockResolvedValue(LEAD as any);
    await handleWebhook(inbound());
    await handleWebhook({ event_type: 'bot_message_sent', event_response_id: 'evt-b1', m_id: 'wamid.b1', receiver_num: '919876501234', wab_response: { text: { body: 'Thanks! Pick a unit type.' } } });
    await handleWebhook({ event_type: 'broadcast_message_sent', event_response_id: 'evt-b2', m_id: 'wamid.b2', receiver_num: '919876501234', template_name: 'diwali_offer' });
    await handleWebhook({ event_type: 'sent_message_delivered', event_response_id: 'evt-b3', m_id: 'wamid.b1', receiver_num: '919876501234' });
    const all = await messages('9876501234');
    expect(all.map((m) => [m.direction, m.agent, m.text])).toEqual([
      ['Inbound', '', 'Hello, is a 2 BHK available?'],
      ['Outbound', 'Chat360 Bot', 'Thanks! Pick a unit type.'],
      ['Outbound', 'Chat360 Campaign', 'Template: diwali_offer'],
    ]);
    expect(all[1].status).toBe('delivered');
    expect(all[1].leadId).toBe('ENQ-0007'); // linked to the lead
  });

  it('an unknown event without the customer as sender is a sent message; Settings shows which events arrive', async () => {
    await handleWebhook(inbound());
    await handleWebhook({ event_type: 'flow_node_reply', event_response_id: 'evt-u1', receiver_num: '919876501234', wab_response: { text: { body: 'Please share your name' } } });
    const all = await messages('9876501234');
    expect(all.map((m) => [m.direction, m.agent, m.text])).toEqual([
      ['Inbound', '', 'Hello, is a 2 BHK available?'],
      ['Outbound', 'Chat360 Bot', 'Please share your name'],
    ]);
    const stats = await webhookStats();
    expect(stats.map((s) => [s.event, s.count]).sort()).toEqual([['flow_node_reply', 1], ['message_received', 1]]);
    expect(stats.find((s) => s.event === 'message_received')!.shape).toContain('sender_num');
  });
});

describe('customer names', () => {
  it('takes the WhatsApp profile name, never a location or template name', () => {
    expect(extractName({ wab_response: { contacts: [{ profile: { name: 'Anita Rao' }, wa_id: '91987' }] } })).toBe('Anita Rao');
    expect(extractName({ profile_name: 'Meera' })).toBe('Meera');
    expect(extractName({ wab_response: { location: { name: 'Medchal', latitude: 1 } } })).toBe('');
    expect(extractName({ customer_name: '+91 98765 01234' })).toBe('');
  });

  it('a lead made as "WhatsApp +91…" gets the real name from a later message; a real name is never overwritten', async () => {
    vi.mocked(leads.findLeadByPhone).mockResolvedValue({ ...LEAD, 'Prospect Name': 'WhatsApp +919876501234' } as any);
    await handleWebhook(inbound({ profile_name: undefined, event_response_id: 'evt-n2', wab_response: { contacts: [{ profile: { name: 'Anita Rao' } }], type: 'text', text: { body: 'hi' } } }));
    expect(leads.updateLead).toHaveBeenCalledWith('ENQ-0007', { 'Prospect Name': 'Anita Rao' }, expect.anything());
    vi.mocked(leads.updateLead).mockClear();
    vi.mocked(leads.findLeadByPhone).mockResolvedValue(LEAD as any); // "Meera Rao": a real name
    await handleWebhook(inbound({ profile_name: 'Meera R', event_response_id: 'evt-n3' }));
    expect(leads.updateLead).not.toHaveBeenCalled();
  });

  it('leads saved earlier with a made-up name are fixed from their saved messages', async () => {
    await (await col(CFG.COLL.LEADS)).insertOne({ _id: 'ENQ-0042', name: 'WhatsApp +919811122233', phone: '+919811122233', phoneLast10: '9811122233', stage: 'New' } as any);
    await (await col(CFG.COLL.CHAT_MESSAGES)).insertOne({ _id: 'MSG-old', phone: '919811122233', phoneLast10: '9811122233', direction: 'Inbound', text: 'hi', timestamp: new Date(), raw: JSON.stringify({ profile_name: 'Suresh Kumar' }) } as any);
    expect(await fixPlaceholderNames(true)).toBe(1);
    expect(leads.updateLead).toHaveBeenCalledWith('ENQ-0042', { 'Prospect Name': 'Suresh Kumar' }, expect.anything());
  });
});

/* ------------------------------- outbound -------------------------------- */

/** A JWT whose expiry the CRM can read (signature irrelevant here). */
const jwt = (secondsFromNow = 3600, userId?: number) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ token_type: 'access', exp: Math.floor(Date.now() / 1000) + secondsFromNow, ...(userId ? { user_id: userId } : {}) })).toString('base64url')}.sig`;
const TEMPLATE_ID = '14d78939-1111-4222-8333-6bef933da888';

/**
 * A fake Chat360: answers by URL like the real API (https://api.chat360.io/). Override any endpoint;
 * every call is kept in `calls`.
 */
function fakeChat360(over: Partial<Record<'login' | 'session' | 'task' | 'templates' | 'maketemplate' | 'credits' | 'templateDraft', (init: RequestInit) => Response>> = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init: any = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith('/api/auth/login')) return over.login ? over.login(init) : json({ user: { id: 1 }, access: jwt(), refresh: jwt(86400) });
    if (url.endsWith('/api/whatsapp/whatsapp-session-messages')) return over.session ? over.session(init) : json({ messages: [{ id: 'wamid.S1' }] });
    if (url.endsWith('/service/v1/task')) return over.task ? over.task(init) : json({ message_id: 'wamid.T1' });
    if (url.includes('/api/whatsappbot/maketemplate')) return over.maketemplate ? over.maketemplate(init) : json({ detail: 'not found' }, 404);
    if (url.includes('/api/credits/')) return over.credits ? over.credits(init) : json({ credit: 689.7267, currency: 'INR', free_messages: 0 });
    if (url.endsWith('/api/whatsappbot/template_draft')) return over.templateDraft ? over.templateDraft(init) : json({ template_hash: 'new-hash', approval_status: '3' });
    if (url.endsWith('/service/template/data')) return over.templates ? over.templates(init) : json({ data: [{ name: 'other', template_id: '00000000-0000-4000-8000-000000000000' }, { name: 'welcome', template_id: TEMPLATE_ID }] });
    return json({ detail: 'not found' }, 404);
  });
  const to = (path: string) => calls.filter((c) => c.url.endsWith(path));
  return { fetchMock, calls, to };
}

describe('outbound', () => {
  beforeEach(async () => {
    await settingSet('chat360BusinessNumber', '919000000001', 'test');
    await settingSet('chat360LoginEmail', 'crm@amaya.test', 'test');
    // a fresh password per test → a fresh sign-in (tokens are cached per login)
    await t.secret('CHAT360_LOGIN_PASSWORD', 'pw-' + Math.random().toString(36).slice(2));
  });

  it('sends typed replies as session messages with a login token, reusing the token', async () => {
    vi.mocked(leads.findLeadByPhone).mockResolvedValue(LEAD);
    const c = fakeChat360();
    const { message } = await send({ phone: '98765 01234', text: 'Hello' }, ctx);
    expect(c.to('/api/auth/login')).toHaveLength(1);
    expect(JSON.parse(String(c.to('/api/auth/login')[0].init.body))).toMatchObject({ email: 'crm@amaya.test' });
    const [sent] = c.to('/api/whatsapp/whatsapp-session-messages');
    expect(sent.url).toBe('https://app.chat360.io/api/whatsapp/whatsapp-session-messages');
    expect((sent.init.headers as any).Authorization).toMatch(/^Bearer eyJ/);
    expect(JSON.parse(String(sent.init.body))).toEqual({ api_key: 'c360-key', from: '919000000001', recipient_type: 'individual', to: '919876501234', type: 'text', text: { body: 'Hello' } });
    expect(sent.init.signal).toBeInstanceOf(AbortSignal);
    expect(message).toMatchObject({ id: 'wamid.S1', direction: 'Outbound', leadId: 'ENQ-0007', contactName: 'Meera Rao', agent: 'Ravi', status: 'sent' });
    expect(await (await col(CFG.COLL.TIMELINE)).countDocuments({ leadId: 'ENQ-0007', type: 'chat_sent' })).toBe(1);
    expect(await (await col(CFG.COLL.AUDIT_LOG)).countDocuments({ action: 'WhatsApp Sent' })).toBe(1);
    expect((await contacts())[0].lastMessage).toBe('Hello');

    await send({ phone: '9876501234', text: 'Second' }, ctx);
    expect(c.to('/api/auth/login')).toHaveLength(1); // token reused
  });

  it('signs in again once when Chat360 says the token expired', async () => {
    let first = true;
    const c = fakeChat360({
      session: () => {
        if (first) { first = false; return new Response(JSON.stringify({ code: 'token_not_valid' }), { status: 401 }); }
        return new Response(JSON.stringify({ message_id: 'wamid.S2' }), { status: 200 });
      },
    });
    const { message } = await send({ phone: '9876501234', text: 'Hi' }, ctx);
    expect(message.id).toBe('wamid.S2');
    expect(c.to('/api/auth/login')).toHaveLength(2);
  });

  it('sends templates as tasks with the API key, looking the id up by name', async () => {
    const c = fakeChat360();
    const { message } = await send({ phone: '9876501234', templateName: 'welcome', params: ['customer_name=Meera', 'Sat'] }, ctx);
    expect((c.to('/service/template/data')[0].init.headers as any).Authorization).toBe('Api-Key c360-key');
    const [task] = c.to('/service/v1/task');
    expect(task.url).toBe('https://app.chat360.io/service/v1/task');
    expect((task.init.headers as any).Authorization).toBe('Api-Key c360-key');
    expect(JSON.parse(String(task.init.body))).toEqual({
      task_name: 'whatsapp_push_notification', extra: '',
      task_body: [{ client_number: '919000000001', receiver_number: '919876501234', template_data: { template_id: TEMPLATE_ID, param_data: { customer_name: 'Meera', '1': 'Sat' }, button_param_data: {} } }],
    });
    // the send itself needs no login (Api-Key, asserted above); mapping positional params onto the template's
    // variable names may sign in once to read the dashboard's template text
    expect(c.to('/api/auth/login').length).toBeLessThanOrEqual(1);
    expect(message).toMatchObject({ id: 'wamid.T1', text: '[Template: welcome] Meera · Sat', messageType: 'template' });

    // a template id is used as is (no lookup of its own); an unknown name is explained
    const lookupsBefore = c.to('/service/template/data').length;
    await send({ phone: '9876501234', templateName: TEMPLATE_ID }, ctx);
    expect(c.to('/service/template/data')).toHaveLength(lookupsBefore);
    await expect(send({ phone: '9876501234', templateName: 'nope' }, ctx)).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('no approved template called “nope”') });
  });

  it('resolves a template that lives only in the dashboard list (by title, using template_hash as the id)', async () => {
    const HASH = 'b7c006bc-db72-4640-9d19-dd99f519e8fa';
    const c = fakeChat360({
      templates: () => new Response(JSON.stringify({ data: [{ name: 'welcome', template_id: TEMPLATE_ID }] }), { status: 200 }),
      maketemplate: () => new Response(JSON.stringify({ data: [{ title: 'drip_one', template_hash: HASH, approval_status: '1', template_code: 'en' }] }), { status: 200 }),
    });
    const { message } = await send({ phone: '9876501234', templateName: 'drip_one', params: ['name=Asha'] }, ctx);
    expect(c.to('/service/template/data').length).toBeGreaterThan(0); // tried the service list first
    expect(c.calls.filter((x) => x.url.includes('/api/whatsappbot/maketemplate')).length).toBeGreaterThan(0); // then the dashboard list
    expect(JSON.parse(String(c.to('/service/v1/task')[0].init.body)).task_body[0].template_data.template_id).toBe(HASH);
    expect(message).toMatchObject({ messageType: 'template' });
  });

  it('ignores a wrong saved template path (not the task API) and uses /service/v1/task', async () => {
    await settingSet('chat360TemplatePath', '/api/whatsapp/whatsapp-template-messages', 'test'); // a stale/wrong value that 404s
    const c = fakeChat360();
    await send({ phone: '9876501234', templateName: 'welcome' }, ctx);
    const [task] = c.to('/service/v1/task');
    expect(task.url).toBe('https://app.chat360.io/service/v1/task');
  });

  it('builds a clean template URL even when the saved base URL / path has a trailing slash or stray space', async () => {
    await settingSet('chat360BaseUrl', ' https://app.chat360.io/ ', 'test'); // trailing slash + spaces
    await settingSet('chat360TemplatePath', '/service/v1/task/ ', 'test'); // trailing slash + space
    const c = fakeChat360();
    await send({ phone: '9876501234', templateName: 'welcome' }, ctx);
    const [task] = c.to('/service/v1/task');
    expect(task.url).toBe('https://app.chat360.io/service/v1/task'); // no //, no trailing slash, no space
  });

  it('explains a 404 / HTML page from the template endpoint instead of dumping the page', async () => {
    fakeChat360({ task: () => new Response('<!doctype html><html><head><title>Not Found</title></head><body><h1>Not Found</h1></body></html>', { status: 404 }) });
    await expect(send({ phone: '9876501234', templateName: 'welcome' }, ctx)).rejects.toMatchObject({ code: 'NOT_CONFIGURED', message: expect.stringContaining('template-send endpoint was not found') });
  });

  it('surfaces Chat360 task per-recipient failure reason instead of raw JSON', async () => {
    fakeChat360({ task: () => new Response(JSON.stringify({
      msg: 'message not sent',
      response: { response_id: 'f46ea537', response_result: [{ '917416561155': { 'sent status': 'failed', 'delivered status': false, message_id: 'Null', msg: 'template parameter count does not match' } }] },
    }), { status: 400 }) });
    await expect(send({ phone: '917416561155', templateName: 'welcome' }, ctx)).rejects.toMatchObject({ message: expect.stringContaining('template parameter count does not match') });
  });

  it("gives a media template's own sample URL as the fallback link", async () => {
    const { templateSampleUrl } = await import('../server/modules/chat360');
    fakeChat360({ maketemplate: () => new Response(JSON.stringify({ data: [
      { title: 'drip_img', template_hash: 'cc86f1d4-3e01-470b-bcc6-4f5a67dd24f6', approval_status: '1', template_type: 'image', template_text: 'Hi {{1}}', sample_url: 'https://cdn.example.com/sample.jpg' },
      { title: 'plain_text', template_hash: 'ccdd1111-3e01-470b-bcc6-4f5a67dd24f6', approval_status: '1', template_type: 'text', template_text: 'Hello' },
    ] }), { status: 200 }) });
    expect(await templateSampleUrl('drip_img')).toBe('https://cdn.example.com/sample.jpg'); // image header → its sample
    expect(await templateSampleUrl('plain_text')).toBe(''); // no media header → no link
  });

  it('template param names may contain spaces (Chat360 named params like "Customer Name")', async () => {
    const c = fakeChat360();
    await send({ phone: '9876501234', templateName: 'welcome', params: ['link=https://x/img.jpg', 'Customer Name=Ramesh', 'Advisor Name=Priya'] }, ctx);
    expect(JSON.parse(String(c.to('/service/v1/task')[0].init.body)).task_body[0].template_data.param_data).toEqual({ link: 'https://x/img.jpg', 'Customer Name': 'Ramesh', 'Advisor Name': 'Priya' });
  });

  it("a task send keeps WhatsApp's own message id (wamid), so receipts can find it", async () => {
    const c = fakeChat360({ task: () => new Response(JSON.stringify({
      msg: 'message sent',
      response: { response_id: 'rid-1', response_result: [{ '919876501234': { 'sent status': 'successful', 'delivered status': false, message_id: 'wamid.REAL42' } }] },
    }), { status: 200 }) });
    const { message } = await send({ phone: '9876501234', templateName: 'welcome' }, ctx);
    expect(message.id).toBe('wamid.REAL42');
    expect(c.to('/service/v1/task').length).toBe(1);
  });

  it('a delivery receipt heals a drip log that stored the chat row id instead of the wamid', async () => {
    // an older send: the chat row has its own id, the wamid only as eventId, and the drip log points at the row id
    await (await col<any>(CFG.COLL.CHAT_MESSAGES)).insertOne({ _id: 'MSG_old1', eventId: 'wamid.OLD1', direction: 'Outbound', phone: '919876501234', phoneLast10: '9876501234', text: 'x', status: 'sent', timestamp: new Date() });
    await (await col<any>('dripLogs')).insertOne({ _id: 'DL_x1', campaignId: 'DRIP-1', leadId: 'ENQ-1', stepId: 'S1', channel: 'whatsapp', status: 'sent', detail: '', day: '2026-12-04', at: new Date(), providerId: 'MSG_old1' });
    await handleWebhook({ event_type: 'sent_message_delivered', event_response_id: 'evt-heal', m_id: 'wamid.OLD1', receiver_num: '919876501234' });
    expect((await (await col<any>('dripLogs')).findOne({ _id: 'DL_x1' }))!.delivery).toBe('delivered');
    expect((await (await col<any>(CFG.COLL.CHAT_MESSAGES)).findOne({ _id: 'MSG_old1' }))!.status).toBe('delivered');
  });

  it('the chat thread shows the message as the customer sees it: the body with values filled, never key=value', async () => {
    const c = fakeChat360({ maketemplate: () => new Response(JSON.stringify({ data: [
      { title: 'drip_four', template_hash: '88c006bc-db72-4640-9d19-dd99f519e8bb', approval_status: '1', template_text: 'Dear {{1}}, this is {{2}} from Amaya.' },
    ] }), { status: 200 }) });
    const { message } = await send({ phone: '9876501234', templateName: 'drip_four', params: ['link=https://x/y.jpg', '<Customer Name>=Gayathri M', '<Advisor Name>=Rahul Macharla'] }, ctx);
    expect(message.text).toBe('Dear Gayathri M, this is Rahul Macharla from Amaya.');
    expect(message.mediaUrl).toBe('https://x/y.jpg'); // the header image shows in the bubble, like on the customer's phone
    expect(c.to('/service/v1/task').length).toBe(1);
  });

  it("a media template sent without a link shows the template's own sample image in the thread", async () => {
    fakeChat360({ maketemplate: () => new Response(JSON.stringify({ data: [
      { title: 'drip_img2', template_hash: 'ddc006bc-db72-4640-9d19-dd99f519e8dd', approval_status: '1', template_type: 'image', template_text: 'Hi {{1}}', sample_url: 'https://cdn.example.com/sample.jpg' },
    ] }), { status: 200 }) });
    const { message } = await send({ phone: '9876501234', templateName: 'drip_img2', params: ['Meera'] }, ctx);
    expect(message.text).toBe('Hi Meera');
    expect(message.mediaUrl).toBe('https://cdn.example.com/sample.jpg');
  });

  it('a message stored before the filled-body fix is healed when its thread is read, and the heal is kept', async () => {
    fakeChat360({ maketemplate: () => new Response(JSON.stringify({ data: [
      { title: 'drip_heal', template_hash: '99c006bc-db72-4640-9d19-dd99f519e8cc', approval_status: '1', template_text: 'Dear {{1}}, this is {{2}} from Amaya.' },
    ] }), { status: 200 }) });
    const coll = await col<any>(CFG.COLL.CHAT_MESSAGES);
    await coll.insertMany([
      // the pre-fix stored send line (raw params joined with " | ")
      { _id: 'LG1', direction: 'Outbound', messageType: 'template', phone: '+919111100002', phoneLast10: '9111100002', text: '[Template: drip_heal] link=https://x/y.jpg | <Customer Name>=Rajiv Bohra | <Advisor Name>=Rahul Macharla', status: 'sent', timestamp: new Date(), createdAt: new Date() },
      // a values-only fallback line has no key=value mapping → left as stored
      { _id: 'LG2', direction: 'Outbound', messageType: 'template', phone: '+919111100002', phoneLast10: '9111100002', text: '[Template: drip_heal] Rajiv · Rahul', status: 'sent', timestamp: new Date(), createdAt: new Date() },
    ]);
    const all = await messages('9111100002');
    expect(all.find((m) => m.id === 'LG1')!.text).toBe('Dear Rajiv Bohra, this is Rahul Macharla from Amaya.');
    expect(all.find((m) => m.id === 'LG1')!.mediaUrl).toBe('https://x/y.jpg'); // the header image is recovered from the stored link
    expect(all.find((m) => m.id === 'LG2')!.text).toBe('[Template: drip_heal] Rajiv · Rahul');
    // persisted: the next read needs no template lookup
    const kept = await coll.findOne({ _id: 'LG1' });
    expect(kept!.text).toBe('Dear Rajiv Bohra, this is Rahul Macharla from Amaya.');
    expect(kept!.mediaUrl).toBe('https://x/y.jpg');
  });

  it("positional values go out under the template's own variable names, never as numbers Chat360 ignores", async () => {
    const c = fakeChat360({ maketemplate: () => new Response(JSON.stringify({ data: [
      { title: 'drip_three', template_hash: '77c006bc-db72-4640-9d19-dd99f519e8aa', approval_status: '1', template_text: 'Dear {{Customer Name}}, this is {{Advisor Name}} from Amaya.' },
    ] }), { status: 200 }) });
    await send({ phone: '9876501234', templateName: 'drip_three', params: ['link=https://x/y.jpg', 'Meera', 'Asha'] }, ctx);
    expect(JSON.parse(String(c.to('/service/v1/task')[0].init.body)).task_body[0].template_data.param_data)
      .toEqual({ link: 'https://x/y.jpg', 'Customer Name': 'Meera', 'Advisor Name': 'Asha' });
  });

  it('a successful task send (sent, not yet delivered) is not reported as a failure', async () => {
    fakeChat360({ task: () => new Response(JSON.stringify({
      msg: 'message sent',
      response: { response_id: 'ok-1', response_result: [{ '917416561155': { 'sent status': 'success', 'delivered status': false, message_id: 'wamid.OK1' } }] },
    }), { status: 200 }) });
    const { message } = await send({ phone: '917416561155', templateName: 'welcome' }, ctx);
    expect(message.messageType).toBe('template'); // did not throw: delivered:false just means "not delivered yet"
  });

  it('unpacks an object failed_reason instead of showing [object Object]', async () => {
    fakeChat360({ task: () => new Response(JSON.stringify({
      msg: 'message not sent',
      response: { response_result: [{ '917416561155': { 'sent status': 'failed', msg_deduction_on: true, failed_reason: { error: { message: 'Template param missing', code: 132000 } } } }] },
    }), { status: 400 }) });
    await expect(send({ phone: '917416561155', templateName: 'welcome' }, ctx)).rejects.toMatchObject({ message: expect.stringContaining('Template param missing') });
  });

  it('does not use a dashboard template that is not approved', async () => {
    fakeChat360({
      templates: () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
      maketemplate: () => new Response(JSON.stringify({ data: [{ title: 'drip_two', template_hash: 'bd128027-5db0-4dcc-899a-63b11668b774', approval_status: '4' }] }), { status: 200 }),
    });
    await expect(send({ phone: '9876501234', templateName: 'drip_two' }, ctx)).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('no approved template called “drip_two”') });
  });

  it('lists approved template names from the Chat360 dashboard list (title + approval_status), leaving out not-applied and deleted', async () => {
    // the real Chat360 maketemplate shape: title = name, approval_status "1" approved / "4" not applied
    fakeChat360({ maketemplate: () => new Response(JSON.stringify({ data: [
      { title: 'btl_diwali_2026', template_hash: 'b7c006bc-db72-4640-9d19-dd99f519e8fa', approval_status: '1', template_code: 'en', template_category: 'UTILITY', curl_code: { template_title: 'btl_diwali_2026', template_code: 'en' } },
      { title: 'dussehragreetings', template_hash: 'bd128027-5db0-4dcc-899a-63b11668b774', approval_status: '1', template_code: 'en' },
      { title: 'not_applied_one', template_hash: 'x', approval_status: '4' },
      { title: 'old_deleted', template_hash: 'y', approval_status: '1', delete_flag: true },
    ], total_page: 1 }), { status: 200 }) });
    expect(await templateNames()).toEqual(['btl_diwali_2026', 'dussehragreetings']);
  });

  it('falls back to the service template list when the dashboard list is unavailable', async () => {
    fakeChat360(); // maketemplate → 404, service list → the default two templates
    expect(await templateNames()).toEqual(['other', 'welcome']);
  });

  it('reads the Chat360 wallet balance (rounded, with its currency)', async () => {
    fakeChat360({ login: () => new Response(JSON.stringify({ access: jwt(3600, 104984), refresh: jwt(86400) }), { status: 200 }) });
    expect(await chat360Balance()).toEqual({ credit: 689.73, currency: 'INR' });
  });

  it('creates a WhatsApp template draft in Chat360 with the right payload (category upper, type lower, code)', async () => {
    const c = fakeChat360();
    const r = await createTemplateDraft({ name: 'Welcome Msg', category: 'utility', language: 'en', text: 'Hello {{1}}', footer: 'Amaya' }, ctx);
    expect(r).toMatchObject({ title: 'welcome_msg', status: 'draft', templateHash: 'new-hash' });
    const body = JSON.parse(String(c.to('/api/whatsappbot/template_draft')[0].init.body));
    expect(body).toMatchObject({ title: 'welcome_msg', template_category: 'UTILITY', template_type: 'text', template_code: 'en', template_text: 'Hello {{1}}', footer: { text: 'Amaya' }, business_number: '919000000001' });
    // a bad category is refused, and an empty name is refused
    await expect(createTemplateDraft({ name: 'x', category: 'nope', language: 'en', text: 'Hi' }, ctx)).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(createTemplateDraft({ name: '   ', category: 'utility', language: 'en', text: 'Hi' }, ctx)).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('explains what is missing or rejected', async () => {
    const c = fakeChat360({ session: () => new Response(JSON.stringify({ detail: 'Session expired for this user' }), { status: 400 }) });
    await expect(send({ phone: '123', text: 'x' }, ctx)).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(send({ phone: '9876501234' }, ctx)).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(send({ phone: '9876501234', text: 'x' }, ctx)).rejects.toMatchObject({ code: 'SERVER', message: expect.stringMatching(/HTTP 400\): Session expired for this user\..*24 hours/) });
    expect(await (await col(CFG.COLL.CHAT_MESSAGES)).countDocuments({})).toBe(0);

    // 200 with an error in the body is still a rejection
    c.fetchMock.mockRestore();
    fakeChat360({ task: () => new Response(JSON.stringify({ success: false, message: 'Template paused' }), { status: 200 }) });
    await expect(send({ phone: '9876501234', templateName: TEMPLATE_ID }, ctx)).rejects.toMatchObject({ code: 'SERVER', message: expect.stringContaining('Template paused') });

    // a wrong login is reported as a settings problem
    vi.restoreAllMocks();
    await t.secret('CHAT360_LOGIN_PASSWORD', 'wrong-' + Math.random());
    fakeChat360({ login: () => new Response(JSON.stringify({ detail: 'No active account found with the given credentials' }), { status: 401 }) });
    await expect(send({ phone: '9876501234', text: 'x' }, ctx)).rejects.toMatchObject({ code: 'NOT_CONFIGURED', message: expect.stringContaining('login e-mail and password') });

    // missing pieces: no call to Chat360 at all
    vi.restoreAllMocks();
    const none = fakeChat360();
    await t.secret('CHAT360_LOGIN_PASSWORD', '');
    await expect(send({ phone: '9876501234', text: 'x' }, ctx)).rejects.toMatchObject({ code: 'NOT_CONFIGURED', message: expect.stringContaining('Chat360 login') });
    await settingSet('chat360BusinessNumber', '', 'test');
    await expect(send({ phone: '9876501234', templateName: TEMPLATE_ID }, ctx)).rejects.toMatchObject({ code: 'NOT_CONFIGURED', message: expect.stringContaining('business WhatsApp number') });
    await t.secret('CHAT360_API_KEY', '');
    await expect(send({ phone: '9876501234', text: 'x' }, ctx)).rejects.toMatchObject({ code: 'NOT_CONFIGURED' });
    expect(none.calls).toHaveLength(0);
  });

  it('ignores the old, never-working addresses a company may have saved', async () => {
    await settingSet('chat360BaseUrl', 'https://api.chat360.io', 'test');
    await settingSet('chat360SendPath', '/api/v1/messages/send', 'test');
    const c = fakeChat360();
    await send({ phone: '9876501234', text: 'Hi' }, ctx);
    expect(c.to('/api/whatsapp/whatsapp-session-messages')[0].url).toBe('https://app.chat360.io/api/whatsapp/whatsapp-session-messages');
  });

  it('settings check the business number and login e-mail, and keep the password secret', async () => {
    const support = await t.ctx('Developer', 'Support');
    await expect(updateSettings({ chat360BusinessNumber: '12345' }, support)).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateSettings({ chat360LoginEmail: 'not-an-email' }, support)).rejects.toMatchObject({ code: 'VALIDATION' });
    const s: any = await updateSettings({ chat360BusinessNumber: '98765 00001', chat360LoginEmail: ' crm@amaya.test ' }, support);
    expect(s).toMatchObject({ chat360BusinessNumber: '919876500001', chat360LoginEmail: 'crm@amaya.test', chat360LoginPasswordSet: true });
    expect(JSON.stringify(s)).not.toContain('pw-');
  });

  it('finds the business number in incoming messages when Settings has none', async () => {
    await settingSet('chat360BusinessNumber', '', 'test');
    // an older message already stored, before this feature
    await handleWebhook(inbound({ event_response_id: 'evt-old', sender_num: '918888777766', receiver_num: '919000000777' }));
    expect(businessNumberFrom({ sender_num: '919876501234', receiver_num: '919876501234' }, '919876501234')).toBe(''); // never the customer
    fakeChat360();
    await chatTest();
    const s: any = await getSettings(await t.ctx('Developer', 'Support'));
    expect(s.chat360BusinessNumber).toBe('919000000777');

    // a set number is never overwritten by a webhook
    await settingSet('chat360BusinessNumber', '919000000001', 'test');
    await handleWebhook(inbound({ event_response_id: 'evt-new', sender_num: '917777666655', receiver_num: '919111111111' }));
    expect((await getSettings(await t.ctx('Developer', 'Support2')) as any).chat360BusinessNumber).toBe('919000000001');
  });

  it('sends with a number learned from stored messages', async () => {
    await settingSet('chat360BusinessNumber', '', 'test');
    await handleWebhook(inbound({ event_response_id: 'evt-l', sender_num: '918888777766', receiver_num: '919000000555' }));
    await settingSet('chat360BusinessNumber', '', 'test'); // pretend it was not learned at the time
    const c = fakeChat360();
    await send({ phone: '9876501234', text: 'Hi' }, ctx);
    expect(JSON.parse(String(c.to('/api/whatsapp/whatsapp-session-messages')[0].init.body)).from).toBe('919000000555');
  });

  it('templateParamData names the variables, numbering plain ones by their place among the plain ones', () => {
    expect(templateParamData(['first_name=Meera', 'Sat', ' unit = 2 BHK '])).toEqual({ first_name: 'Meera', '1': 'Sat', unit: '2 BHK' });
    // a numbered template's keys are its sample texts, angle brackets included (Chat360 View Code)
    expect(templateParamData(['link=https://x/y.jpg', '<Customer Name>=Ravi Kumar', '<Advisor Name>=Priya'])).toEqual({ link: 'https://x/y.jpg', '<Customer Name>': 'Ravi Kumar', '<Advisor Name>': 'Priya' });
  });

  it('test() checks the key (sending nothing), the number and the login for real', async () => {
    // Chat360 checks the key before the body: a 400 for the empty task list means the key got through
    const c = fakeChat360({ task: () => new Response('{"detail":"task_body is empty"}', { status: 400 }) });
    const good = await chatTest();
    expect(good.ok).toBe(true);
    expect(good.message).toContain('API key accepted');
    expect(good.message).toContain('Signed in to Chat360 as crm@amaya.test');
    expect(good.message).toContain('Webhook secret set');
    const [probe] = c.to('/service/v1/task');
    expect((probe.init.headers as any).Authorization).toBe('Api-Key c360-key');
    expect(JSON.parse(String(probe.init.body)).task_body).toEqual([]); // nothing to send

    vi.restoreAllMocks();
    await t.secret('CHAT360_API_KEY', 'eyJhbGciOiJIUzI1NiJ9.e30.x');
    fakeChat360({ task: () => new Response('{"detail":"Authentication credentials were not provided."}', { status: 401 }) });
    const bad = await chatTest();
    expect(bad.ok).toBe(false);
    expect(bad.message).toContain('API key rejected');
    expect(bad.message).toContain('login token');

    await t.secret('CHAT360_API_KEY', '');
    expect((await chatTest()).ok).toBe(false);
  });

  it('spots API keys that were pasted wrongly', () => {
    expect(apiKeyShapeProblem('PNBcxRB2.abcdefghijklmnop')).toBe('');
    expect(apiKeyShapeProblem('eyJhbGciOiJIUzI1NiJ9.e30.x')).toContain('login token');
    expect(apiKeyShapeProblem('Api-Key PNBcxRB2.abc')).toContain('only the key itself');
    expect(apiKeyShapeProblem('PNBcxRB2 abc')).toContain('spaces');
    expect(apiKeyShapeProblem('abcdefghijklmnop')).toContain('dot');
  });

  it('looks templates up with the login when the API key is not enough for the list', async () => {
    const c = fakeChat360({
      templates: (init) => ((init.headers as any).Authorization.startsWith('Bearer')
        ? new Response(JSON.stringify([{ template_name: 'welcome_v2', id: TEMPLATE_ID }]), { status: 200 })
        : new Response('{"detail":"Authentication credentials were not provided."}', { status: 401 })),
    });
    await send({ phone: '9876501234', templateName: 'welcome_v2' }, ctx);
    // the list is tried with the API key first, then once more with the login token (the sample-image lookup may add more)
    const lookups = c.to('/service/template/data');
    expect((lookups[0].init.headers as any).Authorization).toMatch(/^Api-Key /);
    expect((lookups[1].init.headers as any).Authorization).toMatch(/^Bearer /);
    expect(JSON.parse(String(c.to('/service/v1/task')[0].init.body)).task_body[0].template_data.template_id).toBe(TEMPLATE_ID);
  });
});

describe('mapContact', () => {
  it('links the contact and back-fills earlier messages', async () => {
    await settingSet('chat360AutoCreateLeads', 'false', 'test');
    await handleWebhook(inbound());
    vi.mocked(leads.getLead).mockResolvedValue(LEAD);
    await mapContact('9876501234', 'ENQ-0007', ctx);
    expect((await messages('9876501234'))[0].leadId).toBe('ENQ-0007');
    expect((await contacts())[0]).toMatchObject({ leadId: 'ENQ-0007', contactName: 'Meera Rao' });
    vi.mocked(leads.getLead).mockResolvedValue(null);
    await expect(mapContact('9876501234', 'ENQ-404', ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('webhook route', () => {
  const req = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

  it('rejects a missing or wrong secret with 403', async () => {
    expect((await webhookPOST(req('http://x/api/webhooks/chat360?company=test', inbound()))).status).toBe(403);
    expect((await webhookPOST(req('http://x/api/webhooks/chat360?company=test&secret=nope', inbound()))).status).toBe(403);
    await t.secret('CHAT360_WEBHOOK_SECRET', '');
    expect((await webhookPOST(req('http://x/api/webhooks/chat360?company=test&secret=', inbound()))).status).toBe(403);
  });

  it('accepts the secret in the header or query, JSON or form bodies, and always answers 200', async () => {
    const a = await webhookPOST(req('http://x/api/webhooks/chat360?company=test', inbound(), { 'x-webhook-secret': 'hook-secret' }));
    expect(a.status).toBe(200);
    expect(await a.json()).toMatchObject({ status: 'success', data: { ok: true, leadId: 'ENQ-0100' } });

    const form = new URLSearchParams({ event_type: 'message_received', event_response_id: 'evt-form', sender_num: '918888777766', message_text: 'form hello' }).toString();
    const b = await webhookPOST(new Request('http://x/api/webhooks/chat360?company=test&secret=hook-secret', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form }));
    expect((await b.json()).status).toBe('success');
    expect((await messages('8888777766'))[0].text).toBe('form hello');

    // a lead-lookup failure is logged but the message is still stored
    vi.mocked(leads.findLeadByPhone).mockRejectedValue(new Error('db down'));
    const c = await webhookPOST(req('http://x/api/webhooks/chat360?company=test&secret=hook-secret', inbound({ event_response_id: 'evt-err', sender_num: '917777666655' })));
    expect(await c.json()).toMatchObject({ status: 'success', data: { ok: true, leadId: null } });
    expect(await (await col(CFG.COLL.ERROR_LOG)).countDocuments({ scope: 'chat360.resolveLead' })).toBe(1);

    // processing errors still answer 200 (no provider retry storm) and are logged
    const d = await webhookPOST(req('http://x/api/webhooks/chat360?company=test&secret=hook-secret', { pad: 'x'.repeat(1100 * 1024) }));
    expect(d.status).toBe(200);
    expect((await d.json()).status).toBe('error');
    expect(await (await col(CFG.COLL.ERROR_LOG)).countDocuments({ scope: 'webhook:chat360' })).toBe(1);
  });
});

describe('Chat360 events that are not chat messages', () => {
  it('chatbot session summaries, assignments, SMS / e-mail are only counted, never shown as messages', async () => {
    for (const event_type of ['get_chatroom_response', 'get_chat_session_data', 'assignment', 'sms_sent_message_delivered', 'email_read', 'template_update_events']) {
      expect(await handleWebhook({ event_type, event_response_id: `e-${event_type}`, sender_num: '919876501234', message_text: 'x' })).toEqual({ ok: true, ignored: event_type });
    }
    expect(await messages('9876501234')).toEqual([]);
    expect((await webhookStats()).map((s) => s.event)).toContain('get_chat_session_data');
  });
});

describe('Chat360 sample events', () => {
  it('the test payloads Chat360 sends when a webhook is saved never become chats', async () => {
    expect(await handleWebhook({ event_type: 'session_message_sent', event_response_id: 's1', receiver_num: '911234567890', wab_response: { text: { body: 'This is a test message!' } } })).toEqual({ ok: true, ignored: 'sample' });
    expect(await handleWebhook({ event_type: 'template_message_sent', event_response_id: 's2', receiver_num: '919497678544', template_name: 'template_name' })).toEqual({ ok: true, ignored: 'sample' });
    expect(await contacts()).toEqual([]);
  });
});

describe('chatbot steps sent by the Chat360 bot flow (its Webhook component)', () => {
  it('a bot message is shown as sent by the bot; the name the customer typed renames a "WhatsApp +91…" lead', async () => {
    vi.mocked(leads.findLeadByPhone).mockResolvedValue({ ...LEAD, 'Prospect Name': 'WhatsApp +919876501234' } as any);
    vi.mocked(leads.updateLead).mockClear();
    await handleWebhook({ event_type: 'bot_message_sent', phone: '919876501234', text: 'Hello! Welcome to Amaya Senior Living. May I know your name, please?' });
    await handleWebhook({ event_type: 'bot_message_sent', phone: '919876501234', customer_name: 'Test', text: 'Thank you Test, please find our project brochure below.' });
    const all = await messages('9876501234');
    expect(all.map((m) => [m.direction, m.agent])).toEqual([['Outbound', 'Chat360 Bot'], ['Outbound', 'Chat360 Bot']]);
    expect(leads.updateLead).toHaveBeenCalledWith('ENQ-0007', { 'Prospect Name': 'Test' }, expect.anything());
  });
});

describe('events panel through the real webhook address', () => {
  const post = (url: string, body: unknown) => webhookPOST(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  it('counts received messages, bot-flow steps and refused calls', async () => {
    await post('http://x/api/webhooks/chat360?company=test&secret=hook-secret', inbound());
    await post('http://x/api/webhooks/chat360?company=test&secret=hook-secret', { event_type: 'bot_message_sent', phone: '919876501234', customer_name: 'Test', text: 'Thank you Test' });
    await post('http://x/api/webhooks/chat360?company=test&secret=wrong', inbound({ event_response_id: 'x9' }));
    await post('http://x/api/webhooks/chat360?company=test', inbound({ event_response_id: 'x10' }));
    const ev = (await webhookStats()).map((s) => s.event).sort();
    expect(ev).toEqual(['(refused: no secret in the URL)', '(refused: wrong secret in the URL)', 'bot_message_sent', 'message_received']);
  });
});

describe('lead_captured (the chatbot collected details)', () => {
  const captured = (over: Record<string, unknown> = {}) => ({
    '': '', source: 'Chat360', message: 'New lead captured', event_type: 'lead_captured', room_id: 'room-1', user_id: 1,
    data: { tags: [], room_id: 'room-1', variables: {
      '@name': 'Anita', '@ckgve': 'Talk to Sales Advisor', '@iokht': 'For Relatives', '@room_id': 'room-1', '@session': 'sess-1', '@session_id': 'sess-1',
      '@user_opt': true, '@user_name': 'Anita Rao', '@lead_score': 0, '@user_number': '919876501234', '@country_code': 91,
      '@first_response': 'Thank you for reaching Amaya Senior Living.', '@last_response': 'Talk to Sales Advisor', archieve_count: 1, ...over,
    } },
  });

  it('renames a "WhatsApp +91…" lead to the typed name, fills Enquired For and shows the answers in the chat', async () => {
    vi.mocked(leads.findLeadByPhone).mockResolvedValue({ ...LEAD, 'Prospect Name': 'WhatsApp +919876501234', 'Enquired For': '' } as any);
    vi.mocked(leads.updateLead).mockClear();
    expect(await handleWebhook(captured())).toEqual({ ok: true, leadId: 'ENQ-0007' });
    expect(leads.updateLead).toHaveBeenCalledWith('ENQ-0007', { 'Prospect Name': 'Anita', 'Enquired For': 'Relative' }, expect.anything());
    const [m] = await messages('9876501234');
    expect(m).toMatchObject({ direction: 'Outbound', agent: 'Chat360 Bot' });
    expect(m.text).toBe('🤖 Chatbot details — name: Anita\n• Talk to Sales Advisor\n• For Relatives');
    // the same session again (a retry) is not added twice
    expect(await handleWebhook(captured())).toEqual({ ok: true, duplicate: true });
  });

  it('a lead with a real name keeps it; no lead yet: one is created with the name', async () => {
    vi.mocked(leads.findLeadByPhone).mockResolvedValue(LEAD as any);
    vi.mocked(leads.updateLead).mockClear();
    await handleWebhook(captured({ '@session_id': 'sess-2', '@session': 'sess-2', '@iokht': 'Just looking' }));
    expect(leads.updateLead).not.toHaveBeenCalled();
    vi.mocked(leads.findLeadByPhone).mockResolvedValue(null);
    vi.mocked(leads.addLead).mockClear();
    await handleWebhook(captured({ '@session_id': 'sess-3', '@session': 'sess-3', '@user_number': '918888777766' }));
    expect(vi.mocked(leads.addLead).mock.calls[0][0]).toMatchObject({ 'Prospect Name': 'Anita', 'Phone Number': '+918888777766' });
  });
});

describe('customer name on message_received', () => {
  it('Chat360 puts the WhatsApp name in receiver_name; an emoji alone is not a name', () => {
    expect(extractName({ event_type: 'message_received', receiver_num: '919381492161', receiver_name: 'Ravi Kumar' })).toBe('Ravi Kumar');
    expect(extractName({ event_type: 'message_received', receiver_num: '919381492161', receiver_name: '😊' })).toBe('');
  });
});

describe('name from the answer to the chatbot\'s name question', () => {
  it('reads names, refuses greetings and sentences', () => {
    expect(nameFromReply('testing')).toBe('Testing');
    expect(nameFromReply('ravi kumar')).toBe('Ravi Kumar');
    expect(nameFromReply('Anita D\'Souza')).toBe('Anita D\'Souza');
    for (const t of ['Hi', 'hii', 'Hello', 'ok', 'Price', 'I want a 2 BHK', '9876501234', 'what is the price of the flat']) expect(nameFromReply(t)).toBe('');
  });

  it('the second message, minutes after the first, renames a "WhatsApp +91…" lead; later messages never do', async () => {
    vi.mocked(leads.findLeadByPhone).mockResolvedValue({ ...LEAD, 'Prospect Name': 'WhatsApp +919876501234' } as any);
    vi.mocked(leads.updateLead).mockClear();
    const now = new Date().toISOString();
    await handleWebhook(inbound({ profile_name: undefined, event_response_id: 'n-1', created: now, wab_response: { type: 'text', text: { body: 'Hi' } } }));
    expect(leads.updateLead).not.toHaveBeenCalled(); // "Hi" is not a name
    await handleWebhook(inbound({ profile_name: undefined, event_response_id: 'n-2', created: now, wab_response: { type: 'text', text: { body: 'testing' } } }));
    expect(leads.updateLead).toHaveBeenCalledWith('ENQ-0007', { 'Prospect Name': 'Testing' }, expect.anything());
    vi.mocked(leads.updateLead).mockClear();
    await handleWebhook(inbound({ profile_name: undefined, event_response_id: 'n-3', created: now, wab_response: { type: 'text', text: { body: 'Suresh' } } }));
    expect(leads.updateLead).not.toHaveBeenCalled(); // only the second message counts
  });
});

describe('the whole conversation from Chat360 (its inbox API)', () => {
  const ROOM = 'c1fcc0ae-f809-4740-8943-97d30cbe4817';
  const tokenFor = (userId: number) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ token_type: 'access', exp: Math.floor(Date.now() / 1000) + 3600, user_id: userId })).toString('base64url')}.sig`;
  const t0 = Date.now() - 60_000;
  const iso = (ms: number) => new Date(ms).toISOString().replace('Z', ''); // Chat360 sends UTC without a zone
  const history = [
    { text: 'Hello! 👋 <strong>Welcome to Amaya Senior Living</strong>. 🌿\r\n\r\nMay I know your name, please?', sender: 'bot', message_id: 'm-1', created_on: iso(t0 + 1000), message_type: 'text', extra: { data: { nodeType: 'input' } } },
    { text: 'Testing', sender: 'end_user', message_id: 'm-2', created_on: iso(t0 + 12_000), message_type: 'text', extra: { data: {}, msg_type: 'text' } },
    { text: '<p></p>', sender: 'bot', message_id: 'm-3', created_on: iso(t0 + 13_000), message_type: 'text', extra: { msg_type: 'media', data: { nodeType: 'DOWNLOAD_MEDIA', mediaName: 'Amaya Senior Living Brochure', media_url: 'https://chat360-mediafiles.s3.ap-south-1.amazonaws.com/media/client_media/Brochure.pdf' } } },
    { text: 'Session ended', sender: null, message_id: 'm-4', created_on: iso(t0 + 14_000), message_type: 'highlights', extra: {} },
    { text: 'I will call you today', sender: 'it@veravitaliving.com', message_id: 'm-5', created_on: iso(t0 + 20_000), message_type: 'text', extra: {} },
  ];
  let calls: string[] = [];
  let spy: any;
  beforeEach(async () => {
    calls = [];
    await settingSet('chat360LoginEmail', 'crm@amaya.test', 'test');
    await t.secret('CHAT360_LOGIN_PASSWORD', 'pw-sync-' + Math.random().toString(36).slice(2));
    spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      calls.push(url);
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (url.endsWith('/api/auth/login')) return json({ access: tokenFor(104984) });
      if (url.includes('/api/clientwidget_updated/listing/active/104984')) return json({ data: [{ room_id: ROOM, variables: { '@name': 'Testing', '@user_number': '919876501234' } }], has_more: false });
      if (url.includes(`/api/clientwidget_updated/${ROOM}/messages`)) return json({ history, previous_cursor: null, next_cursor: null, type: 'cursor' });
      return new Response('{}', { status: 404 });
    });
  });
  afterEach(() => spy.mockRestore());

  it('maps bot, customer, brochure and agent messages; system notes are left out', () => {
    expect(mapChat360Message(history[0])).toMatchObject({ direction: 'Outbound', agent: 'Chat360 Bot', text: 'Hello! 👋 Welcome to Amaya Senior Living. 🌿\n\nMay I know your name, please?' });
    expect(mapChat360Message(history[2])).toMatchObject({ text: '📄 Amaya Senior Living Brochure', mediaUrl: expect.stringContaining('Brochure.pdf') });
    expect(mapChat360Message(history[3])).toBeNull();
    expect(mapChat360Message(history[4])).toMatchObject({ direction: 'Outbound', agent: 'it@veravitaliving.com' });
  });

  it('recovers a bot message that only offered buttons / a list (no plain text) instead of dropping it from the thread', () => {
    const withBody = { text: '', sender: 'bot', message_id: 'm-btn1', created_on: iso(t0 + 2000), message_type: 'interactive', extra: { data: { body: { text: 'Who are you looking for?' }, buttons: [{ title: 'For Yourself' }, { title: 'For Parents' }] } } };
    expect(mapChat360Message(withBody)).toMatchObject({ direction: 'Outbound', agent: 'Chat360 Bot', text: 'Who are you looking for?' });
    const optionsOnly = { text: '', sender: 'bot', message_id: 'm-btn2', created_on: iso(t0 + 3000), message_type: 'interactive', extra: { data: { buttons: [{ title: 'Confirm Site Visit' }, { title: 'Talk to Advisor' }] } } };
    expect(mapChat360Message(optionsOnly)?.text).toBe('Options: Confirm Site Visit / Talk to Advisor');
  });

  it('opening a chat brings in the bot messages once; the customer message from the webhook is not doubled; the bot name fills the lead', async () => {
    vi.mocked(leads.findLeadByPhone).mockResolvedValue({ ...LEAD, 'Prospect Name': 'WhatsApp +919876501234' } as any);
    vi.mocked(leads.getLead).mockResolvedValue({ ...LEAD, 'Prospect Name': 'WhatsApp +919876501234' } as any);
    vi.mocked(leads.updateLead).mockClear();
    // the customer's "Testing" already came by webhook
    await handleWebhook(inbound({ profile_name: undefined, event_response_id: 's-1', created: new Date(t0 + 12_000).toISOString(), wab_response: { type: 'text', text: { body: 'Testing' } } }));
    vi.mocked(leads.updateLead).mockClear();
    const list = (await dispatchMessages()).map((m: any) => [m.direction, m.agent, m.text.split('\n')[0]]);
    expect(list).toEqual([
      ['Outbound', 'Chat360 Bot', 'Hello! 👋 Welcome to Amaya Senior Living. 🌿'],
      ['Inbound', '', 'Testing'],
      ['Outbound', 'Chat360 Bot', '📄 Amaya Senior Living Brochure'],
      ['Outbound', 'it@veravitaliving.com', 'I will call you today'],
    ]);
    expect(calls.filter((u) => u.includes('/listing/active/')).length).toBe(1);
    expect(leads.updateLead).toHaveBeenCalledWith('ENQ-0007', { 'Prospect Name': 'Testing' }, expect.anything()); // the name given to the bot
    // again right away: nothing new is fetched (20-second pause) and nothing is doubled
    await syncConversation('919876501234', { force: true });
    expect((await messages('9876501234')).length).toBe(4);
    expect(calls.filter((u) => u.includes('/listing/active/')).length).toBe(1); // the room is remembered
  });

  it('a re-sync corrects an existing bot message an older parser stored with the wrong text and time', async () => {
    const coll = await col(CFG.COLL.CHAT_MESSAGES);
    await (await col(CFG.COLL.CHAT_CONTACTS)).insertOne({ phoneLast10: '9876501234', phone: '+919876501234', c360RoomId: ROOM, status: 'Open' } as any);
    // pretend an earlier version stored the welcome bot message (m-1) with a button label and a stale time
    await coll.insertOne({ _id: 'C360-m-1' as any, dedupeKey: 'c360:m-1', phone: '+919876501234', phoneLast10: '9876501234', direction: 'Outbound', agent: 'Chat360 Bot', text: 'For Yourself', timestamp: new Date(t0 - 500_000), createdAt: new Date(t0 - 500_000) });
    await syncConversation('919876501234', { force: true });
    const welcome = (await messages('9876501234')).find((m: any) => m.id === 'C360-m-1');
    expect(welcome?.text).toBe('Hello! 👋 Welcome to Amaya Senior Living. 🌿\n\nMay I know your name, please?');
    expect(welcome?.timestamp).toBe(new Date(t0 + 1000).toISOString());
  });

  it('no Chat360 login: the chat shows what the CRM has, without errors', async () => {
    await settingSet('chat360LoginEmail', '', 'test');
    await handleWebhook(inbound({ event_response_id: 's-9' }));
    expect((await dispatchMessages()).length).toBe(1);
    expect(calls).toEqual([]);
  });

  async function dispatchMessages() {
    const { messagesWithSync } = await import('../server/modules/chat360');
    return messagesWithSync('919876501234');
  }
});

describe('bringing in old chats from Chat360', () => {
  const tokenFor = (userId: number) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ token_type: 'access', exp: Math.floor(Date.now() / 1000) + 3600, user_id: userId })).toString('base64url')}.sig`;
  const iso = (ms: number) => new Date(ms).toISOString().replace('Z', '');
  const rooms = [
    { room_id: 'room-a', updated_on: iso(Date.now() - 3600e3), last_message: 'Thank you', variables: { '@name': 'Anita', '@user_number': '919876501234' } },
    { room_id: 'room-b', updated_on: iso(Date.now() - 7200e3), last_message: 'Hi', variables: { '@name': '@name', '@user_number': '918888777766' } },
  ];
  let spy: any;
  beforeEach(async () => {
    await settingSet('chat360LoginEmail', 'crm@amaya.test', 'test');
    await t.secret('CHAT360_LOGIN_PASSWORD', 'pw-bf-' + Math.random().toString(36).slice(2));
    spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (url.endsWith('/api/auth/login')) return json({ access: tokenFor(104984) });
      if (url.includes('/listing/active/104984')) {
        const at = Number(new URL(url).searchParams.get('current_length'));
        return json({ data: at === 0 ? rooms : [], has_more: at === 0 });
      }
      const m = /clientwidget_updated\/(room-[ab])\/messages/.exec(url);
      if (m) return json({ history: [{ text: `Welcome (${m[1]})`, sender: 'bot', message_id: `${m[1]}-1`, created_on: iso(Date.now() - 3600e3), extra: {} }], previous_cursor: null });
      return new Response('{}', { status: 404 });
    });
  });
  afterEach(() => spy.mockRestore());

  it('every chat gets its conversation; leads still called "WhatsApp +91…" get the name given to the bot; running again adds nothing', async () => {
    vi.mocked(leads.findLeadByPhone).mockImplementation(async (p: string) => (String(p).endsWith('9876501234') ? ({ ...LEAD, 'Prospect Name': 'WhatsApp +919876501234' } as any) : null));
    vi.mocked(leads.updateLead).mockClear();
    let step: any = {};
    let total = { rooms: 0, named: 0, synced: 0, added: 0 };
    for (let i = 0; i < 5; i++) {
      const r = await backfillFromChat360(step);
      total = { rooms: total.rooms + r.rooms, named: total.named + r.named, synced: total.synced + r.synced, added: total.added + r.added };
      if (r.done) break;
      step = { phase: r.phase, offset: r.offset };
    }
    expect(total).toEqual({ rooms: 2, named: 1, synced: 2, added: 2 });
    expect(leads.updateLead).toHaveBeenCalledWith('ENQ-0007', { 'Prospect Name': 'Anita' }, expect.anything());
    expect((await messages('8888777766')).map((m) => m.text)).toEqual(['Welcome (room-b)']); // a chat the CRM had never seen
    expect((await contacts()).length).toBe(2);
    // again (the stand-in lead keeps its made-up name, so only the messages are checked): nothing doubled
    const again = await backfillFromChat360({});
    const again2 = await backfillFromChat360({ phase: again.phase, offset: again.offset });
    expect(again.added + again2.added).toBe(0); // no message added twice
    expect((await messages('9876501234')).length).toBe(1);
  });
});
