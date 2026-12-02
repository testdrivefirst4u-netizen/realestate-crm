/**
 * The floating Team Chat dock — like Zoho's "Cliq Mini": a chat bubble in the corner of every CRM screen.
 * Tap it to see who is Online and who is Offline right now, and chat without leaving the page you are on.
 * The full screen (/teamchat) stays for longer conversations; both talk to the same server module.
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
import { InlineNotice, LoadingState, cx } from '../../components/ui';
import { PersonAvatar, ThreadPanel } from './TeamChatView';

export interface TeamChatDockProps {
  leads: Lead[];
  onOpenLead: (id: string) => void;
  /** Unread total from the shell (shown on the bubble even while the panel is closed). */
  unread: number;
  /** Re-check the sidebar/bubble badge (called after reading or sending). */
  onUnreadChanged?: () => void;
}

export const TeamChatDock: React.FC<TeamChatDockProps> = ({ leads, onOpenLead, unread, onUnreadChanged }) => {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [people, setPeople] = useState<TeamChatPerson[] | null>(null);
  const [err, setErr] = useState('');
  const [sel, setSel] = useState('');
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<'chats' | 'people'>('chats');
  // first load only: someone with no conversations yet lands on People, so the panel is never empty
  const autoTab = useRef(false);

  const load = async () => {
    try { setPeople(await api.teamChat.people()); setErr(''); }
    catch { setErr('Could not load your team — check your connection.'); }
  };
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (!open) return;
    let on = true;
    const loop = () => { if (on) void loadRef.current(); };
    loop();
    const t = setInterval(loop, 15000);
    const off = onLive((c) => { if (!c.recordType || c.recordType === 'TeamChat') loop(); });
    return () => { on = false; clearInterval(t); off(); };
  }, [open]);
  // opening a thread marks it read on the server — refresh the list and the badge right after
  useEffect(() => {
    if (!sel) return;
    const t = setTimeout(() => { void loadRef.current(); onUnreadChanged?.(); }, 1500);
    return () => clearTimeout(t);
  }, [sel, onUnreadChanged]);

  useEffect(() => {
    if (people && !autoTab.current) { autoTab.current = true; if (!people.some((p) => p.lastAt)) setTab('people'); }
  }, [people]);

  const current = (people || []).find((p) => p.id === sel) || null;
  const q = query.trim().toLowerCase();
  const filtered = (people || []).filter((p) => !q || p.name.toLowerCase().includes(q) || roleLabel(p.role).toLowerCase().includes(q));
  const convs = filtered.filter((p) => p.lastAt);
  const onlinePeople = filtered.filter((p) => p.online);
  const offlinePeople = filtered.filter((p) => !p.online);

  const row = (p: TeamChatPerson) => (
    <li key={p.id}>
      <button type="button" onClick={() => setSel(p.id)} className="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-[#F7FAFB]">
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
            {p.unread > 0 && <span className="flex h-[17px] min-w-[17px] flex-none items-center justify-center rounded-full bg-[#0B6BB0] px-1 text-[10px] font-bold text-white">{p.unread > 99 ? '99+' : p.unread}</span>}
          </span>
        </span>
      </button>
    </li>
  );

  const section = (label: string, dot: string, list: TeamChatPerson[]) => list.length > 0 && (
    <>
      <li className="sticky top-0 z-10 flex items-center gap-1.5 border-b border-[#EEF3F7] bg-[#F7FAFC] px-3 py-1.5 text-[10px] font-bold uppercase tracking-wide text-[#6F94B6]">
        <span className={cx('h-2 w-2 rounded-full', dot)} aria-hidden="true" />{label} — {list.length}
      </li>
      {list.map(row)}
    </>
  );

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} aria-label="Open Team Chat"
        className="fixed bottom-24 right-4 z-30 flex items-center justify-center rounded-full bg-[#0B6BB0] text-white shadow-[0_8px_24px_rgba(11,107,176,0.45)] hover:bg-[#0B5E9C] lg:bottom-5 lg:right-5"
        style={{ height: 52, width: 52 }}>
        <MessageCircle size={24} aria-hidden="true" />
        {unread > 0 && <span className="absolute -right-1 -top-1 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-[#FF8A65] px-1 text-[11px] font-extrabold text-[#3D1206] ring-2 ring-white">{unread > 99 ? '99+' : unread}</span>}
      </button>
    );
  }

  return (
    <div className="fixed bottom-24 right-3 z-30 flex w-[min(94vw,370px)] flex-col overflow-hidden rounded-2xl border border-[#D3E3F0] bg-white shadow-[0_18px_50px_rgba(8,30,51,0.35)] lg:bottom-5 lg:right-5" style={{ height: 'min(560px, 72vh)' }} role="dialog" aria-label="Team Chat">
      <div className="flex flex-none items-center gap-2 bg-[#0B2A44] px-3 py-2.5 text-white">
        <MessageCircle size={17} aria-hidden="true" />
        <div className="min-w-0 flex-1 leading-tight">
          <p className="text-[13.5px] font-bold">Team Chat</p>
          <p className="truncate text-[10.5px] text-[#9CB8CF]">{people ? `${people.filter((x) => x.online).length} online of ${people.length}` : 'Who is online, who is away'}</p>
        </div>
        <button type="button" onClick={() => router.push(viewHref('teamchat'))} className="rounded p-1.5 text-[#BFD3E6] hover:bg-white/10 hover:text-white" title="Open full screen" aria-label="Open full screen"><Maximize2 size={15} /></button>
        <button type="button" onClick={() => { setOpen(false); setSel(''); }} className="rounded p-1.5 text-[#BFD3E6] hover:bg-white/10 hover:text-white" aria-label="Close"><X size={16} /></button>
      </div>

      {current ? (
        <ThreadPanel compact person={current} leads={leads} onOpenLead={onOpenLead} onBack={() => setSel('')} onActivity={() => { void loadRef.current(); onUnreadChanged?.(); }} />
      ) : (
        <>
          <div className="flex-none border-b border-[#E3EDF5] p-2">
            <label className="relative block">
              <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[#9CB0C0]" />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search people" aria-label="Search people" className="w-full rounded-lg border border-[#E3EDF5] bg-[#F7FAFC] py-1.5 pl-8 pr-3 text-[13px] text-[#0B2A44] placeholder:text-[#9CB0C0] focus:border-[#0B6BB0] focus:outline-none" />
            </label>
          </div>
          {err ? <InlineNotice tone="warning" className="m-3">{err}</InlineNotice>
            : !people ? <div className="flex-1 p-6"><LoadingState /></div>
            : !filtered.length ? <p className="flex-1 p-6 text-center text-xs text-[#7E93A6]">{q ? 'No matches — try a different name.' : 'When more people join your team, you can chat with them here.'}</p>
            : tab === 'chats' ? (
              convs.length
                ? <ul className="min-h-0 flex-1 overflow-y-auto">{convs.map(row)}</ul>
                : <p className="flex-1 p-6 text-center text-xs text-[#7E93A6]">No chats yet — open <button type="button" className="font-bold text-[#0B6BB0] underline" onClick={() => setTab('people')}>People</button> and say hello.</p>
            ) : (
              <ul className="min-h-0 flex-1 overflow-y-auto">
                {section('Online', 'bg-[#2FBF71]', onlinePeople)}
                {section('Offline', 'bg-[#C6D4DF]', offlinePeople)}
              </ul>
            )}

          {/* bottom tabs, like Zoho Cliq's: Chats (with the unread badge) and People */}
          <nav className="flex flex-none border-t border-[#E3EDF5] bg-white" aria-label="Team Chat sections">
            {([
              { key: 'chats' as const, label: 'Chats', icon: MessageSquareText, badge: unread },
              { key: 'people' as const, label: 'People', icon: Users, badge: 0 },
            ]).map((tb) => {
              const on = tab === tb.key;
              return (
                <button key={tb.key} type="button" onClick={() => setTab(tb.key)} aria-pressed={on}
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
};
