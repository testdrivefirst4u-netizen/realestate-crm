/**
 * Team Chat (server: modules/teamChat.ts) — private 1:1 messages between the company's own people, like Zoho Cliq
 * inside the CRM: who is online now, unread counts, "Seen" ticks, and a CRM extra — share a lead into the chat,
 * which the other person opens in one tap.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCheck, ChevronLeft, ContactRound, MessageCircle, Search, Send, X } from 'lucide-react';
import { api, type TeamChatMessage, type TeamChatPerson } from '../../core/api';
import { onLive } from '../../core/live';
import { F } from '../../core/config';
import { formatRelative } from '../../core/dates';
import { roleLabel } from '../../core/rbac';
import type { Lead, UserAccount } from '../../types/crm';
import { reportError, toAppError } from '../../core/errors';
import { toast } from '../../core/notifications';
import { Avatar } from '../../components/Avatar';
import { Button, EmptyState, InlineNotice, LoadingState, cx, inputCls } from '../../components/ui';

const errText = (s: string, e: unknown) => toAppError(reportError(s, e)).userMessage;
const when = (iso: string) => (iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

export interface TeamChatViewProps {
  currentUser: UserAccount | null;
  leads: Lead[];
  onOpenLead: (id: string) => void;
}

/** Avatar with the little presence dot (green = online now, grey = away). */
export const PersonAvatar: React.FC<{ p: TeamChatPerson; size?: 'sm' | 'md' }> = ({ p, size = 'md' }) => (
  <span className="relative flex-none">
    <Avatar user={p} size={size} />
    <span className={cx('absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full ring-2 ring-white', p.online ? 'bg-[#2FBF71]' : 'bg-[#C6D4DF]')} aria-label={p.online ? 'Online' : 'Offline'} role="img" />
  </span>
);

/** A shared lead inside a message bubble: tap to open the lead. */
const LeadChip: React.FC<{ leadId: string; leads: Lead[]; mine: boolean; onOpenLead: (id: string) => void }> = ({ leadId, leads, mine, onOpenLead }) => {
  const lead = leads.find((l) => l[F.ID] === leadId);
  return (
    <button type="button" onClick={() => onOpenLead(leadId)}
      className={cx('mt-1 flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] font-semibold', mine ? 'bg-white/15 text-white hover:bg-white/25' : 'bg-[#EAF4FB] text-[#0B5E9C] hover:bg-[#DCEDf9]')}>
      <ContactRound size={15} className="flex-none" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">{lead ? String(lead[F.NAME] || leadId) : leadId}</span>
      <span className={cx('flex-none text-[10px] font-bold uppercase tracking-wide', mine ? 'text-white/70' : 'text-[#5E8AAB]')}>{lead ? String(lead[F.STAGE] || 'Lead') : 'Lead'}</span>
    </button>
  );
};

/* ------------------------------- the conversation ------------------------------ */
/** One conversation (also used by the floating dock, where `compact` keeps the back button visible). */
export const ThreadPanel: React.FC<{
  person: TeamChatPerson; leads: Lead[]; onOpenLead: (id: string) => void; onBack: () => void; onActivity: () => void;
  compact?: boolean;
  /** Docked popup (desktop bar): the back button minimises, this X closes the chat window. */
  onClose?: () => void;
}> = ({ person, leads, onOpenLead, onBack, onActivity, compact, onClose }) => {
  const [msgs, setMsgs] = useState<TeamChatMessage[] | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [attach, setAttach] = useState<{ id: string; name: string } | null>(null);
  const [picking, setPicking] = useState(false);
  const [leadQuery, setLeadQuery] = useState('');
  const boxRef = useRef<HTMLDivElement>(null);
  const inRef = useRef(-1);
  const dingRef = useRef<HTMLAudioElement | null>(null);
  const ding = () => { try { if (!dingRef.current) { dingRef.current = new Audio('/mixkit-doorbell-single-press-333.wav'); dingRef.current.volume = 0.5; } dingRef.current.currentTime = 0; void dingRef.current.play().catch(() => undefined); } catch { /* ignore */ } };

  const load = async () => {
    try {
      const r = await api.teamChat.thread(person.id);
      setMsgs(r.messages);
      const incoming = r.messages.filter((m) => !m.mine).length;
      if (inRef.current >= 0 && incoming > inRef.current) { ding(); onActivity(); }
      inRef.current = incoming;
    } catch { /* keep polling */ }
  };
  useEffect(() => {
    inRef.current = -1; setMsgs(null); setText(''); setAttach(null); setPicking(false);
    let on = true; let t: ReturnType<typeof setTimeout>;
    const loop = async () => { if (!on) return; await load(); if (on) t = setTimeout(loop, 5000); };
    void loop();
    return () => { on = false; clearTimeout(t); };
  }, [person.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { boxRef.current?.scrollTo(0, boxRef.current.scrollHeight); }, [msgs?.length]);
  // a realtime push re-reads this conversation at once, instead of waiting for the poll
  const pollRef = useRef<() => void>(() => undefined);
  pollRef.current = () => void load();
  useEffect(() => onLive((c) => { if (!c.recordType || c.recordType === 'TeamChat') pollRef.current(); }), []);

  const send = async () => {
    const v = text.trim();
    if ((!v && !attach) || sending) return;
    setSending(true);
    try {
      const r = await api.teamChat.send({ to: person.id, text: v, ...(attach ? { leadId: attach.id } : {}) });
      setMsgs((p) => [...(p || []), r.message]);
      setText(''); setAttach(null);
      onActivity();
    } catch (e) { toast('Not sent', errText('teamChat.send', e), 'alert'); }
    finally { setSending(false); }
  };

  const q = leadQuery.trim().toLowerCase();
  const leadHits = useMemo(() => {
    if (!picking) return [];
    const match = (l: Lead) => !q || String(l[F.NAME] || '').toLowerCase().includes(q) || String(l[F.ID] || '').toLowerCase().includes(q) || String(l[F.PHONE] || '').includes(q);
    return leads.filter(match).slice(0, 8);
  }, [picking, q, leads]);

  const lastMine = msgs ? [...msgs].reverse().find((m) => m.mine) : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#F7FAFD]">
      <div className="flex items-center gap-2.5 border-b border-[#E3EDF5] bg-white px-3 py-2.5">
        <button type="button" className={cx('rounded p-1 text-[#5E778C] hover:bg-[#F2F7FB]', !compact && 'lg:hidden')} onClick={onBack} aria-label="Back"><ChevronLeft size={18} /></button>
        <PersonAvatar p={person} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-[#0B2A44]">{person.name}</p>
          <p className="truncate text-[11px] text-[#5E778C]">
            {person.online ? <span className="font-semibold text-[#1E9E5A]">Online</span> : person.lastSeenAt ? `Last seen ${formatRelative(person.lastSeenAt)}` : roleLabel(person.role)}
            {person.online || !person.lastSeenAt ? ` · ${roleLabel(person.role)}` : ''}
          </p>
        </div>
        {onClose && <button type="button" onClick={onClose} className="rounded p-1 text-[#5E778C] hover:bg-[#F2F7FB]" aria-label="Close chat"><X size={16} /></button>}
      </div>

      <div ref={boxRef} className={cx('flex-1 space-y-2 overflow-y-auto', compact ? 'p-3' : 'p-4')}>
        {!msgs ? <LoadingState /> : msgs.map((m) => (
          <div key={m.id} className={cx('max-w-[78%] break-words rounded-2xl px-3.5 py-2 text-[13px] leading-relaxed', m.mine ? 'ml-auto rounded-br-sm bg-[#0B6BB0] text-white' : 'rounded-bl-sm bg-white text-[#0B2A44] ring-1 ring-[#E3EDF5]')}>
            {m.text}
            {m.leadId && <LeadChip leadId={m.leadId} leads={leads} mine={m.mine} onOpenLead={onOpenLead} />}
            <span className={cx('mt-0.5 flex items-center gap-1 text-[10px]', m.mine ? 'justify-end text-white/70' : 'text-[#9CB0C0]')}>
              {when(m.at)}
              {m.mine && m.id === lastMine?.id && m.readAt && <span className="inline-flex items-center gap-0.5 font-semibold text-[#9BE3FF]"><CheckCheck size={12} aria-hidden="true" />Seen</span>}
            </span>
          </div>
        ))}
        {msgs && !msgs.length && <p className="text-center text-xs text-[#7E93A6]">No messages yet — say hello to {person.name.split(' ')[0]}.</p>}
      </div>

      <div className="border-t border-[#E3EDF5] bg-white p-3">
        {attach && (
          <div className="mb-2 inline-flex items-center gap-2 rounded-full bg-[#EAF4FB] py-1 pl-3 pr-1.5 text-[12px] font-semibold text-[#0B5E9C]">
            <ContactRound size={14} aria-hidden="true" /> {attach.name}
            <button type="button" onClick={() => setAttach(null)} className="rounded-full p-0.5 hover:bg-[#D7E9F7]" aria-label="Remove the lead"><X size={13} /></button>
          </div>
        )}
        {picking && (
          <div className="mb-2 rounded-xl border border-[#D3E3F0] bg-[#F7FAFC] p-2">
            <input autoFocus className={inputCls} placeholder="Find a lead by name, ID or phone…" value={leadQuery} onChange={(e) => setLeadQuery(e.target.value)} aria-label="Find a lead" />
            <ul className="mt-1 max-h-44 overflow-y-auto">
              {leadHits.map((l) => (
                <li key={String(l[F.ID])}>
                  <button type="button" onClick={() => { setAttach({ id: String(l[F.ID]), name: String(l[F.NAME] || l[F.ID]) }); setPicking(false); setLeadQuery(''); }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] hover:bg-[#EAF4FB]">
                    <span className="min-w-0 truncate font-semibold text-[#0B2A44]">{String(l[F.NAME] || l[F.ID])}</span>
                    <span className="flex-none text-[11px] text-[#7E93A6]">{String(l[F.STAGE] || '')}</span>
                  </button>
                </li>
              ))}
              {!leadHits.length && <li className="px-2 py-1.5 text-[12px] text-[#7E93A6]">No matching lead.</li>}
            </ul>
          </div>
        )}
        <div className="flex gap-2">
          <button type="button" onClick={() => setPicking((v) => !v)} title="Share a lead" aria-label="Share a lead" aria-pressed={picking}
            className={cx('flex h-9 w-9 flex-none items-center justify-center rounded-lg border', picking ? 'border-[#0B6BB0] bg-[#EAF4FB] text-[#0B6BB0]' : 'border-[#D3E3F0] text-[#5E778C] hover:bg-[#F2F7FB]')}>
            <ContactRound size={16} aria-hidden="true" />
          </button>
          <input className={inputCls} placeholder={`Message ${person.name.split(' ')[0]}…`} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void send(); } }} />
          <Button variant="primary" size="sm" icon={<Send size={14} />} loading={sending} onClick={() => void send()}>Send</Button>
        </div>
      </div>
    </div>
  );
};

/* ---------------------------------- the screen -------------------------------- */
export const TeamChatView: React.FC<TeamChatViewProps> = ({ currentUser, leads, onOpenLead }) => {
  const [people, setPeople] = useState<TeamChatPerson[] | null>(null);
  const [err, setErr] = useState('');
  const [sel, setSel] = useState('');
  const [query, setQuery] = useState('');

  const load = async () => {
    try { setPeople(await api.teamChat.people()); setErr(''); }
    catch (e) { setErr(errText('teamChat.people', e)); }
  };
  useEffect(() => { let on = true; const loop = () => { if (on) void load(); }; loop(); const t = setInterval(loop, 15000); return () => { on = false; clearInterval(t); }; }, []);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => onLive((c) => { if (!c.recordType || c.recordType === 'TeamChat') void loadRef.current(); }), []);

  const q = query.trim().toLowerCase();
  const filtered = (people || []).filter((p) => !q || p.name.toLowerCase().includes(q) || roleLabel(p.role).toLowerCase().includes(q));
  const online = (people || []).filter((p) => p.online).length;
  const current = (people || []).find((p) => p.id === sel) || null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#D3E3F0] bg-white px-4 py-2.5">
        <div>
          <h2 className="text-lg font-bold text-[#0B2A44]">Team Chat</h2>
          <p className="text-[11px] text-[#5E778C]">{people ? `${online} of ${people.length} teammates online` : 'Private messages inside your team'}</p>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* people list */}
        <aside className={cx('w-full min-h-0 flex-col border-r border-[#E3EDF5] bg-white lg:w-[330px]', current ? 'hidden lg:flex' : 'flex')}>
          <div className="border-b border-[#E3EDF5] p-2">
            <label className="relative block">
              <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[#9CB0C0]" />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search people" aria-label="Search people" className="w-full rounded-lg border border-[#E3EDF5] bg-[#F7FAFC] py-1.5 pl-8 pr-3 text-sm text-[#0B2A44] placeholder:text-[#9CB0C0] focus:border-[#0B6BB0] focus:outline-none" />
            </label>
          </div>
          {err ? <InlineNotice tone="warning" className="m-3">{err}</InlineNotice>
            : !people ? <div className="p-6"><LoadingState /></div>
            : !filtered.length ? <EmptyState icon={<MessageCircle size={24} />} title={q ? 'No matches' : 'No teammates yet'} description={q ? 'Try a different name.' : 'When more people join your team, you can chat with them here.'} className="m-3" />
            : (
              <ul className="min-h-0 flex-1 overflow-y-auto">
                {filtered.map((p) => (
                  <li key={p.id}>
                    <button type="button" onClick={() => setSel(p.id)} className={cx('flex w-full items-center gap-2.5 border-b border-[#EEF3F7] px-3 py-2.5 text-left hover:bg-[#F7FAFB]', sel === p.id && 'bg-[#EAF4FB]')}>
                      <PersonAvatar p={p} />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-semibold text-[#0B2A44]">{p.name}</span>
                          <span className="flex-none text-[10px] text-[#9CB0C0]">{p.lastAt ? formatRelative(p.lastAt) : ''}</span>
                        </span>
                        <span className="mt-0.5 flex items-center justify-between gap-2">
                          <span className={cx('min-w-0 truncate text-xs', p.unread ? 'font-semibold text-[#0B2A44]' : 'text-[#5E778C]')}>
                            {p.lastText ? `${p.lastFromMe ? 'You: ' : ''}${p.lastText}` : roleLabel(p.role)}
                          </span>
                          {p.unread > 0 && <span className="flex h-[18px] min-w-[18px] flex-none items-center justify-center rounded-full bg-[#0B6BB0] px-1.5 text-[10px] font-bold text-white">{p.unread > 99 ? '99+' : p.unread}</span>}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
        </aside>

        <main className={cx('min-w-0 flex-1', current ? 'flex' : 'hidden lg:flex')}>
          {current && currentUser ? <ThreadPanel key={current.id} person={current} leads={leads} onOpenLead={onOpenLead} onBack={() => setSel('')} onActivity={() => void loadRef.current()} />
            : <div className="flex flex-1 flex-col items-center justify-center bg-[#F7FAFD] p-6 text-center"><MessageCircle size={34} className="text-[#C9D9E6]" /><p className="mt-2 text-sm font-semibold text-[#5E778C]">Pick a teammate</p><p className="text-xs text-[#7E93A6]">Green dot = online now. Messages stay private between the two of you.</p></div>}
        </main>
      </div>
    </div>
  );
};
