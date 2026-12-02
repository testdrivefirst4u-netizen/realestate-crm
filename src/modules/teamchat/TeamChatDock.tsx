/**
 * The Team Chat dock — modelled on Zoho Cliq's desktop bar:
 *
 * On a computer, a slim white bar sits on the bottom-right edge of every screen with two tabs, Chats (red unread
 * badge) and People (Online / Offline). Opening a conversation docks it on the bar as its own named strip — amber
 * with a red count when messages are waiting — and its chat window pops up above the bar; the back arrow minimises
 * it to the strip, the X closes it. Docked chats survive moving between screens and reloads (localStorage).
 *
 * On a phone, the same thing lives behind a floating chat bubble instead, since the bottom edge belongs to the tab bar.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Maximize2, MessageCircle, MessageSquareText, Search, Users, X } from 'lucide-react';
import { api, type TeamChatPerson } from '../../core/api';
import { onLive } from '../../core/live';
import { formatRelative } from '../../core/dates';
import { roleLabel } from '../../core/rbac';
import { viewHref } from '../../core/views';
import type { Lead } from '../../types/crm';
import { toast } from '../../core/notifications';
import { InlineNotice, LoadingState, cx } from '../../components/ui';
import { PersonAvatar, ThreadPanel } from './TeamChatView';

export interface TeamChatDockProps {
  leads: Lead[];
  onOpenLead: (id: string) => void;
  /** Unread total from the shell (shown on the Chats tab / bubble even while everything is closed). */
  unread: number;
  /** Re-check the sidebar/bubble badge (called after reading or sending). */
  onUnreadChanged?: () => void;
}

/** This device remembers which chats are docked on the bar. */
const DOCKED_KEY = 'crm_teamchat_docked';
const MAX_DOCKED = 3;

export const TeamChatDock: React.FC<TeamChatDockProps> = ({ leads, onOpenLead, unread, onUnreadChanged }) => {
  const router = useRouter();
  const [people, setPeople] = useState<TeamChatPerson[] | null>(null);
  const [err, setErr] = useState('');
  const [query, setQuery] = useState('');
  // desktop bar
  const [panel, setPanel] = useState<'chats' | 'people' | null>(null);
  const [docked, setDocked] = useState<string[]>([]);
  const [active, setActive] = useState('');
  // phone bubble
  const [mOpen, setMOpen] = useState(false);
  const [mSel, setMSel] = useState('');
  const [mTab, setMTab] = useState<'chats' | 'people'>('chats');
  const autoTab = useRef(false);

  useEffect(() => {
    try { const saved = JSON.parse(localStorage.getItem(DOCKED_KEY) || '[]'); if (Array.isArray(saved)) setDocked(saved.filter((x) => typeof x === 'string').slice(0, MAX_DOCKED)); } catch { /* storage blocked */ }
  }, []);
  useEffect(() => {
    try { localStorage.setItem(DOCKED_KEY, JSON.stringify(docked)); } catch { /* storage blocked */ }
  }, [docked]);

  // the last unread count seen per person, so a rise means a message just landed: ding, toast, and dock its strip
  const seenRef = useRef<Map<string, number> | null>(null);
  const dingRef = useRef<HTMLAudioElement | null>(null);
  const ding = () => { try { if (!dingRef.current) { dingRef.current = new Audio('/mixkit-doorbell-single-press-333.wav'); dingRef.current.volume = 0.5; } dingRef.current.currentTime = 0; void dingRef.current.play().catch(() => undefined); } catch { /* ignore */ } };

  const load = async () => {
    try {
      const rows = await api.teamChat.people();
      setPeople(rows);
      setErr('');
      const seen = seenRef.current;
      seenRef.current = new Map(rows.map((r) => [r.id, r.unread]));
      if (!seen) return; // first look after opening the CRM: nothing "just" arrived
      // the open conversation dings for itself (and reading it keeps its unread at zero)
      const arrived = rows.filter((p) => p.unread > (seen.get(p.id) ?? 0) && p.id !== active && p.id !== mSel);
      if (arrived.length) {
        ding();
        toast(arrived[0].name, arrived[0].lastText || 'New message', 'info');
        setDocked((d) => {
          const add = arrived.map((p) => p.id).filter((id) => !d.includes(id));
          return add.length ? [...d, ...add].slice(-MAX_DOCKED) : d;
        });
      }
    } catch { setErr('Could not load your team — check your connection.'); }
  };
  const loadRef = useRef(load);
  loadRef.current = load;
  // fast poll while something is open; a slow one otherwise, so the bar's online count stays roughly right
  const needPeople = !!panel || docked.length > 0 || mOpen;
  useEffect(() => {
    let on = true;
    const loop = () => { if (on) void loadRef.current(); };
    loop();
    const t = setInterval(loop, needPeople ? 15000 : 30000);
    const off = onLive((c) => { if (!c.recordType || c.recordType === 'TeamChat') loop(); });
    return () => { on = false; clearInterval(t); off(); };
  }, [needPeople]);
  // opening a thread marks it read on the server — refresh the list and the badge right after
  const reading = active || mSel;
  useEffect(() => {
    if (!reading) return;
    const t = setTimeout(() => { void loadRef.current(); onUnreadChanged?.(); }, 1500);
    return () => clearTimeout(t);
  }, [reading, onUnreadChanged]);
  useEffect(() => {
    if (people && !autoTab.current) { autoTab.current = true; if (!people.some((p) => p.lastAt)) setMTab('people'); }
  }, [people]);

  const onActivity = () => { void loadRef.current(); onUnreadChanged?.(); };
  const openChat = (id: string) => {
    setDocked((d) => (d.includes(id) ? d : [...d, id].slice(-MAX_DOCKED)));
    setActive(id);
    setPanel(null);
  };
  const closeChat = (id: string) => {
    setDocked((d) => d.filter((x) => x !== id));
    setActive((a) => (a === id ? '' : a));
  };

  const q = query.trim().toLowerCase();
  const filtered = (people || []).filter((p) => !q || p.name.toLowerCase().includes(q) || roleLabel(p.role).toLowerCase().includes(q));
  const convs = filtered.filter((p) => p.lastAt);
  const onlinePeople = filtered.filter((p) => p.online);
  const offlinePeople = filtered.filter((p) => !p.online);
  const onlineCount = (people || []).filter((p) => p.online).length;

  /* ------------------------------ shared list pieces ------------------------------ */
  const row = (p: TeamChatPerson, onPick: (id: string) => void) => (
    <li key={p.id}>
      <button type="button" onClick={() => onPick(p.id)} className="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-[#F7FAFB]">
        <PersonAvatar p={p} size="sm" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center justify-between gap-2">
            <span className={cx('truncate text-[13px] text-[#0B2A44]', p.unread ? 'font-bold' : 'font-semibold')}>{p.name}</span>
            <span className="flex-none text-[10px] text-[#9CB0C0]">{p.lastAt ? formatRelative(p.lastAt) : ''}</span>
          </span>
          <span className="flex items-center justify-between gap-2">
            <span className={cx('min-w-0 truncate text-[11.5px]', p.unread ? 'font-semibold text-[#0B2A44]' : 'text-[#7E93A6]')}>
              {p.lastText ? `${p.lastFromMe ? 'You: ' : ''}${p.lastText}` : p.online ? roleLabel(p.role) : p.lastSeenAt ? `Last seen ${formatRelative(p.lastSeenAt)}` : roleLabel(p.role)}
            </span>
            {p.unread > 0 && <span className="flex h-[17px] min-w-[17px] flex-none items-center justify-center rounded-full bg-[#E5484D] px-1 text-[10px] font-bold text-white">{p.unread > 99 ? '99+' : p.unread}</span>}
          </span>
        </span>
      </button>
    </li>
  );

  const section = (label: string, dot: string, list: TeamChatPerson[], onPick: (id: string) => void) => list.length > 0 && (
    <>
      <li className="sticky top-0 z-10 flex items-center gap-1.5 border-b border-[#EEF3F7] bg-[#F7FAFC] px-3 py-1.5 text-[10px] font-bold uppercase tracking-wide text-[#6F94B6]">
        <span className={cx('h-2 w-2 rounded-full', dot)} aria-hidden="true" />{label} — {list.length}
      </li>
      {list.map((p) => row(p, onPick))}
    </>
  );

  const searchBox = (
    <div className="flex-none border-b border-[#E3EDF5] p-2">
      <label className="relative block">
        <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[#9CB0C0]" />
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search people" aria-label="Search people" className="w-full rounded-lg border border-[#E3EDF5] bg-[#F7FAFC] py-1.5 pl-8 pr-3 text-[13px] text-[#0B2A44] placeholder:text-[#9CB0C0] focus:border-[#0B6BB0] focus:outline-none" />
      </label>
    </div>
  );

  const listBody = (kind: 'chats' | 'people', onPick: (id: string) => void) =>
    err ? <InlineNotice tone="warning" className="m-3">{err}</InlineNotice>
      : !people ? <div className="flex-1 p-6"><LoadingState /></div>
      : !filtered.length ? <p className="flex-1 p-6 text-center text-xs text-[#7E93A6]">{q ? 'No matches — try a different name.' : 'When more people join your team, you can chat with them here.'}</p>
      : kind === 'chats' ? (
        convs.length
          ? <ul className="min-h-0 flex-1 overflow-y-auto">{convs.map((p) => row(p, onPick))}</ul>
          : <p className="flex-1 p-6 text-center text-xs text-[#7E93A6]">No chats yet — open People and say hello.</p>
      ) : (
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {section('Online', 'bg-[#2FBF71]', onlinePeople, onPick)}
          {section('Offline', 'bg-[#C6D4DF]', offlinePeople, onPick)}
        </ul>
      );

  /* ---------------------------------- desktop bar ---------------------------------- */
  const dockedPeople = docked.map((id) => (people || []).find((p) => p.id === id)).filter((p): p is TeamChatPerson => !!p);
  const activePerson = dockedPeople.find((p) => p.id === active) || null;

  const tabBtn = (key: 'chats' | 'people', label: string, Icon: typeof MessageSquareText, badge: number) => {
    const on = panel === key;
    return (
      <button type="button" onClick={() => setPanel(on ? null : key)} aria-pressed={on}
        className={cx('flex h-full w-[66px] flex-col items-center justify-center gap-0.5 text-[9.5px] leading-none', on ? 'bg-[#EAF4FB] font-bold text-[#0B6BB0]' : 'font-semibold text-[#5E778C] hover:bg-[#F7FAFC] hover:text-[#0B2A44]')}>
        <span className="relative">
          <Icon size={17} aria-hidden="true" />
          {badge > 0 && <span className="absolute -right-2.5 -top-1.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#E5484D] px-1 text-[9.5px] font-extrabold text-white ring-2 ring-white">{badge > 99 ? '99+' : badge}</span>}
        </span>
        {label}
      </button>
    );
  };

  const desktop = (
    <div className="z-30 hidden h-11 flex-none items-stretch border-t border-[#D3E3F0] bg-white shadow-[0_-2px_10px_rgba(8,30,51,0.06)] lg:flex">
      {/* the tabs on the left of the bar, like Zoho's: Chats | People */}
      <div className="relative flex items-stretch">
        {panel && (
          <div className="absolute bottom-full left-2 flex h-[480px] w-[340px] flex-col overflow-hidden rounded-t-xl border border-b-0 border-[#D3E3F0] bg-white shadow-[0_-10px_36px_rgba(8,30,51,0.28)]">
            <div className="flex flex-none items-center gap-2 bg-[#0B2A44] px-3 py-2 text-white">
              <MessageCircle size={16} aria-hidden="true" />
              <div className="min-w-0 flex-1 leading-tight">
                <p className="text-[13px] font-bold">{panel === 'chats' ? 'Chats' : 'People'}</p>
                <p className="truncate text-[10px] text-[#9CB8CF]">{people ? `${onlineCount} online of ${people.length}` : 'Who is online, who is away'}</p>
              </div>
              <button type="button" onClick={() => router.push(viewHref('teamchat'))} className="rounded p-1.5 text-[#BFD3E6] hover:bg-white/10 hover:text-white" title="Open full screen" aria-label="Open full screen"><Maximize2 size={14} /></button>
              <button type="button" onClick={() => setPanel(null)} className="rounded p-1.5 text-[#BFD3E6] hover:bg-white/10 hover:text-white" aria-label="Close"><X size={15} /></button>
            </div>
            {searchBox}
            {listBody(panel, openChat)}
          </div>
        )}
        {tabBtn('chats', 'Chats', MessageSquareText, unread)}
        <span className="my-2 w-px bg-[#EEF3F7]" aria-hidden="true" />
        {tabBtn('people', 'People', Users, 0)}
      </div>
      <span className="my-2 w-px bg-[#E3EDF5]" aria-hidden="true" />

      {/* docked conversations — each its own strip on the bar, amber when messages are waiting */}
      <div className="flex min-w-0 items-stretch gap-1.5 pl-1.5">
        {dockedPeople.map((p) => (
          <div key={p.id} className="relative flex items-stretch">
            {active === p.id && (
              <div className="absolute bottom-full left-0 flex h-[460px] w-[340px] flex-col overflow-hidden rounded-t-xl border border-b-0 border-[#D3E3F0] bg-white shadow-[0_-10px_36px_rgba(8,30,51,0.28)]">
                <ThreadPanel compact person={p} leads={leads} onOpenLead={onOpenLead} onBack={() => setActive('')} onClose={() => closeChat(p.id)} onActivity={onActivity} />
              </div>
            )}
            <div className={cx('my-1 flex w-[212px] items-center gap-2 rounded-md border pl-1.5 pr-1', p.unread ? 'border-[#EBD79A] bg-[#FBF0C8]' : 'border-[#E3EDF5] bg-[#F7FAFC]')}>
              <button type="button" onClick={() => setActive((a) => (a === p.id ? '' : p.id))} className="flex min-w-0 flex-1 items-center gap-2 text-left" title={p.online ? `${p.name} · Online` : p.name}>
                <PersonAvatar p={p} size="sm" />
                {p.unread > 0 && <span className="flex h-[17px] min-w-[17px] flex-none items-center justify-center rounded-full bg-[#E5484D] px-1 text-[10px] font-bold text-white">{p.unread > 99 ? '99+' : p.unread}</span>}
                <span className="min-w-0 flex-1 truncate text-[12px] font-bold text-[#0B2A44]">{p.name}</span>
              </button>
              <button type="button" onClick={() => closeChat(p.id)} className="rounded p-1 text-[#8AA0B2] hover:bg-black/5 hover:text-[#0B2A44]" aria-label={`Close chat with ${p.name}`}><X size={14} /></button>
            </div>
          </div>
        ))}
      </div>

      {/* right side of the bar: who is online, and the full screen */}
      <div className="ml-auto flex flex-none items-center gap-1 pr-3">
        <button type="button" onClick={() => setPanel((v) => (v === 'people' ? null : 'people'))} className="flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-semibold text-[#5E778C] hover:bg-[#F7FAFC] hover:text-[#0B2A44]" title="Who is online">
          <span className="h-2 w-2 rounded-full bg-[#2FBF71]" aria-hidden="true" />{people ? `${onlineCount} online` : 'Team'}
        </button>
        <button type="button" onClick={() => router.push(viewHref('teamchat'))} className="rounded-md p-1.5 text-[#5E778C] hover:bg-[#F7FAFC] hover:text-[#0B2A44]" title="Open Team Chat full screen" aria-label="Open Team Chat full screen"><Maximize2 size={15} /></button>
      </div>
    </div>
  );

  /* ----------------------------------- phone bubble ---------------------------------- */
  const mCurrent = (people || []).find((p) => p.id === mSel) || null;
  const phone = !mOpen ? (
    <button type="button" onClick={() => setMOpen(true)} aria-label="Open Team Chat"
      className="fixed bottom-24 right-4 z-30 flex items-center justify-center rounded-full bg-[#0B6BB0] text-white shadow-[0_8px_24px_rgba(11,107,176,0.45)] hover:bg-[#0B5E9C] lg:hidden"
      style={{ height: 52, width: 52 }}>
      <MessageCircle size={24} aria-hidden="true" />
      {unread > 0 && <span className="absolute -right-1 -top-1 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-[#E5484D] px-1 text-[11px] font-extrabold text-white ring-2 ring-white">{unread > 99 ? '99+' : unread}</span>}
    </button>
  ) : (
    <div className="fixed bottom-24 right-3 z-30 flex w-[min(94vw,370px)] flex-col overflow-hidden rounded-2xl border border-[#D3E3F0] bg-white shadow-[0_18px_50px_rgba(8,30,51,0.35)] lg:hidden" style={{ height: 'min(560px, 72vh)' }} role="dialog" aria-label="Team Chat">
      <div className="flex flex-none items-center gap-2 bg-[#0B2A44] px-3 py-2.5 text-white">
        <MessageCircle size={17} aria-hidden="true" />
        <div className="min-w-0 flex-1 leading-tight">
          <p className="text-[13.5px] font-bold">Team Chat</p>
          <p className="truncate text-[10.5px] text-[#9CB8CF]">{people ? `${onlineCount} online of ${people.length}` : 'Who is online, who is away'}</p>
        </div>
        <button type="button" onClick={() => router.push(viewHref('teamchat'))} className="rounded p-1.5 text-[#BFD3E6] hover:bg-white/10 hover:text-white" title="Open full screen" aria-label="Open full screen"><Maximize2 size={15} /></button>
        <button type="button" onClick={() => { setMOpen(false); setMSel(''); }} className="rounded p-1.5 text-[#BFD3E6] hover:bg-white/10 hover:text-white" aria-label="Close"><X size={16} /></button>
      </div>
      {mCurrent ? (
        <ThreadPanel compact person={mCurrent} leads={leads} onOpenLead={onOpenLead} onBack={() => setMSel('')} onActivity={onActivity} />
      ) : (
        <>
          {searchBox}
          {listBody(mTab, setMSel)}
          <nav className="flex flex-none border-t border-[#E3EDF5] bg-white" aria-label="Team Chat sections">
            {([
              { key: 'chats' as const, label: 'Chats', icon: MessageSquareText, badge: unread },
              { key: 'people' as const, label: 'People', icon: Users, badge: 0 },
            ]).map((tb) => {
              const on = mTab === tb.key;
              return (
                <button key={tb.key} type="button" onClick={() => setMTab(tb.key)} aria-pressed={on}
                  className={cx('flex flex-1 flex-col items-center gap-0.5 py-2 text-[10.5px]', on ? 'font-bold text-[#0B6BB0]' : 'font-semibold text-[#5E778C] hover:text-[#0B2A44]')}>
                  <span className="relative">
                    <tb.icon size={18} aria-hidden="true" />
                    {tb.badge > 0 && <span className="absolute -right-2.5 -top-1.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#E5484D] px-1 text-[9.5px] font-extrabold text-white ring-2 ring-white">{tb.badge > 99 ? '99+' : tb.badge}</span>}
                  </span>
                  {tb.label}
                </button>
              );
            })}
          </nav>
        </>
      )}
    </div>
  );

  return (
    <>
      {desktop}
      {phone}
    </>
  );
};
