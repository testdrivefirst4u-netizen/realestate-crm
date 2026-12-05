'use client';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CreditCard, ExternalLink, Plus, RefreshCw, Wallet } from 'lucide-react';
import type { WhatsappCreditsCompany, WhatsappPricingView, WhatsappSetupCompany } from '@/server/platform/contract';
import { call, errorMessage, useResource } from '../../_lib/api';
import { Modal } from '../../_components/Modal';
import { useToast } from '../../_components/Toast';
import { Button, Card, CardHeader, ErrorBox, PageHeader, SelectField, Table, TableSkeleton, TextField, cx, td, th } from '../../_components/ui';

const rupees = (n: number) => (n < 0 ? '-' : '') + '₹' + Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const TYPES = [{ id: 'marketing', label: 'Marketing' }, { id: 'utility', label: 'Utility' }, { id: 'authentication', label: 'Authentication' }, { id: 'service', label: 'Replies' }] as const;
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const lastMonths = (from: string) => Array.from({ length: 12 }, (_, i) => {
  const d = new Date(`${from}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - i);
  return d.toISOString().slice(0, 7);
});
const newRequestId = () => crypto.randomUUID();

function AddCreditModal({ company, onClose, onDone }: { company: WhatsappCreditsCompany; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [kind, setKind] = useState<'add' | 'correction'>('add');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  // the same id for every try of this form: a double click or a retry cannot add twice
  const requestId = useRef(newRequestId());
  const n = Number(amount);
  const after = company.balance + (Number.isFinite(n) ? n : 0);
  const save = async () => {
    setBusy(true);
    setProblem('');
    try {
      await call('addWhatsappCredits', { companyId: company.companyId, amount: n, kind, reference, note, requestId: requestId.current });
      toast(`${rupees(n)} ${kind === 'add' ? 'added for' : 'correction on'} ${company.name}`);
      onDone();
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} busy={busy} title={`Credits for ${company.name}`}
      footer={<><Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button><Button onClick={() => void save()} loading={busy} disabled={!amount.trim()}>Save</Button></>}>
      <div className="space-y-3">
        <SelectField label="What is this?" value={kind} onChange={(e) => setKind(e.target.value as 'add' | 'correction')}>
          <option value="add">Payment received: add credits</option>
          <option value="correction">Correction: up or down, with a reason</option>
        </SelectField>
        <TextField label="Amount in ₹ (1 credit = ₹1, before GST)" type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
        <TextField label={kind === 'add' ? 'Payment reference (UTR, UPI or invoice number)' : 'Reference (optional)'} value={reference} onChange={(e) => setReference(e.target.value)} />
        <TextField label={kind === 'add' ? 'Note (optional, the client sees this)' : 'Reason (the client sees this)'} value={note} onChange={(e) => setNote(e.target.value)} />
        {amount.trim() && Number.isFinite(n) && <p className="text-[13px] text-[#3F5A70]">Balance after this: <b className="tabular-nums">{rupees(after)}</b></p>}
        <p className="text-[12px] text-[#5E778C]">This cannot be edited afterwards. A mistake is fixed with a correction, so the history stays complete.</p>
        {problem && <ErrorBox message={problem} />}
      </div>
    </Modal>
  );
}

function PricingCard({ pricing, onSaved }: { pricing: WhatsappPricingView; onSaved: () => void }) {
  const toast = useToast();
  const [p, setP] = useState(pricing);
  const [busy, setBusy] = useState(false);
  useEffect(() => setP(pricing), [pricing]);
  const setRate = (table: 'prices' | 'costs', id: string, v: string) => setP((x) => ({ ...x, [table]: { ...x[table], [id]: v as unknown as number } }));
  const save = async () => {
    setBusy(true);
    try {
      await call('saveWhatsappPricing', p);
      toast('Prices saved');
      onSaved();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="mb-5">
      <CardHeader title="Prices" description="Per delivered message, before GST, for Indian numbers. Update Meta's cost when Meta or your partner changes it." actions={<Button onClick={() => void save()} loading={busy}>Save prices</Button>} />
      <Table label="Prices">
        <thead><tr><th className={th}>Type</th><th className={th}>Client pays (₹)</th><th className={th}>Meta's cost (₹)</th><th className={th}>Your margin</th></tr></thead>
        <tbody className="divide-y divide-[#E3EDF5]">
          {TYPES.map((t) => {
            const margin = Number(p.prices[t.id]) - Number(p.costs[t.id]);
            return (
              <tr key={t.id}>
                <td className={td}>{t.label}</td>
                <td className={td}><input aria-label={`${t.label} price`} className="w-24 rounded-lg border border-[#C4D6E6] px-2 py-1.5 text-[13px] tabular-nums" type="number" step="0.0001" min={0} value={p.prices[t.id]} onChange={(e) => setRate('prices', t.id, e.target.value)} /></td>
                <td className={td}><input aria-label={`${t.label} cost`} className="w-24 rounded-lg border border-[#C4D6E6] px-2 py-1.5 text-[13px] tabular-nums" type="number" step="0.0001" min={0} value={p.costs[t.id]} onChange={(e) => setRate('costs', t.id, e.target.value)} /></td>
                <td className={cx(td, 'tabular-nums', margin < 0 ? 'font-semibold text-[#B42318]' : 'text-[#0A1F33]')}>
                  {margin < 0 && <AlertTriangle className="mr-1 inline h-3.5 w-3.5" aria-hidden />}₹{margin.toFixed(4)}{margin < 0 ? ' loss on each message' : ''}
                </td>
              </tr>
            );
          })}
        </tbody>
      </Table>
      <div className="grid gap-3 border-t border-[#E6EFF6] p-5 sm:grid-cols-2">
        <TextField label="Warn the client below (₹)" type="number" min={0} value={String(p.lowBalanceAt)} onChange={(e) => setP((x) => ({ ...x, lowBalanceAt: e.target.value as unknown as number }))} />
        <TextField label="Replies allowed each month at zero credits" hint="So a customer who wrote in is not ignored. These take the balance below zero, and you pay Meta for any past the free 1,000." type="number" min={0} value={String(p.replyGrace)} onChange={(e) => setP((x) => ({ ...x, replyGrace: e.target.value as unknown as number }))} />
      </div>
    </Card>
  );
}

/** How each client's messages are paid: resold on BroaddCast's card behind the wallet, or billed by Meta to the client. */
function SetupPanel({ rows, onChanged }: { rows: WhatsappSetupCompany[]; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState('');
  // resell: BroaddCast's card + wallet · owncard: the client's own card at Meta, but the wallet still caps and
  // meters every send · client: their card, no metering. platformCard without credits would spend uncapped on
  // BroaddCast's card — that stays "mixed" and sends are blocked until a mode is picked.
  const mode = (s: WhatsappSetupCompany) => (s.platformCard && s.creditsOn ? 'resell' : !s.platformCard && s.creditsOn ? 'owncard' : !s.platformCard && !s.creditsOn ? 'client' : 'mixed');
  const PATCH = {
    resell: { whatsappCredits: true, whatsappPlatformCard: true },
    owncard: { whatsappCredits: true, whatsappPlatformCard: false },
    client: { whatsappCredits: false, whatsappPlatformCard: false },
  } as const;
  const setMode = async (s: WhatsappSetupCompany, m: keyof typeof PATCH) => {
    setBusy(s.companyId);
    try {
      await call('updateCompany', { id: s.companyId, patch: { features: PATCH[m] } });
      toast(m === 'resell' ? `${s.name} is on resell: it can only send with wallet credits. Attach your card on Meta's page and add their first credits.`
        : m === 'owncard' ? `${s.name} pays Meta from its own card, but every send still needs wallet credits — usage shows under WhatsApp Credits.`
        : `${s.name} now pays Meta directly from the card on its own WhatsApp account.`, 'success');
      onChanged();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy('');
    }
  };
  const seg = (on: boolean) => cx('rounded-full border px-2.5 py-1 text-[12px] font-semibold', on ? 'border-[#0B6BB0] bg-[#E8F2FB] text-[#0B5E9C]' : 'border-[#C4D6E6] bg-white text-[#5E778C] hover:bg-[#F2F7FB]');
  return (
    <Card className="mb-5">
      <CardHeader title="Client WhatsApp setup — one place" description="Every company on WhatsApp direct. Pick who pays for messages; a resell company can only send while its wallet has credits, so your card is never open-ended." />
      <Table label="WhatsApp setup">
        <thead><tr><th className={th}>Company</th><th className={th}>WhatsApp</th><th className={th}>Who pays Meta</th><th className={th}>Wallet</th><th className={th}><span className="sr-only">Card</span></th></tr></thead>
        <tbody className="divide-y divide-[#E3EDF5]">
          {rows.map((s) => (
            <tr key={s.companyId}>
              <td className={td}><span className="font-semibold text-[#0A1F33]">{s.name}</span></td>
              <td className={td}>{s.connected ? <span className="tabular-nums">{s.displayPhone || 'Connected'}</span> : <span className="text-[#93370D]">Not connected yet</span>}</td>
              <td className={td}>
                <span className="flex flex-wrap items-center gap-1.5">
                  <button type="button" disabled={busy === s.companyId} className={seg(mode(s) === 'resell')} onClick={() => void setMode(s, 'resell')}>Resell — your card + wallet</button>
                  <button type="button" disabled={busy === s.companyId} className={seg(mode(s) === 'owncard')} onClick={() => void setMode(s, 'owncard')}>Own card + wallet</button>
                  <button type="button" disabled={busy === s.companyId} className={seg(mode(s) === 'client')} onClick={() => void setMode(s, 'client')}>Client pays Meta</button>
                </span>
                {mode(s) === 'mixed' && <span className="mt-1 block text-[12px] text-[#93370D]">Mixed switches — pick a mode to make it consistent.</span>}
              </td>
              <td className={cx(td, 'tabular-nums')}>
                {s.creditsOn ? (s.balance !== null ? <span className={cx('font-semibold', s.balance <= 0 && 'text-[#B42318]')}>{rupees(s.balance)}</span> : 'On') : <span className="text-[#5E778C]">Off</span>}
                {s.platformCard && !s.creditsOn && <span className="block text-[12px] font-semibold text-[#B42318]">Blocked from sending</span>}
              </td>
              <td className={td}>
                {s.platformCard && s.connected && s.wabaId && (
                  <a href={`https://business.facebook.com/wa/manage/billing/?waba_id=${encodeURIComponent(s.wabaId)}`} target="_blank" rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[#0B5E9C] hover:underline">
                    <CreditCard className="h-4 w-4" aria-hidden /> Attach your card <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                  </a>
                )}
                {s.platformCard && !s.connected && <span className="text-[12px] text-[#5E778C]">Card attach appears once they connect.</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
      <p className="px-5 pb-4 pt-2 text-[12px] text-[#5E778C]">Onboarding a resell client: set <b>Resell</b> here (even before they connect) → they connect WhatsApp in their CRM → open <b>Attach your card</b> and add BroaddCast's card on Meta's page (Meta has no API for this step) → <b>Add credits</b> below once they pay you. They cannot send a single message until the credits exist. <b>Own card + wallet</b> is the same wallet discipline on the client's own Meta card: they attach their card themselves, you still sell credits here, and every send is held, charged on delivery and visible under WhatsApp Credits.</p>
    </Card>
  );
}

export function WhatsappCreditsClient() {
  const [month, setMonth] = useState('');
  const data = useResource(() => call('whatsappCreditsOverview', month ? { month } : {}), [month]);
  const d = data.data;
  const [adding, setAdding] = useState<WhatsappCreditsCompany | null>(null);
  const tiles = d ? [
    { label: 'Client balances', value: rupees(d.totals.balance), hint: 'What you still owe clients in messages' },
    { label: 'Credits added', value: rupees(d.totals.added), hint: monthName(d.month) },
    { label: 'Used by clients', value: rupees(d.totals.used), hint: `${d.totals.messages.toLocaleString('en-IN')} messages` },
    { label: "Meta's cost", value: rupees(d.totals.metaCost), hint: 'Check against your partner\'s bill' },
    { label: 'Your margin', value: rupees(d.totals.margin), hint: 'Before any partner fee and GST' },
  ] : [];
  return (
    <>
      <PageHeader eyebrow="Customers" icon={<Wallet className="h-6 w-6" />} title="WhatsApp credits"
        description="Clients pay BroaddCast and you add their credits here. Clients see their balance and usage, never Meta's cost or your margin."
        actions={<span className="flex items-center gap-2">
          {d && <select aria-label="Month" className="rounded-lg border border-[#C4D6E6] bg-white px-2.5 py-2 text-[13px]" value={d.month} onChange={(e) => setMonth(e.target.value)}>{lastMonths(d.thisMonth).map((m) => <option key={m} value={m}>{monthName(m)}</option>)}</select>}
          <Button variant="secondary" onClick={data.reload} loading={data.loading && Boolean(d)} icon={<RefreshCw className="h-4 w-4" aria-hidden />}>Refresh</Button>
        </span>} />
      <ErrorBox message={data.error} onRetry={data.reload} className="mb-4" />

      {d && d.setup.length > 0 && <SetupPanel rows={d.setup} onChanged={data.reload} />}
      {d && d.risks.length > 0 && (
        <Card className="mb-5 border-[#F5C8C3] bg-[#FEF4F3] p-4">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-5 w-5 flex-none text-[#B42318]" aria-hidden />
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-[#7A271A]">WhatsApp direct is on without a credits cap ({d.risks.length})</div>
              <p className="mt-0.5 text-[13px] text-[#7A271A]">These companies can send on WhatsApp direct but have no credit wallet. If the number is on BroaddCast's own card, that usage lands on your card uncapped. Turn on <b>WhatsApp credits</b> for any company billed to your card (Companies › the company › features). A company marked <b>platform card</b> is already blocked from sending until you do.</p>
              <ul className="mt-2 flex flex-wrap gap-1.5">
                {d.risks.map((r) => (
                  <li key={r.companyId} className={cx('rounded-full border px-2.5 py-1 text-[12px] font-medium', r.platformCard ? 'border-[#B42318] bg-white text-[#B42318]' : 'border-[#F5C8C3] bg-white text-[#7A271A]')}>
                    {r.name}{r.platformCard && ' · platform card (blocked)'}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </Card>
      )}

      <div className="mb-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
        {(d ? tiles : [0, 1, 2, 3, 4].map(() => null)).map((t, i) => (
          <Card key={i} className="p-4">
            {t ? <><div className="text-[13px] text-[#5E778C]">{t.label}</div><div className="mt-1 text-[1.35rem] font-semibold tabular-nums text-[#0A1F33]">{t.value}</div><div className="text-[12px] text-[#5E778C]">{t.hint}</div></> : <div className="h-[72px]" />}
          </Card>
        ))}
      </div>

      <Card className="mb-5">
        <CardHeader title="Clients" description="Companies with the WhatsApp credits switch on (Companies › the company › features)." />
        {!d ? <TableSkeleton rows={3} cols={8} /> : !d.companies.length ? (
          <p className="px-5 py-8 text-center text-[13px] text-[#5E778C]">No company has WhatsApp credits turned on yet.</p>
        ) : (
          <Table label="Clients">
            <thead><tr><th className={th}>Company</th><th className={th}>Balance</th><th className={th}>Added</th><th className={th}>Used</th><th className={th}>Messages</th><th className={th}>Meta's cost</th><th className={th}>Margin</th><th className={th}><span className="sr-only">Actions</span></th></tr></thead>
            <tbody className="divide-y divide-[#E3EDF5]">
              {d.companies.map((c) => (
                <tr key={c.companyId}>
                  <td className={td}>
                    <span className="font-semibold text-[#0A1F33]">{c.name}</span>
                    {!c.direct && <span className="block text-[12px] text-[#93370D]">WhatsApp direct is off, so nothing is charged yet.</span>}
                    {c.mismatch !== 0 && <span className="block text-[12px] font-semibold text-[#B42318]"><AlertTriangle className="mr-1 inline h-3.5 w-3.5" aria-hidden />Balance differs from its history by {rupees(c.mismatch)}. Check before adding credits.</span>}
                  </td>
                  <td className={cx(td, 'tabular-nums font-semibold', c.low && 'text-[#B42318]')}>{rupees(c.balance)}{c.low && <span className="block text-[12px] font-normal">Low</span>}{c.held > 0 && <span className="block text-[12px] font-normal text-[#5E778C]">{rupees(c.held)} held</span>}</td>
                  <td className={cx(td, 'tabular-nums')}>{rupees(c.addedMonth)}</td>
                  <td className={cx(td, 'tabular-nums')}>{rupees(c.usedMonth)}</td>
                  <td className={cx(td, 'tabular-nums')}>{c.messages.toLocaleString('en-IN')}{c.freeMessages > 0 && <span className="block text-[12px] text-[#5E778C]">{c.freeMessages.toLocaleString('en-IN')} free</span>}</td>
                  <td className={cx(td, 'tabular-nums')}>{rupees(c.metaCostMonth)}</td>
                  <td className={cx(td, 'tabular-nums', c.marginMonth < 0 && 'text-[#B42318]')}>{rupees(c.marginMonth)}</td>
                  <td className={td}><Button size="sm" icon={<Plus className="h-4 w-4" aria-hidden />} onClick={() => setAdding(c)}>Add credits</Button></td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {d && <PricingCard pricing={d.pricing} onSaved={data.reload} />}
      {adding && <AddCreditModal company={adding} onClose={() => setAdding(null)} onDone={() => { setAdding(null); data.reload(); }} />}
    </>
  );
}
