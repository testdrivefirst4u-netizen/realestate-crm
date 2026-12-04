/**
 * AI Caller (/callbot; server: modules/aiCaller.ts) — the company's OWN calling bot. Everything that makes it
 * "the bot" is trained here and stored in the CRM: persona, opening, goal, languages, knowledge (the project
 * library is merged in automatically). The simulator runs the same brain as a text chat, so it is trained and
 * tested with zero telephony; the queue is what the company's voice engine (voice-agent/) picks up and calls.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Bot, PhoneOutgoing, Play, RefreshCw, Save, Send, Square, Trash2 } from 'lucide-react';
import { api, type AiCallerConfig, type AiCallJobView } from '../../core/api';
import { F } from '../../core/config';
import { reportError, toAppError } from '../../core/errors';
import { toast } from '../../core/notifications';
import type { Lead } from '../../types/crm';
import { Badge, Button, Card, EmptyState, Field, InlineNotice, cx, inputCls } from '../../components/ui';

const errText = (s: string, e: unknown) => toAppError(reportError(s, e)).userMessage;
const when = (iso: string) => (iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const STATUS_TONE: Record<AiCallJobView['status'], 'muted' | 'sage' | 'amber' | 'rust'> = { queued: 'amber', calling: 'sage', done: 'sage', failed: 'rust', cancelled: 'muted' };

export const AiCallerView: React.FC<{ leads: Lead[] }> = ({ leads }) => {
  const [cfg, setCfg] = useState<AiCallerConfig | null>(null);
  const [queue, setQueue] = useState<AiCallJobView[]>([]);
  const [failedMsg, setFailedMsg] = useState('');
  const [saving, setSaving] = useState(false);
  // simulator
  const [chat, setChat] = useState<Array<{ role: 'customer' | 'bot'; text: string }>>([]);
  const [simLead, setSimLead] = useState('');
  const [simText, setSimText] = useState('');
  const [simBusy, setSimBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  // queue a call
  const [pick, setPick] = useState('');

  const load = async () => {
    try { const r = await api.aiCaller.get(); setCfg(r.config); setQueue(r.queue); setFailedMsg(''); }
    catch (e) { setFailedMsg(errText('aiCaller.get', e)); }
  };
  useEffect(() => { void load(); const t = setInterval(() => void load(), 20000); return () => clearInterval(t); }, []);
  useEffect(() => { boxRef.current?.scrollTo(0, boxRef.current.scrollHeight); }, [chat.length]);

  const save = async () => {
    if (!cfg) return;
    setSaving(true);
    try { setCfg(await api.aiCaller.save(cfg)); toast('Saved', 'The bot speaks from this training on its very next call.', 'success'); }
    catch (e) { toast('Not saved', errText('aiCaller.save', e), 'alert'); }
    finally { setSaving(false); }
  };

  const simulate = async (text: string) => {
    if (simBusy) return;
    setSimBusy(true);
    const history = chat;
    if (text) setChat((c) => [...c, { role: 'customer', text }]);
    try {
      const r = await api.aiCaller.simulate({ history, text, ...(simLead ? { leadId: simLead } : {}) });
      setChat((c) => [...c, { role: 'bot', text: r.reply }]);
    } catch (e) { toast('Simulator', errText('aiCaller.simulate', e), 'alert'); }
    finally { setSimBusy(false); }
  };

  const queueCall = async () => {
    const lead = leads.find((l) => String(l[F.ID]) === pick || String(l[F.PHONE] || '').replace(/\D/g, '').endsWith(pick.replace(/\D/g, '')) && pick.replace(/\D/g, '').length >= 10);
    if (!lead) { toast('Not found', 'Enter a lead ID (ENQ-0001) or a full phone number.', 'alert'); return; }
    try {
      await api.aiCaller.queue({ leadId: String(lead[F.ID]) });
      toast('Queued', `${lead[F.NAME]} — the voice engine will call when it next checks in.`, 'success');
      setPick('');
      await load();
    } catch (e) { toast('Not queued', errText('aiCaller.queue', e), 'alert'); }
  };

  const cancel = async (id: string) => {
    try { await api.aiCaller.cancel(id); await load(); }
    catch (e) { toast('Could not cancel', errText('aiCaller.cancel', e), 'alert'); }
  };

  if (failedMsg) return <div className="p-6"><InlineNotice tone="warning">{failedMsg}</InlineNotice></div>;
  if (!cfg) return <p className="p-8 text-center text-xs text-[#5E778C]">Loading…</p>;

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4 sm:p-6">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-[#5E778C]">Your own calling bot. Train it here — the brain, the training and every call stay in your CRM, whatever voice line it runs on.</p>
        <Button variant={cfg.enabled ? 'secondary' : 'primary'} size="sm" icon={cfg.enabled ? <Square size={13} /> : <Play size={13} />} onClick={() => setCfg({ ...cfg, enabled: !cfg.enabled })}>{cfg.enabled ? 'Turn off' : 'Turn on'}</Button>
        <Button variant="primary" size="sm" icon={<Save size={13} />} loading={saving} onClick={() => void save()}>Save</Button>
      </div>
      {!cfg.enabled && <InlineNotice tone="warning">The AI Caller is off: queued calls wait and the voice engine gets nothing. Train and test below, then turn it on and Save.</InlineNotice>}

      <div className="grid gap-4 lg:grid-cols-2">
        {/* training */}
        <Card title={<span className="inline-flex items-center gap-2"><Bot size={15} /> Training</span>} subtitle="Written in your words; the project library is added to its knowledge automatically.">
          <div className="space-y-3">
            <Field label="Who the bot is" hint="Its personality on the phone."><textarea rows={2} className={inputCls} value={cfg.persona} onChange={(e) => setCfg({ ...cfg, persona: e.target.value })} /></Field>
            <Field label="Opening line" hint="You can use {name}, {rm} and {company}."><textarea rows={2} className={inputCls} value={cfg.opening} onChange={(e) => setCfg({ ...cfg, opening: e.target.value })} /></Field>
            <Field label="Goal of the call"><textarea rows={2} className={inputCls} value={cfg.goal} onChange={(e) => setCfg({ ...cfg, goal: e.target.value })} /></Field>
            <Field label="Languages"><input className={inputCls} value={cfg.languages} onChange={(e) => setCfg({ ...cfg, languages: e.target.value })} /></Field>
            <Field label="Extra knowledge" hint="Facts beyond the project library: offers, timings, directions. The bot may only state what its knowledge says."><textarea rows={6} className={inputCls} value={cfg.knowledge} onChange={(e) => setCfg({ ...cfg, knowledge: e.target.value })} /></Field>
          </div>
        </Card>

        {/* simulator */}
        <Card title="Test the brain" subtitle="The same brain as the real call, as a text chat — costs nothing, phones nobody." className="flex flex-col">
          <div className="mb-2 flex gap-2">
            <input className={inputCls} placeholder="Optional: a lead ID (ENQ-0001) to call 'as'" value={simLead} onChange={(e) => setSimLead(e.target.value.trim())} aria-label="Simulate for lead" />
            <Button variant="secondary" size="sm" icon={<RefreshCw size={13} />} onClick={() => setChat([])}>Restart</Button>
          </div>
          <div ref={boxRef} className="h-72 space-y-2 overflow-y-auto rounded-xl border border-[#E3EDF5] bg-[#F7FAFD] p-3">
            {!chat.length && <p className="pt-10 text-center text-xs text-[#7E93A6]">Press “Pick up” — the bot speaks first, like a real call.</p>}
            {chat.map((m, i) => (
              <div key={i} className={cx('max-w-[82%] rounded-2xl px-3 py-2 text-[13px] leading-relaxed', m.role === 'bot' ? 'bg-white text-[#0B2A44] ring-1 ring-[#E3EDF5]' : 'ml-auto bg-[#0B6BB0] text-white')}>{m.text}</div>
            ))}
            {simBusy && <p className="text-xs text-[#7E93A6]">speaking…</p>}
          </div>
          <div className="mt-2 flex gap-2">
            {!chat.length
              ? <Button variant="primary" size="sm" icon={<PhoneOutgoing size={13} />} loading={simBusy} onClick={() => void simulate('')}>Pick up</Button>
              : <>
                  <input className={inputCls} placeholder="Answer as the customer…" value={simText} onChange={(e) => setSimText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && simText.trim()) { e.preventDefault(); const t = simText.trim(); setSimText(''); void simulate(t); } }} />
                  <Button variant="primary" size="sm" icon={<Send size={13} />} loading={simBusy} onClick={() => { const t = simText.trim(); if (t) { setSimText(''); void simulate(t); } }}>Send</Button>
                </>}
          </div>
        </Card>
      </div>

      {/* queue */}
      <Card title={<span className="inline-flex items-center gap-2"><PhoneOutgoing size={15} /> Call queue</span>} subtitle="Your voice engine picks these up in order; each finished call lands on the lead like a normal call — recording, transcript and score.">
        <div className="mb-3 flex flex-wrap gap-2">
          <input className={cx(inputCls, 'max-w-xs')} placeholder="Lead ID or phone number" value={pick} onChange={(e) => setPick(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void queueCall(); } }} aria-label="Lead to call" />
          <Button variant="primary" size="sm" icon={<PhoneOutgoing size={13} />} onClick={() => void queueCall()}>Queue a call</Button>
        </div>
        {!queue.length ? <EmptyState icon={<PhoneOutgoing size={22} />} title="No calls yet" description="Queue one above. Until the voice engine is connected, calls wait here as 'queued'." /> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] border-collapse text-xs text-[#0B2A44]">
              <thead><tr className="border-b border-[#D3E3F0] text-left text-[#5E778C]"><th className="p-2 font-medium">When</th><th className="p-2 font-medium">Lead</th><th className="p-2 font-medium">Status</th><th className="p-2 font-medium">Outcome</th><th className="p-2 font-medium"><span className="sr-only">Actions</span></th></tr></thead>
              <tbody className="divide-y divide-[#EEF4F9]">
                {queue.map((j) => (
                  <tr key={j._id}>
                    <td className="whitespace-nowrap p-2">{when(j.createdAt)}</td>
                    <td className="p-2"><span className="font-semibold">{j.name}</span> <span className="text-[#7E93A6]">· {j.leadId}</span></td>
                    <td className="p-2"><Badge tone={STATUS_TONE[j.status]}>{j.status}</Badge></td>
                    <td className="p-2">{j.outcome || '—'}{j.durationSec ? <span className="text-[#7E93A6]"> · {Math.round(j.durationSec / 60)}m{j.durationSec % 60}s</span> : ''}</td>
                    <td className="p-2">{j.status === 'queued' && <Button variant="secondary" size="xs" icon={<Trash2 size={12} />} onClick={() => void cancel(j._id)}>Cancel</Button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
};
