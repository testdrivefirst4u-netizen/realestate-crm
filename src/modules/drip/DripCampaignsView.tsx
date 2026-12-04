/**
 * Drip campaigns (/dripcampaigns; server: modules/dripCampaigns.ts). A company builds its own series of steps, each WhatsApp,
 * e-mail or an RM task, for new leads. A campaign starts as a draft and needs a test send before it can run.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Activity, ArrowDown, ChevronRight, FileText, Mail, MessageCircle, Pause, Pencil, Play, Plus, Route, Send, Settings2, Trash2, UserCheck } from 'lucide-react';
import { api, type DripActivity, type DripCampaignView, type DripOverview, type DripStepInput, type DripTemplate } from '../../core/api';
import { reportError, toAppError } from '../../core/errors';
import { toast } from '../../core/notifications';
import { Badge, Button, Card, ConfirmDialog, EmptyState, Field, InlineNotice, Modal, cx, inputCls } from '../../components/ui';

const errText = (scope: string, e: unknown) => toAppError(reportError(scope, e)).userMessage;
const CHANNELS = { whatsapp: { label: 'WhatsApp', icon: MessageCircle }, email: { label: 'E-mail', icon: Mail }, task: { label: 'RM task', icon: UserCheck } } as const;
type Channel = keyof typeof CHANNELS;
const STATUS = { draft: { label: 'Draft', tone: 'muted' }, active: { label: 'Running', tone: 'sage' }, paused: { label: 'Paused', tone: 'amber' }, archived: { label: 'Archived', tone: 'muted' } } as const;

/**
 * The recommended stage journey (see the Stage Message Map): one small campaign per milestone, chained by the
 * stage handover. "Add recommended plan" creates the missing ones as drafts; the templates are suggested names —
 * each campaign is edited to a real approved template before its test.
 */
const DAY = 1440;
const wa = (waitMinutes: number, template: string, params: string[] = ['{name}']): DripStepInput => ({ id: '', channel: 'whatsapp', waitMinutes, template, params, subject: '', body: '', taskName: '', attachments: [] });
const rmTask = (waitMinutes: number, taskName: string): DripStepInput => ({ id: '', channel: 'task', waitMinutes, template: '', params: [], subject: '', body: '', taskName, attachments: [] });
const PLAN: Array<{ name: string; stages: string[]; steps: DripStepInput[] }> = [
  { name: 'Welcome series', stages: ['New'], steps: [wa(0, 'welcome_intro', ['{name}', '{rm}']), wa(2 * DAY, 'project_brochure'), rmTask(4 * DAY, 'Call {name} — no reply to the welcome yet')] },
  { name: 'Qualified push', stages: ['Qualified'], steps: [wa(0, 'qualified_options', ['{name}', '{rm}']), rmTask(2 * DAY, 'Fix the visit date with {name}')] },
  { name: 'Warm nurture', stages: ['Warm'], steps: [wa(0, 'warm_nurture'), wa(3 * DAY, 'visit_invite')] },
  { name: 'Hot close', stages: ['Hot'], steps: [wa(0, 'hot_close'), rmTask(60, 'Call {name} today — hot lead')] },
  { name: 'Re-engage', stages: ['Not Responding'], steps: [wa(0, 'reengage_checkin'), wa(3 * DAY, 'final_followup'), wa(27 * DAY, 'project_update'), wa(30 * DAY, 'price_update')] },
];
// per-channel tint for the step timeline, and per-metric colour for the stat row
const CH_COLOR: Record<Channel, { bg: string; fg: string }> = { whatsapp: { bg: '#E7F7EE', fg: '#0B7A43' }, email: { bg: '#E8F0FE', fg: '#1559C0' }, task: { bg: '#FFF4E0', fg: '#8A5A00' } };
const STAT_COLOR: Record<string, string> = { 'In progress': '#2563EB', Finished: '#16A34A', Stopped: '#64748B', Sent: '#0B6BB0', Skipped: '#B45309', Failed: '#B42318' };
const VAR_HINT = 'You can use {name}, {first_name}, {rm}, {source} and {company}.';

const waitText = (m: number) => (!m ? 'Straight away' : m % 1440 === 0 ? `After ${m / 1440} day${m === 1440 ? '' : 's'}` : m % 60 === 0 ? `After ${m / 60} hour${m === 60 ? '' : 's'}` : `After ${m} minutes`);
const hourText = (h: number) => `${h % 12 || 12} ${h < 12 || h === 24 ? 'am' : 'pm'}`;
/** A step in the builder: waitUnit remembers the picked unit (minutes/hours/days) — the value alone cannot say it when it is 0. */
type StepDraft = DripStepInput & { waitUnit?: number };
const newStep = (channel: Channel = 'whatsapp'): StepDraft => ({ id: '', channel, waitMinutes: 0, waitUnit: 60, template: '', params: [], subject: '', body: '', taskName: '', attachments: [] });
const readBase64 = (file: File) => new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] || ''); r.onerror = () => reject(r.error); r.readAsDataURL(file); });

/* ------------------------------- previews -------------------------------- */
const PREVIEW_VARS: Record<string, string> = { name: 'Rahul Sharma', first_name: 'Rahul', rm: 'Priya', source: 'Facebook', company: 'your company' };
const fillTokens = (text: string) => String(text || '').replace(/\{(\w+)\}/g, (all, k) => (k in PREVIEW_VARS ? PREVIEW_VARS[k] : all));
/** Fill a template body: {name}… variables with sample values, and {{1}}, {{2}}… with the step's values in order. */
function previewBody(body: string, params: string[]): string {
  const vals = (params || []).map((p) => fillTokens(p.includes('=') ? p.split('=').slice(1).join('=') : p));
  return fillTokens(body).replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => vals[Number(n) - 1] ?? m);
}

const WaPreview: React.FC<{ tpl?: DripTemplate; params: string[]; typed: string; attached?: string }> = ({ tpl, params, typed, attached }) => {
  if (!tpl) return typed ? <p className="mt-1 text-[11px] text-[#8A5A00]">Pick “{typed}” from the list to preview it — its text comes from WhatsApp.</p> : null;
  return (
    <div className="mt-1 rounded-xl bg-[#E5DDD5] p-3">
      <p className="mb-1.5 text-[10px] uppercase tracking-wide text-[#5E778C]">Preview · WhatsApp</p>
      <div className="ml-auto max-w-[85%] rounded-lg rounded-tr-sm bg-[#DCF8C6] px-3 py-2 shadow-sm">
        {attached
          ? <div className="mb-1.5 flex items-center gap-1.5 rounded bg-white/70 px-2 py-1.5 text-[11px] font-medium text-[#0B2A44]"><FileText size={13} aria-hidden="true" /><span className="truncate">{attached}</span></div>
          : tpl.header === 'image' && tpl.sampleUrl
            ? <img src={tpl.sampleUrl} alt="" className="mb-1.5 max-h-44 w-full rounded object-cover" />
            : tpl.header !== 'none' && <div className="mb-1.5 flex items-center gap-1.5 rounded bg-white/70 px-2 py-1.5 text-[11px] font-medium capitalize text-[#0B2A44]"><FileText size={13} aria-hidden="true" />{tpl.header} attachment</div>}
        <div className="whitespace-pre-wrap text-[12.5px] leading-snug text-[#0B2A44]">{previewBody(tpl.body, params) || <span className="text-[#7E93A6]">(this template has no body text)</span>}</div>
      </div>
    </div>
  );
};

const EmailPreview: React.FC<{ subject: string; body: string }> = ({ subject, body }) => (!subject && !body) ? null : (
  <div className="mt-1 rounded-lg border border-[#E3EDF5] bg-white p-3 text-xs">
    <p className="mb-1 text-[10px] uppercase tracking-wide text-[#5E778C]">Preview · E-mail</p>
    <div className="font-semibold text-[#0B2A44]">{fillTokens(subject) || '(no subject)'}</div>
    <div className="mt-1 whitespace-pre-wrap text-[#44505c]">{fillTokens(body)}</div>
  </div>
);
const blank = () => ({ id: '', name: '', sources: '', stages: '', onCall: false, hoursFrom: 9, hoursTo: 20, dailyLimit: 200, stopOnVisit: true, steps: [newStep()] });
type Draft = ReturnType<typeof blank>;

const Builder: React.FC<{ draft: Draft; data: DripOverview; onClose: () => void; onSaved: () => void }> = ({ draft: first, data, onClose, onSaved }) => {
  const [d, setD] = useState<Draft>(first);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [attNames, setAttNames] = useState<Record<string, string>>({});
  const [uploading, setUploading] = useState(false);
  const step = (i: number, patch: Partial<StepDraft>) => setD((x) => ({ ...x, steps: x.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  const addFiles = async (i: number, files: FileList | null, single: boolean) => {
    if (!files?.length) return;
    setUploading(true);
    try {
      const added: string[] = [];
      const names: Record<string, string> = {};
      for (const f of Array.from(files)) {
        const res = await api.chat360.uploadFile({ name: f.name, mime: f.type, base64: await readBase64(f) });
        added.push(res.fileId); names[res.fileId] = res.name || f.name;
        if (single) break;
      }
      setAttNames((m) => ({ ...m, ...names }));
      setD((x) => ({ ...x, steps: x.steps.map((s, j) => (j === i ? { ...s, attachments: single ? added.slice(0, 1) : [...(s.attachments || []), ...added].slice(0, 10) } : s)) }));
    } catch (e) {
      toast('Upload failed', errText('drip.upload', e), 'alert');
    } finally {
      setUploading(false);
    }
  };
  const attName = (id: string) => attNames[id] || 'attached file';
  // the picked unit wins; otherwise read it off the value (0 defaults to hours, never silently to days)
  const unit = (s: StepDraft) => s.waitUnit || (s.waitMinutes && s.waitMinutes % 1440 === 0 ? 1440 : s.waitMinutes && s.waitMinutes % 60 === 0 ? 60 : s.waitMinutes ? 1 : 60);
  const save = async () => {
    setBusy(true);
    setProblem('');
    try {
      await api.drip.save({ id: d.id || undefined, name: d.name, sources: d.sources.split(',').map((s) => s.trim()).filter(Boolean), stages: d.stages.split(',').map((s) => s.trim()).filter(Boolean), onCall: d.onCall, hoursFrom: d.hoursFrom, hoursTo: d.hoursTo, dailyLimit: d.dailyLimit, stopOnVisit: d.stopOnVisit, steps: d.steps });
      toast('Campaign saved', 'Send a test before starting it.', 'success');
      onSaved();
    } catch (e) {
      setProblem(errText('drip.save', e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={d.id ? 'Edit drip campaign' : 'New drip campaign'} width="lg" footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={() => void save()}>Save as draft</Button></>}>
      <div className="space-y-4">
        {problem && <InlineNotice tone="warning">{problem}</InlineNotice>}
        <Field label="Campaign name"><input className={inputCls} value={d.name} maxLength={120} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="New Facebook leads" /></Field>
        <Field label="Which new leads join" hint="Enquiry sources, separated by commas, such as Facebook, Website. Leave empty for all new leads. Imported leads never join."><input className={inputCls} value={d.sources} onChange={(e) => setD({ ...d, sources: e.target.value })} placeholder="All new leads" /></Field>
        <Field label="Or start when a lead reaches a stage" hint="Tick the stages that should start this campaign. A lead joins the moment it reaches one of them — even an older lead that moves up later. Leave all unticked to start new leads only (above).">
          {(() => {
            const chosen = new Set(d.stages.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
            const toggle = (st: string) => {
              const picked = (data.stageOptions || []).filter((o) => (o.toLowerCase() === st.toLowerCase() ? !chosen.has(st.toLowerCase()) : chosen.has(o.toLowerCase())));
              setD({ ...d, stages: picked.join(', ') });
            };
            return (data.stageOptions || []).length
              ? <div className="flex flex-wrap gap-1.5">{data.stageOptions.map((st) => { const n = data.stageCounts?.[st]; return <label key={st} className={cx('inline-flex items-center gap-1.5 cursor-pointer rounded-full border px-2.5 py-1 text-[11px]', chosen.has(st.toLowerCase()) ? 'border-[#0B6BB0] bg-[#E8F2FB] text-[#0B2A44] font-medium' : 'border-[#D3E3F0] bg-white text-[#44505c]')}><input type="checkbox" className="h-3.5 w-3.5" checked={chosen.has(st.toLowerCase())} onChange={() => toggle(st)} />{st}{n != null ? <span className="text-[#7E93A6] tabular-nums">· {n}</span> : null}</label>; })}</div>
              : <input className={inputCls} value={d.stages} onChange={(e) => setD({ ...d, stages: e.target.value })} placeholder="e.g. Warm, Qualified" />;
          })()}
        </Field>
        <Field label="Or start after a call" hint="The lead joins the moment a call with them is completed — logged by an RM, or a connected JustConnect call. Works on its own or together with the stages above. Missed calls never start it.">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#2B4A63]">
            <input type="checkbox" className="h-4 w-4" checked={d.onCall} onChange={(e) => setD({ ...d, onCall: e.target.checked })} />
            Start this campaign after a completed call with the lead
          </label>
        </Field>
        <div className="space-y-2">
          {d.steps.map((s, i) => (
            <React.Fragment key={i}>
              {i > 0 && <ArrowDown size={15} className="mx-auto text-[#5E778C]" aria-hidden="true" />}
              <section className="space-y-2 rounded-lg border border-[#D3E3F0] bg-[#F7FBFE] p-3" aria-label={`Step ${i + 1}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <b className="text-xs text-[#0B2A44]">Step {i + 1}</b>
                  <select className={cx(inputCls, 'w-auto py-1.5')} aria-label={`Step ${i + 1} channel`} value={s.channel} onChange={(e) => step(i, { channel: e.target.value as Channel })}>
                    {(Object.keys(CHANNELS) as Channel[]).map((c) => <option key={c} value={c}>{CHANNELS[c].label}</option>)}
                  </select>
                  <label className="inline-flex items-center gap-1.5 text-xs text-[#2B4A63]">Wait
                    <input type="number" min={0} className={cx(inputCls, 'w-20 py-1.5')} aria-label={`Step ${i + 1} wait`} value={s.waitMinutes / unit(s) || 0} onChange={(e) => step(i, { waitMinutes: Math.max(0, Number(e.target.value) || 0) * unit(s), waitUnit: unit(s) })} />
                    <select className={cx(inputCls, 'w-auto py-1.5')} aria-label={`Step ${i + 1} wait unit`} value={unit(s)} onChange={(e) => step(i, { waitUnit: Number(e.target.value), waitMinutes: (s.waitMinutes / unit(s) || 0) * Number(e.target.value) })}><option value={1}>minutes</option><option value={60}>hours</option><option value={1440}>days</option></select>
                  </label>
                  {!s.waitMinutes && <span className="text-[10.5px] font-semibold text-[#1E9E5A]">sends straight away</span>}
                  {d.steps.length > 1 && <button type="button" aria-label={`Remove step ${i + 1}`} className="ml-auto rounded p-1 text-[#A50E0E] hover:bg-white" onClick={() => setD({ ...d, steps: d.steps.filter((_, j) => j !== i) })}><Trash2 size={15} /></button>}
                </div>
                {s.channel === 'whatsapp' && (
                  <>
                    {!data.whatsapp.ready && <InlineNotice tone="warning">{data.whatsapp.reason}</InlineNotice>}
                    <Field label="Approved template" hint="Choose one of your approved WhatsApp templates. WhatsApp only allows approved templates for leads who haven't messaged you in the last 24 hours.">
                      {(data.templates || []).length > 0 && (
                        <select className={cx(inputCls, 'mb-1.5')} aria-label="Pick an approved template" value={data.templates.some((t) => t.name === s.template) ? s.template : ''} onChange={(e) => { if (e.target.value) step(i, { template: e.target.value }); }}>
                          <option value="">Pick an approved template…</option>
                          {data.templates.map((t) => <option key={t.name} value={t.name}>{t.name}{t.header !== 'none' ? ` · ${t.header}` : ''}</option>)}
                        </select>
                      )}
                      <input className={inputCls} value={s.template} onChange={(e) => step(i, { template: e.target.value })} placeholder={(data.templates || []).length ? 'Or type the template name' : 'welcome_message'} />
                    </Field>
                    <Field label="Template values, one per line" hint={`In the template's order, or as first_name={first_name}. ${VAR_HINT}`}><textarea rows={2} className={inputCls} value={s.params.join('\n')} onChange={(e) => step(i, { params: e.target.value.split('\n') })} placeholder="{first_name}" /></Field>
                    {(() => {
                      const tpl = (data.templates || []).find((t) => t.name.toLowerCase() === (s.template || '').toLowerCase());
                      return tpl && tpl.header !== 'none' ? (
                        <Field label={`Header ${tpl.header}`} hint={`This template has a ${tpl.header} header. Attach the ${tpl.header} to send — or leave empty to use the template's sample.`}>
                          {s.attachments?.[0]
                            ? <div className="flex items-center gap-2 text-xs text-[#0B2A44]"><FileText size={13} /><span className="truncate max-w-[220px]">{attName(s.attachments[0])}</span><button type="button" className="text-[#C0392B] hover:underline" onClick={() => step(i, { attachments: [] })}>Remove</button></div>
                            : <label className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-dashed border-[#B9D2E6] px-3 py-1.5 text-xs text-[#0B6BB0] hover:bg-[#F2F8FD]"><Plus size={13} />{uploading ? 'Uploading…' : `Attach ${tpl.header}`}<input type="file" className="hidden" accept={tpl.header === 'image' ? 'image/*' : tpl.header === 'video' ? 'video/*' : '.pdf,application/pdf,.doc,.docx'} onChange={(e) => void addFiles(i, e.target.files, true)} /></label>}
                        </Field>
                      ) : null;
                    })()}
                    <WaPreview tpl={(data.templates || []).find((t) => t.name.toLowerCase() === (s.template || '').toLowerCase())} params={s.params} typed={s.template} attached={s.attachments?.[0] ? attName(s.attachments[0]) : ''} />
                  </>
                )}
                {s.channel === 'email' && (
                  <>
                    {!data.email.ready && <InlineNotice tone="warning">{data.email.reason}</InlineNotice>}
                    <Field label="Subject"><input className={inputCls} value={s.subject} maxLength={200} onChange={(e) => step(i, { subject: e.target.value })} /></Field>
                    <Field label="E-mail text" hint={`${VAR_HINT} An unsubscribe link is added for you.`}><textarea rows={5} className={inputCls} value={s.body} onChange={(e) => step(i, { body: e.target.value })} /></Field>
                    <Field label="Attachments" hint="PDF, image or document files sent with the e-mail (optional).">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(s.attachments || []).map((id) => <span key={id} className="inline-flex items-center gap-1.5 rounded-full border border-[#D3E3F0] bg-[#F7FBFE] px-2.5 py-1 text-[11px] text-[#0B2A44]"><FileText size={12} /><span className="truncate max-w-[160px]">{attName(id)}</span><button type="button" className="text-[#C0392B]" aria-label="Remove attachment" onClick={() => step(i, { attachments: (s.attachments || []).filter((x) => x !== id) })}>×</button></span>)}
                        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-dashed border-[#B9D2E6] px-3 py-1.5 text-[11px] text-[#0B6BB0] hover:bg-[#F2F8FD]"><Plus size={12} />{uploading ? 'Uploading…' : 'Add file'}<input type="file" multiple className="hidden" accept="image/*,video/*,.pdf,application/pdf,.doc,.docx,.xls,.xlsx" onChange={(e) => void addFiles(i, e.target.files, false)} /></label>
                      </div>
                    </Field>
                    <EmailPreview subject={s.subject} body={s.body} />
                  </>
                )}
                {s.channel === 'task' && <Field label="What should the RM do?" hint={VAR_HINT}><input className={inputCls} value={s.taskName} onChange={(e) => step(i, { taskName: e.target.value })} placeholder="Call {name} about a site visit" /></Field>}
              </section>
            </React.Fragment>
          ))}
          {d.steps.length < 10 && <Button variant="secondary" size="sm" icon={<Plus size={13} />} onClick={() => setD({ ...d, steps: [...d.steps, { ...newStep(), waitMinutes: 1440 }] })}>Add a step</Button>}
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Send from"><select className={inputCls} value={d.hoursFrom} onChange={(e) => setD({ ...d, hoursFrom: Number(e.target.value) })}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourText(h)}</option>)}</select></Field>
          <Field label="Until (India time)"><select className={inputCls} value={d.hoursTo} onChange={(e) => setD({ ...d, hoursTo: Number(e.target.value) })}>{Array.from({ length: 24 }, (_, h) => h + 1).map((h) => <option key={h} value={h}>{hourText(h)}</option>)}</select></Field>
          <Field label="Most messages a day"><input type="number" min={1} max={2000} className={inputCls} value={d.dailyLimit} onChange={(e) => setD({ ...d, dailyLimit: Number(e.target.value) || 1 })} /></Field>
        </div>
        <label className="flex items-start gap-2 text-xs text-[#0B2A44]"><input type="checkbox" className="mt-0.5 h-4 w-4" checked={d.stopOnVisit} onChange={(e) => setD({ ...d, stopOnVisit: e.target.checked })} />Stop when a site visit is scheduled or done</label>
        <p className="text-[11px] text-[#5E778C]">Always stops when the lead replies on WhatsApp, says STOP, or becomes Booked, Lost or Disqualified. Unsubscribing stops only the e-mails.</p>
      </div>
    </Modal>
  );
};

const TestWindow: React.FC<{ c: DripCampaignView; autoStart?: boolean; onClose: () => void; onDone: () => void }> = ({ c, autoStart, onClose, onDone }) => {
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [started, setStarted] = useState('');
  const [results, setResults] = useState<Array<{ step: number; channel: string; ok: boolean; message: string }> | null>(null);
  const has = (ch: string) => c.steps.some((s) => s.channel === ch);
  const run = async () => {
    setBusy(true);
    setProblem('');
    try {
      const r = await api.drip.test({ id: c.id, phone, email });
      setResults(r.results);
      if (r.passed) {
        // Test & start: the passing test is the confirmation — the campaign goes live by itself
        if (autoStart) {
          try {
            const s = await api.drip.setStatus(c.id, 'active');
            setStarted(s.enrolled ? `Campaign started — ${s.enrolled} lead${s.enrolled === 1 ? '' : 's'} already at its stage joined.` : 'Campaign started — new leads that fit join as they arrive.');
          } catch (e) {
            setProblem(errText('drip.status', e));
          }
        }
        onDone();
      }
    } catch (e) {
      setProblem(errText('drip.test', e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={autoStart ? `Test & start: ${c.name}` : `Test: ${c.name}`} width="sm"
      footer={<><Button variant="secondary" onClick={onClose}>{started ? 'Done' : 'Close'}</Button>{!started && <Button variant="primary" loading={busy} icon={<Send size={13} />} onClick={() => void run()}>{autoStart ? 'Send test & start' : 'Send test'}</Button>}</>}>
      <div className="space-y-3">
        <p className="text-xs text-[#2B4A63]">Every message goes out now, one after another, with sample details. Use your own number and e-mail, because these are real messages.{autoStart ? ' Once the test passes, the campaign starts by itself.' : ''}</p>
        {problem && <InlineNotice tone="warning">{problem}</InlineNotice>}
        {has('whatsapp') && <Field label="Your WhatsApp number"><input className={inputCls} value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+91 98765 43210" /></Field>}
        {has('email') && <Field label="Your e-mail"><input type="email" className={inputCls} value={email} onChange={(e) => setEmail(e.target.value)} /></Field>}
        {results?.map((r) => <p key={r.step} className={cx('text-xs', r.ok ? 'text-[#137333]' : 'text-[#A50E0E]')}>Step {r.step}: {r.message}</p>)}
        {started && <InlineNotice tone="success">{started}</InlineNotice>}
      </div>
    </Modal>
  );
};

/** WhatsApp (Chat360) connection status for drip — the counterpart of the mail account card, so the WhatsApp channel's readiness is visible on the screen (not only as a warning inside a step). */
const WhatsAppCard: React.FC<{ status: DripOverview['whatsapp']; balance: DripOverview['whatsappBalance'] }> = ({ status, balance }) => (
  <Card title={<span className="inline-flex items-center gap-2"><MessageCircle size={15} /> WhatsApp (Chat360)</span>}
    subtitle="How drip WhatsApp steps are sent.">
    {balance && (
      <div className="mb-2 text-xs">
        <span className="text-[#5E778C]">Chat360 balance: </span>
        <span className={cx('font-semibold tabular-nums', balance.credit < 200 ? 'text-[#C0392B]' : 'text-[#0B2A44]')}>{balance.currency === 'INR' ? '₹' : balance.currency + ' '}{balance.credit.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
        {balance.credit < 200 && <span className="ml-1 text-[#C0392B]">· running low — top up in Chat360</span>}
      </div>
    )}
    {status.ready
      ? <InlineNotice tone="success">Connected. WhatsApp steps send your approved templates automatically. WhatsApp only allows approved templates for leads who haven’t messaged in the last 24 hours — set them up in Chat360.</InlineNotice>
      : <InlineNotice tone="warning">{status.reason} Connect WhatsApp in Settings → Integrations → Chat360, then reopen this page.</InlineNotice>}
  </Card>
);

const MailCard: React.FC<{ mail: NonNullable<DripOverview['mail']>; ready: boolean; onSaved: () => void }> = ({ mail, ready, onSaved }) => {
  const [f, setF] = useState({ ...mail, pass: '' });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.drip.saveEmail({ host: f.host, port: f.port, user: f.user, pass: f.pass, fromName: f.fromName, fromEmail: f.fromEmail });
      toast('Mail account saved', 'A campaign test will show whether it can send.', 'success');
      setF((x) => ({ ...x, pass: '' }));
      onSaved();
    } catch (e) {
      toast('Not saved', errText('drip.saveEmail', e), 'alert');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Settings2 size={15} /> Company mail account</span>} subtitle={ready ? 'Drip e-mails go out through this account.' : 'Needed for e-mail steps. Use your own domain, because free mail addresses often land in spam.'}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Mail server"><input className={inputCls} value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} placeholder="smtp.example.com" /></Field>
        <Field label="Port"><select className={inputCls} value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })}>{[587, 465, 2525].map((p) => <option key={p} value={p}>{p}</option>)}</select></Field>
        <Field label="User name"><input className={inputCls} autoComplete="off" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} /></Field>
        <Field label="Password" hint={mail.passSet ? 'Saved. Enter a new one only to replace it.' : undefined}><input type="password" autoComplete="new-password" className={inputCls} value={f.pass} onChange={(e) => setF({ ...f, pass: e.target.value })} /></Field>
        <Field label="Sender name"><input className={inputCls} value={f.fromName} onChange={(e) => setF({ ...f, fromName: e.target.value })} /></Field>
        <Field label="Send from address"><input type="email" className={inputCls} value={f.fromEmail} onChange={(e) => setF({ ...f, fromEmail: e.target.value })} /></Field>
      </div>
      <div className="mt-3 flex justify-end"><Button variant="primary" size="sm" loading={busy} onClick={() => void save()}>Save mail account</Button></div>
    </Card>
  );
};

const TEMPLATE_CATEGORIES: ReadonlyArray<readonly [string, string]> = [['UTILITY', 'Utility — reminders, updates, confirmations'], ['MARKETING', 'Marketing — offers, promotions, news'], ['AUTHENTICATION', 'Authentication — one-time codes']];
const TEMPLATE_LANGUAGES: ReadonlyArray<readonly [string, string]> = [['en', 'English'], ['en_US', 'English (US)'], ['hi', 'Hindi'], ['te', 'Telugu'], ['ta', 'Tamil'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['mr', 'Marathi'], ['gu', 'Gujarati'], ['bn', 'Bengali'], ['pa', 'Punjabi'], ['ur', 'Urdu']];

const CreateTemplateModal: React.FC<{ onClose: () => void; onSaved: () => void }> = ({ onClose, onSaved }) => {
  const [f, setF] = useState({ name: '', category: 'UTILITY', language: 'en', text: '', footer: '' });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const save = async () => {
    setBusy(true); setProblem('');
    try {
      await api.chat360.createTemplate({ name: f.name, category: f.category, language: f.language, text: f.text, footer: f.footer });
      toast('Draft created in Chat360', 'Submit it for approval in Chat360 (Campaigns → Templates). Once Meta approves it, it appears here.', 'success');
      onSaved();
    } catch (e) { setProblem(errText('drip.createTemplate', e)); } finally { setBusy(false); }
  };
  const addVar = () => setF((x) => ({ ...x, text: `${x.text}{{${(x.text.match(/\{\{\d+\}\}/g)?.length || 0) + 1}}}` }));
  return (
    <Modal open onClose={onClose} title="New WhatsApp template" width="md" footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!f.name.trim() || !f.text.trim()} onClick={() => void save()}>Save draft in Chat360</Button></>}>
      <div className="space-y-3">
        {problem && <InlineNotice tone="warning">{problem}</InlineNotice>}
        <Field label="Template name" hint="Lowercase letters, numbers and underscores, e.g. welcome_message."><input className={inputCls} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} placeholder="welcome_message" /></Field>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Category"><select className={inputCls} value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{TEMPLATE_CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
          <Field label="Language"><select className={inputCls} value={f.language} onChange={(e) => setF({ ...f, language: e.target.value })}>{TEMPLATE_LANGUAGES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        </div>
        <Field label="Message text" hint="Use {{1}}, {{2}}… for values you fill when sending.">
          <textarea rows={5} className={inputCls} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} placeholder="Hello {{1}}, your site visit is confirmed for {{2}}." />
          <button type="button" className="mt-1 text-[11px] text-[#0B6BB0] hover:underline" onClick={addVar}>+ Add a variable</button>
        </Field>
        <Field label="Footer (optional)" hint="A short line at the bottom, e.g. your company name."><input className={inputCls} maxLength={60} value={f.footer} onChange={(e) => setF({ ...f, footer: e.target.value })} /></Field>
        <p className="text-[11px] text-[#5E778C]">This saves a <strong>draft</strong> in Chat360. To start sending it, open Chat360 → Campaigns → Templates and submit it for WhatsApp approval — once approved it appears here automatically.</p>
      </div>
    </Modal>
  );
};

export const DripCampaignsView: React.FC = () => {
  const [data, setData] = useState<DripOverview | null>(null);
  const [newTemplate, setNewTemplate] = useState(false);
  const [failed, setFailed] = useState('');
  const [editing, setEditing] = useState<Draft | null>(null);
  const [testing, setTesting] = useState<{ c: DripCampaignView; autoStart?: boolean } | null>(null);
  const [activity, setActivity] = useState<{ c: DripCampaignView; data: DripActivity | null } | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [busy, setBusy] = useState('');
  const load = useCallback(async () => {
    try {
      setData(await api.drip.get());
      setFailed('');
    } catch (e) {
      setFailed(errText('drip.get', e));
    }
  }, []);
  useEffect(() => void load(), [load]);

  const [confirming, setConfirming] = useState<{ c: DripCampaignView; status: 'active' | 'paused' | 'archived' } | null>(null);
  const [openId, setOpenId] = useState('');
  const setStatus = (c: DripCampaignView, status: 'active' | 'paused' | 'archived') => {
    // an untested campaign's Start opens the test window instead; a passing test starts it by itself
    if (status === 'active' && !c.tested && c.steps.some((s) => s.channel !== 'task')) { setTesting({ c, autoStart: true }); return; }
    setConfirming({ c, status });
  };
  const doStatus = async () => {
    if (!confirming) return;
    const { c, status } = confirming;
    setBusy(c.id);
    try {
      const r = await api.drip.setStatus(c.id, status);
      if (status === 'active') toast('Campaign started', r.enrolled ? `${r.enrolled} leads already at its stage joined; messages go out within its hours and daily limit.` : 'New leads that fit will join as they arrive.', 'success');
      setConfirming(null);
      await load();
    } catch (e) {
      toast('Not changed', errText('drip.status', e), 'alert');
    } finally {
      setBusy('');
    }
  };
  const reloadActivity = async (c: DripCampaignView) => { try { setActivity({ c, data: await api.drip.activity(c.id) }); } catch { /* keep current */ } };
  const stopLead = async (c: DripCampaignView, leadId: string) => {
    try { await api.drip.stopLead(c.id, leadId); toast('Lead stopped', 'They will get no more messages from this campaign.', 'success'); await reloadActivity(c); void load(); }
    catch (e) { toast('Could not stop', errText('drip.stopLead', e), 'alert'); }
  };
  const retryFailed = async (c: DripCampaignView) => {
    setRetrying(true);
    try { const r = await api.drip.retryFailed(c.id); toast('Retry done', `${r.resent} resent · ${r.failed} failed again · ${r.skipped} skipped.`, r.failed ? 'warning' : 'success'); await reloadActivity(c); void load(); }
    catch (e) { toast('Retry failed', errText('drip.retry', e), 'alert'); }
    finally { setRetrying(false); }
  };
  const openActivity = async (c: DripCampaignView) => {
    setActivity({ c, data: null });
    try {
      setActivity({ c, data: await api.drip.activity(c.id) });
    } catch (e) {
      setActivity(null);
      toast('Could not load activity', errText('drip.activity', e), 'alert');
    }
  };
  const toDraft = (c: DripCampaignView): Draft => ({ id: c.id, name: c.name, sources: c.sources.join(', '), stages: (c.stages || []).join(', '), onCall: !!c.onCall, hoursFrom: c.hoursFrom, hoursTo: c.hoursTo, dailyLimit: c.dailyLimit, stopOnVisit: c.stopOnVisit, steps: c.steps });

  /** The expanded detail of one campaign: its step flow, progress, numbers, results and secondary actions. */
  const renderDetails = (c: DripCampaignView) => {
    const done = c.stats.finished;
    const pct = (n: number) => `${(n / Math.max(1, c.stats.entered)) * 100}%`;
    return (
      <div className="pt-3">
        <p className="mb-2 text-[11px] text-[#5E778C]">{hourText(c.hoursFrom)} to {hourText(c.hoursTo)} India time · up to {c.dailyLimit} a day{c.sources.length ? ` · from ${c.sources.join(', ')}` : ''}{c.onCall ? ' · also starts after a call' : ''}</p>
        <div className="flex flex-wrap items-center gap-x-1 gap-y-2">
          {c.steps.map((s, i) => {
            const Icon = CHANNELS[s.channel].icon;
            const col = CH_COLOR[s.channel];
            const what = s.channel === 'whatsapp' ? s.template : s.channel === 'email' ? s.subject : s.taskName;
            return (
              <div key={s.id || i} className="flex items-center gap-1">
                {i > 0 && <ChevronRight size={14} className="text-[#B6C6D4]" aria-hidden="true" />}
                <span className="inline-flex items-center gap-2 rounded-xl border border-[#E3EDF5] bg-white px-2.5 py-1.5 shadow-[0_1px_1px_rgba(11,42,68,.04)]" title={what || undefined}>
                  <span className="grid h-6 w-6 flex-none place-items-center rounded-lg" style={{ background: col.bg, color: col.fg }}><Icon size={13} aria-hidden="true" /></span>
                  <span className="leading-tight">
                    <span className="block text-[11.5px] font-semibold text-[#0B2A44]">{i + 1}. {CHANNELS[s.channel].label}</span>
                    <span className="block max-w-[150px] truncate text-[10px] text-[#7E93A6]">{s.waitMinutes ? waitText(s.waitMinutes) : 'Straight away'}{what ? ` · ${what}` : ''}</span>
                  </span>
                </span>
              </div>
            );
          })}
        </div>
        {c.stats.entered > 0 && (
          <div className="mt-3">
            <div className="flex h-2 overflow-hidden rounded-full bg-[#EEF4F9]" role="img" aria-label={`${done} of ${c.stats.entered} leads finished`}>
              <div className="bg-[#1E9E5A]" style={{ width: pct(c.stats.finished) }} />
              <div className="bg-[#0B6BB0]" style={{ width: pct(c.stats.running) }} />
              <div className="bg-[#C6D4DF]" style={{ width: pct(c.stats.stopped) }} />
            </div>
            <p className="mt-1 text-[10.5px] text-[#5E778C]"><span className="font-semibold text-[#1E9E5A]">{c.stats.finished} finished</span> · <span className="font-semibold text-[#0B6BB0]">{c.stats.running} in progress</span>{c.stats.stopped ? ` · ${c.stats.stopped} stopped` : ''} — of {c.stats.entered} lead{c.stats.entered === 1 ? '' : 's'}</p>
          </div>
        )}
        <dl className="mt-3 grid grid-cols-3 gap-2 rounded-xl border border-[#EEF4F9] bg-[#FAFCFE] p-3 sm:grid-cols-6">
          {([['In progress', c.stats.running], ['Finished', c.stats.finished], ['Stopped', c.stats.stopped], ['Sent', c.stats.sent], ['Skipped', c.stats.skipped], ['Failed', c.stats.failed]] as Array<[string, number]>).map(([label, v]) => <div key={label}><dt className="text-[10.5px] font-medium uppercase tracking-wide text-[#8296A6]">{label}</dt><dd className="text-xl font-bold tabular-nums" style={{ color: v ? STAT_COLOR[label] : '#B6C6D4' }}>{v.toLocaleString('en-IN')}</dd></div>)}
        </dl>
        {c.stats.entered > 0 && (
          <div className="mt-3 rounded-lg bg-[#F7FBFE] border border-[#E3EDF5] px-3 py-2">
            <p className="text-[11px] font-semibold text-[#0B2A44]">Results for these {c.stats.entered} lead{c.stats.entered === 1 ? '' : 's'}</p>
            <dl className="mt-1.5 grid grid-cols-3 gap-2">
              {([['Replied on WhatsApp', c.stats.replied], ['Site visits', c.stats.visits], ['Bookings', c.stats.bookings]] as Array<[string, number]>).map(([label, v]) => <div key={label}><dt className="text-[10.5px] text-[#5E778C]">{label}</dt><dd className="text-sm font-bold text-[#0B2A44] tabular-nums">{v} <span className="text-[11px] font-normal text-[#5E778C]">{Math.round((v / c.stats.entered) * 100)}%</span></dd></div>)}
            </dl>
            <p className="mt-1.5 text-[10.5px] text-[#5E778C]">Everything these leads did after joining, including after a call from an RM.</p>
          </div>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          {c.status !== 'active' && <Button variant="secondary" size="xs" icon={<Pencil size={12} />} onClick={() => setEditing(toDraft(c))}>Edit</Button>}
          {c.status !== 'active' && <Button variant="secondary" size="xs" icon={<Send size={12} />} onClick={() => setTesting({ c })}>Test</Button>}
          <Button variant="secondary" size="xs" icon={<Activity size={12} />} onClick={() => void openActivity(c)}>Activity</Button>
          <Button variant="secondary" size="xs" icon={<Trash2 size={12} />} loading={busy === c.id} onClick={() => void setStatus(c, 'archived')}>Archive</Button>
        </div>
      </div>
    );
  };

  /** One campaign as a compact row in the journey — tap to expand its details in place. */
  const renderRow = (c: DripCampaignView, handover: boolean) => {
    const needsTest = !c.tested && c.steps.some((s) => s.channel !== 'task');
    const open = openId === c.id;
    const trigger = c.stages && c.stages.length ? `Stage: ${c.stages.join(', ')}` : c.onCall ? 'After a call' : c.sources.length ? c.sources.join(', ') : 'All new leads';
    return (
      <React.Fragment key={c.id}>
        {handover && <div className="my-1 ml-5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[#9CB0C0]"><ArrowDown size={11} aria-hidden="true" /> hands over when the lead moves on</div>}
        <div className={cx('rounded-xl border', open ? 'border-[#B9D4EA] bg-[#FBFDFF]' : 'border-[#E3EDF5] bg-white')}>
          <div className="flex items-center gap-2.5 px-3 py-2.5">
            {c.status === 'active'
              ? <span className="relative flex h-2.5 w-2.5 flex-none" aria-label="Running" role="img"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#2FBF71] opacity-60" /><span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#1E9E5A]" /></span>
              : <span className={cx('h-2.5 w-2.5 flex-none rounded-full', c.status === 'paused' ? 'bg-[#D97706]' : 'bg-[#C6D4DF]')} aria-hidden="true" />}
            <button type="button" onClick={() => setOpenId(open ? '' : c.id)} className="min-w-0 flex-1 text-left" aria-expanded={open}>
              <span className="flex flex-wrap items-center gap-1.5">
                <b className="truncate text-[13.5px] text-[#0B2A44]">{c.name}</b>
                <Badge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Badge>
                {c.status !== 'active' && needsTest && <Badge tone="amber">Needs a test</Badge>}
              </span>
              <span className="mt-0.5 block truncate text-[11px] text-[#5E778C]">{trigger} · {c.steps.length} step{c.steps.length === 1 ? '' : 's'}</span>
            </button>
            <span className="hidden flex-none items-center gap-3 text-[11px] tabular-nums text-[#5E778C] sm:flex">
              <span><b className="text-[#0B6BB0]">{c.stats.running}</b> in progress</span>
              <span><b className="text-[#0B2A44]">{c.stats.sent}</b> sent</span>
              {c.stats.failed > 0 && <span className="font-semibold text-[#C0392B]">{c.stats.failed} failed</span>}
            </span>
            {c.status === 'active'
              ? <Button variant="secondary" size="xs" icon={<Pause size={12} />} loading={busy === c.id} onClick={() => void setStatus(c, 'paused')}>Pause</Button>
              : <Button variant="primary" size="xs" icon={needsTest ? <Send size={12} /> : <Play size={12} />} loading={busy === c.id} onClick={() => void setStatus(c, 'active')}>{needsTest ? 'Test & start' : 'Start'}</Button>}
            <button type="button" onClick={() => setOpenId(open ? '' : c.id)} className="rounded p-1 text-[#8AA0B2] hover:bg-[#F2F7FB]" aria-label={open ? 'Collapse' : 'Expand'}><ChevronRight size={15} className={cx('transition-transform', open && 'rotate-90')} aria-hidden="true" /></button>
          </div>
          {open && <div className="border-t border-[#EEF3F7] px-3 pb-3">{renderDetails(c)}</div>}
        </div>
      </React.Fragment>
    );
  };

  /** Creates the Stage Message Map's five campaigns as drafts (skipping names that already exist). Nothing is sent. */
  const addPlan = async () => {
    if (!data) return;
    const have = new Set(data.campaigns.filter((c) => c.status !== 'archived').map((c) => c.name.toLowerCase()));
    setBusy('plan');
    try {
      let added = 0;
      for (const p of PLAN) {
        if (have.has(p.name.toLowerCase())) continue;
        await api.drip.save({ name: p.name, sources: [], stages: p.stages, onCall: false, hoursFrom: 10, hoursTo: 20, dailyLimit: 200, stopOnVisit: true, steps: p.steps });
        added++;
      }
      toast(added ? 'Plan added as drafts' : 'Already there', added ? `${added} draft campaign${added === 1 ? '' : 's'} created. Open each, pick a real approved template for its WhatsApp steps, then Test & start — nothing sends until then.` : 'All five campaigns of the plan already exist.', 'success');
      await load();
    } catch (e) {
      toast('Could not add the plan', errText('drip.plan', e), 'alert');
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4 sm:p-6">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-[#5E778C]">A series of messages new leads get over time, on WhatsApp, by e-mail, or as reminders for the RM.</p>
        <Button variant="secondary" size="sm" icon={<Route size={14} />} disabled={!data} loading={busy === 'plan'} onClick={() => void addPlan()} title="Creates the five stage campaigns of the recommended journey as drafts — nothing is sent">Add recommended plan</Button>
        <Button variant="secondary" size="sm" icon={<MessageCircle size={14} />} disabled={!data} onClick={() => setNewTemplate(true)}>New WhatsApp template</Button>
        <Button variant="primary" size="sm" icon={<Plus size={14} />} disabled={!data} onClick={() => setEditing(blank())}>New campaign</Button>
      </div>
      {failed && <InlineNotice tone="warning">{failed}</InlineNotice>}
      {!data && !failed && <p className="p-8 text-center text-xs text-[#5E778C]">Loading…</p>}
      {/* the whole programme at a glance */}
      {data && data.campaigns.some((c) => c.status !== 'archived') && (() => {
        const live = data.campaigns.filter((c) => c.status !== 'archived');
        const sum = (f: (c: DripCampaignView) => number) => live.reduce((a, c) => a + f(c), 0);
        const tiles: Array<[string, number, string]> = [
          ['Running campaigns', live.filter((c) => c.status === 'active').length, '#1E9E5A'],
          ['Leads in progress', sum((c) => c.stats.running), '#0B6BB0'],
          ['Messages sent', sum((c) => c.stats.sent), '#0B2A44'],
          ['Failed', sum((c) => c.stats.failed), '#C0392B'],
        ];
        return (
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {tiles.map(([label, v, color]) => (
              <div key={label} className="rounded-xl border border-[#E3EDF5] bg-white px-3 py-2.5 shadow-xs">
                <dt className="text-[10.5px] font-medium uppercase tracking-wide text-[#8296A6]">{label}</dt>
                <dd className="text-xl font-bold tabular-nums" style={{ color: v ? color : '#B6C6D4' }}>{v.toLocaleString('en-IN')}</dd>
              </div>
            ))}
          </dl>
        );
      })()}
      {data && !data.campaigns.length && <EmptyState icon={<Send size={22} />} title="No campaigns yet" description="Create your first one. It starts as a draft, so nothing is sent until you test and start it." />}
      {data && data.campaigns.length > 0 && (() => {
        const live = data.campaigns.filter((c) => c.status !== 'archived');
        const stageIdx = (c: DripCampaignView) => Math.min(...(c.stages || []).map((s) => { const i = (data.stageOptions || []).findIndex((o) => o.toLowerCase() === s.toLowerCase()); return i < 0 ? 900 : i; }), 950);
        const journey = live.filter((c) => (c.stages || []).length > 0).sort((a, b) => stageIdx(a) - stageIdx(b));
        const others = live.filter((c) => !(c.stages || []).length);
        const group = (label: string, hint: string, rows: DripCampaignView[], handover: boolean) => rows.length > 0 && (
          <Card key={label} title={label} subtitle={hint}>
            <div className="flex flex-col">
              {rows.map((c, i) => renderRow(c, i > 0 && handover))}
            </div>
          </Card>
        );
        return (
          <>
            {group('Lead journey', 'One flow, in pipeline order: when a lead reaches a stage, that row takes over from the one before. Tap a row for its details.', journey, true)}
            {group('Other campaigns', 'New-lead and after-call campaigns.', others, false)}
          </>
        );
      })()}
      {newTemplate && <CreateTemplateModal onClose={() => setNewTemplate(false)} onSaved={() => { setNewTemplate(false); void load(); }} />}
      {data && <WhatsAppCard status={data.whatsapp} balance={data.whatsappBalance} />}
      {data?.mail && <MailCard mail={data.mail} ready={data.email.ready} onSaved={() => void load()} />}
      {editing && data && <Builder draft={editing} data={data} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load(); }} />}
      {testing && <TestWindow c={testing.c} autoStart={testing.autoStart} onClose={() => setTesting(null)} onDone={() => void load()} />}
      {confirming && (() => {
        const ask = {
          active: { title: 'Start this campaign?', message: <>Leads already at its stage join now, and every new lead that fits starts getting <strong>real messages</strong> — within its sending hours and daily limit.</>, label: 'Start campaign', danger: false },
          paused: { title: 'Pause this campaign?', message: <>Nothing more goes out until you start it again. Leads keep their place and continue where they left off.</>, label: 'Pause', danger: false },
          archived: { title: 'Archive this campaign?', message: <>Every lead in it stops getting messages, and this <strong>cannot be undone</strong>.</>, label: 'Archive', danger: true },
        }[confirming.status];
        return <ConfirmDialog open title={ask.title} confirmLabel={ask.label} danger={ask.danger} loading={busy === confirming.c.id}
          message={<><span className="font-semibold text-[#0B2A44]">{confirming.c.name}</span><span className="mt-1 block">{ask.message}</span></>}
          onConfirm={() => void doStatus()} onCancel={() => setConfirming(null)} />;
      })()}
      {activity && (
        <Modal open onClose={() => setActivity(null)} title={`Activity: ${activity.c.name}`} width="lg" footer={<Button variant="secondary" onClick={() => setActivity(null)}>Close</Button>}>
          {activity.data === null ? <p className="p-6 text-center text-xs text-[#5E778C]">Loading…</p> : (
            <div className="space-y-4">
              {/* WhatsApp delivery / read */}
              {activity.data.delivery.sent > 0 && (
                <section className="rounded-lg bg-[#F7FBFE] border border-[#E3EDF5] p-3">
                  <div className="grid grid-cols-5 gap-2 text-center">
                    {([['WhatsApp sent', activity.data.delivery.sent, ''], ['Delivered', activity.data.delivery.delivered, ''], ['Read', activity.data.delivery.read, ''], ['No receipt', activity.data.delivery.undelivered, '#B45309'], ['Failed', activity.data.delivery.failed, '#B42318']] as Array<[string, number, string]>).map(([label, v, warn]) => <div key={label}><dt className="text-[10.5px] text-[#5E778C]">{label}</dt><dd className="text-base font-semibold tabular-nums" style={{ color: v && warn ? warn : '#0B2A44' }}>{v.toLocaleString('en-IN')}</dd></div>)}
                  </div>
                  <p className="mt-2 text-[10.5px] text-[#5E778C]">“Sent” means WhatsApp accepted the message. <b>No receipt</b> = sent over 6 hours ago and never confirmed delivered — that number is most likely not on WhatsApp or unreachable: have the RM call instead. The exact reason per number is on your WhatsApp provider’s report.</p>
                </section>
              )}
              {/* per-step funnel */}
              {activity.data.funnel.length > 0 && (
                <section>
                  <h4 className="mb-1.5 text-xs font-bold text-[#0B2A44]">Each step</h4>
                  <div className="overflow-x-auto"><table className="w-full min-w-[480px] border-collapse text-xs text-[#0B2A44]">
                    <thead><tr className="border-b border-[#D3E3F0] text-left text-[#5E778C]"><th className="p-2 font-medium">Step</th><th className="p-2 font-medium">Sent</th><th className="p-2 font-medium">Skipped</th><th className="p-2 font-medium">Failed</th></tr></thead>
                    <tbody className="divide-y divide-[#EEF4F9]">{activity.data.funnel.map((f) => <tr key={f.step}><td className="p-2"><span className="font-medium">{f.step}.</span> {CHANNELS[f.channel as Channel]?.label} <span className="text-[#7E93A6]">· {f.label || '—'}</span></td><td className="p-2 tabular-nums">{f.sent}</td><td className="p-2 tabular-nums text-[#7E93A6]">{f.skipped}</td><td className={cx('p-2 tabular-nums', f.failed ? 'font-semibold text-[#C0392B]' : 'text-[#7E93A6]')}>{f.failed}</td></tr>)}</tbody>
                  </table></div>
                </section>
              )}
              {/* why things failed + retry */}
              {activity.data.failReasons.length > 0 && (
                <section className="rounded-lg border border-[#F3D6D0] bg-[#FDF3F1] p-3">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <h4 className="text-xs font-bold text-[#8B2E22]">Why {activity.data.failedCount} failed</h4>
                    <Button variant="secondary" size="xs" loading={retrying} onClick={() => void retryFailed(activity.c)}>Retry failed</Button>
                  </div>
                  <ul className="space-y-1 text-[11px] text-[#7A3B30]">{activity.data.failReasons.map((r, k) => <li key={k} className="flex justify-between gap-3"><span className="min-w-0 flex-1">{r.reason}</span><span className="tabular-nums font-semibold">{r.n}</span></li>)}</ul>
                </section>
              )}
              {/* who is in the campaign now */}
              {activity.data.enrolled.length > 0 && (
                <section>
                  <h4 className="mb-1.5 text-xs font-bold text-[#0B2A44]">In the campaign now ({activity.data.enrolled.length})</h4>
                  <div className="overflow-x-auto"><table className="w-full min-w-[480px] border-collapse text-xs text-[#0B2A44]">
                    <thead><tr className="border-b border-[#D3E3F0] text-left text-[#5E778C]"><th className="p-2 font-medium">Lead</th><th className="p-2 font-medium">At step</th><th className="p-2 font-medium">Next</th><th className="p-2 font-medium"></th></tr></thead>
                    <tbody className="divide-y divide-[#EEF4F9]">{activity.data.enrolled.map((e) => <tr key={e.leadId}><td className="p-2"><span className="font-medium">{e.name}</span> <span className="text-[#7E93A6]">{e.leadId}</span></td><td className="p-2 tabular-nums">{e.step}/{e.totalSteps}</td><td className="p-2 whitespace-nowrap text-[#5E778C]">{e.nextAt ? new Date(e.nextAt).toLocaleString() : '—'}</td><td className="p-2 text-right"><button type="button" className="text-[11px] text-[#C0392B] hover:underline" onClick={() => void stopLead(activity.c, e.leadId)}>Stop</button></td></tr>)}</tbody>
                  </table></div>
                </section>
              )}
              {/* recent log */}
              <section>
                <h4 className="mb-1.5 text-xs font-bold text-[#0B2A44]">Recent activity</h4>
                {!activity.data.rows.length ? <p className="p-4 text-center text-xs text-[#5E778C]">Nothing yet.</p> : (
                  <div className="overflow-x-auto"><table className="w-full min-w-[520px] border-collapse text-xs text-[#0B2A44]">
                    <thead><tr className="border-b border-[#D3E3F0] text-left text-[#5E778C]"><th className="p-2 font-medium">When</th><th className="p-2 font-medium">Lead</th><th className="p-2 font-medium">Channel</th><th className="p-2 font-medium">Result</th></tr></thead>
                    <tbody className="divide-y divide-[#EEF4F9]">{activity.data.rows.map((r) => <tr key={r.id} className="align-top"><td className="whitespace-nowrap p-2">{new Date(r.at).toLocaleString()}</td><td className="p-2">{r.leadId}</td><td className="p-2">{r.status === 'stopped' ? '—' : CHANNELS[r.channel as Channel]?.label}</td><td className="p-2"><span className={cx('font-medium capitalize', r.status === 'failed' && 'text-[#C0392B]')}>{r.status}</span>{r.delivery ? <span className={cx('capitalize', r.delivery === 'no receipt' ? 'font-semibold text-[#B45309]' : r.delivery === 'failed' ? 'font-semibold text-[#C0392B]' : 'text-[#0B6BB0]')}> · {r.delivery}</span> : null}{r.detail ? `: ${r.detail}` : ''}</td></tr>)}</tbody>
                  </table></div>
                )}
              </section>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
};
