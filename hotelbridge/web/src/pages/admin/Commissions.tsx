import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button, Checkbox, Dialog, Empty, ErrorNotice, Loading, LoadingRows, Money, Notice, PageHead, Panel, Pill, SelectInput, TextArea, TextInput, useAction } from '../../components/ui';
import { post } from '../../lib/api';
import { useApi } from '../../lib/useApi';
import { addDays, fmtDate, fmtDateTime, todayIso, toMinor } from '../../lib/format';

const TONE: Record<string, any> = {
  upcoming_stay: 'neutral', awaiting_hotel_payment: 'pending', ready_to_invoice: 'attention', invoiced: 'pending',
  partially_received: 'pending', overdue: 'negative', received: 'positive', cancelled: 'neutral', written_off: 'neutral',
};
const FILTERS = [
  ['', 'All'], ['awaiting_hotel_payment', 'Awaiting hotel payment'], ['ready_to_invoice', 'Ready to invoice'],
  ['invoiced,partially_received', 'Invoiced'], ['overdue', 'Overdue'], ['received', 'Received'],
];

function NewCommission({ onClose, prefill }: { onClose: () => void; prefill?: Record<string, string> }) {
  const navigate = useNavigate();
  const [f, setF] = useState({ hotelName: '', outreachReference: prefill?.outreachReference ?? '', guestOrGroup: '', hotelBookingRef: '', checkIn: '', checkOut: '', roomNights: '', currency: 'EUR', roomRevenue: '', ratePct: '10', terms: '30', notes: '' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = useAction(async () => {
    const roomRevenueMinor = toMinor(f.roomRevenue);
    if (roomRevenueMinor === null) throw new Error('Enter room revenue, e.g. 12450.00');
    const r = await post('/admin/commissions', {
      hotelName: f.hotelName || undefined, outreachReference: f.outreachReference || undefined, guestOrGroup: f.guestOrGroup, hotelBookingRef: f.hotelBookingRef || undefined,
      checkIn: f.checkIn, checkOut: f.checkOut, roomNights: f.roomNights ? Number(f.roomNights) : undefined, currency: f.currency, roomRevenueMinor,
      commissionRateBps: Math.round(Number(f.ratePct) * 100), paymentTermsDays: Number(f.terms), notes: f.notes || undefined,
    });
    navigate(`/admin/commissions/${r.id}`);
  }, { success: 'Commission booking added' });
  const preview = toMinor(f.roomRevenue);
  return (
    <Dialog title="Add commission booking" onClose={onClose} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.busy} onClick={() => save.run()}>Add</Button></>}>
      <div className="stack gap-4">
        <ErrorNotice error={save.error} />
        <div className="grid-2">
          <TextInput label="Outreach request code" hint="Optional — links the hotel, e.g. RFQ-ABC234" value={f.outreachReference} onChange={(e) => setF({ ...f, outreachReference: e.target.value.toUpperCase() })} />
          <TextInput label="Hotel" hint="Not needed with a request code" value={f.hotelName} onChange={set('hotelName')} />
          <TextInput label="Guest or group" value={f.guestOrGroup} onChange={set('guestOrGroup')} />
          <TextInput label="Hotel's booking reference" value={f.hotelBookingRef} onChange={set('hotelBookingRef')} />
          <TextInput label="Check-in" type="date" value={f.checkIn} onChange={set('checkIn')} />
          <TextInput label="Check-out" type="date" value={f.checkOut} onChange={set('checkOut')} />
          <TextInput label="Room nights" inputMode="numeric" value={f.roomNights} onChange={set('roomNights')} />
          <TextInput label="Currency" maxLength={3} value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} />
          <TextInput label="Room revenue" hint="Rooms only — excludes taxes, city tax, F&B and extras" inputMode="decimal" value={f.roomRevenue} onChange={set('roomRevenue')} />
          <TextInput label="Commission %" inputMode="decimal" value={f.ratePct} onChange={set('ratePct')} />
          <TextInput label="Payment terms (days after invoice)" inputMode="numeric" value={f.terms} onChange={set('terms')} />
        </div>
        {preview !== null && f.currency.length === 3 && <p className="small">Commission due: <strong><Money minor={Math.round((preview * Number(f.ratePct || 0)) / 100)} currency={f.currency} /></strong> <span className="subtle">(the server calculates the exact figure)</span></p>}
        <TextArea label="Notes" value={f.notes} onChange={set('notes')} />
      </div>
    </Dialog>
  );
}

const IMPORT_HEADER = 'hotel,outreach_reference,guest_or_group,hotel_booking_ref,check_in,check_out,room_nights,currency,room_revenue,commission_rate,payment_terms_days,hotel_paid_in_full_at,notes\n';
function ImportCommissions({ onClose }: { onClose: () => void }) {
  const [csv, setCsv] = useState(IMPORT_HEADER);
  const [result, setResult] = useState<any>(null);
  const run = useAction(async (dryRun: boolean) => setResult(await post('/admin/commissions/import', { csv, dryRun })));
  return (
    <Dialog title="Import commission bookings" onClose={onClose} footer={<><Button variant="secondary" onClick={() => (result && !result.dryRun ? window.location.reload() : onClose())}>Close</Button><Button variant="secondary" loading={run.busy} onClick={() => run.run(true)}>Preview</Button><Button loading={run.busy} disabled={!result?.dryRun} onClick={() => run.run(false)}>Import</Button></>}>
      <div className="stack gap-3">
        <p className="small muted">Required: <code>guest_or_group, check_in, check_out, currency, room_revenue</code> and <code>hotel</code> or <code>outreach_reference</code>. Optional: <code>commission_rate</code> (%, default 10), <code>room_nights, hotel_booking_ref, payment_terms_days, hotel_paid_in_full_at, notes</code>. Any invalid row stops the whole import; existing bookings are skipped.</p>
        <textarea className="textarea code-block" style={{ minHeight: 180 }} value={csv} onChange={(e) => { setCsv(e.target.value); setResult(null); }} aria-label="CSV" />
        <ErrorNotice error={run.error} />
        {run.error?.details && Array.isArray(run.error.details) && typeof run.error.details[0] === 'string' && <div className="code-block">{run.error.details.join('\n')}</div>}
        {result && <div className="code-block">{result.dryRun ? 'Preview — nothing written yet\n' : `Imported ${result.created}\n`}{result.rows.map((r: any) => `Row ${r.line}: ${r.hotel} · ${r.guestOrGroup} · ${r.checkIn} → ${r.commission} ${r.action === 'create' ? '' : '(already recorded, skipped)'}`).join('\n')}</div>}
      </div>
    </Dialog>
  );
}

export function Commissions() {
  const [params, setParams] = useSearchParams();
  const filter = params.get('status') ?? '';
  const { data, error, loading } = useApi<any>('/admin/commissions');
  const navigate = useNavigate();
  const [open, setOpen] = useState(!!params.get('from'));
  const [importing, setImporting] = useState(false);
  const rows = (data?.commissions ?? []).filter((c: any) => !filter || filter.split(',').includes(c.status));
  return (
    <div className="page">
      <PageHead title="Commissions" subtitle="Direct-billed bookings: the hotel collects from the client and pays HotelBridge commission on room revenue once it has been paid in full."
        actions={<><a className="btn btn-secondary" href="/api/admin/commissions/export.csv">Export CSV</a><Button variant="secondary" onClick={() => setImporting(true)}>Import CSV</Button><Button icon="plus" onClick={() => setOpen(true)}>Add booking</Button></>} />
      <ErrorNotice error={error} />
      {loading || !data ? <LoadingRows /> : (
        <div className="stack gap-6">
          {data.summary.byCurrency.length === 0 ? null : data.summary.byCurrency.map((s: any) => (
            <div key={s.currency} className="panel stat-row">
              <div className="stat"><span className="stat-label">Expected ({s.currency})</span><span className="stat-value"><Money minor={s.expectedMinor} currency={s.currency} /></span><span className="stat-note">Stays upcoming or hotel not yet paid in full</span></div>
              <div className="stat"><span className="stat-label">Ready to invoice</span><span className="stat-value"><Money minor={s.readyToInvoiceMinor} currency={s.currency} /></span></div>
              <div className="stat"><span className="stat-label">Invoiced, outstanding</span><span className="stat-value"><Money minor={s.invoicedOutstandingMinor} currency={s.currency} /></span></div>
              <div className="stat"><span className="stat-label">Overdue</span><span className="stat-value" style={s.overdueMinor ? { color: 'var(--negative)' } : undefined}><Money minor={s.overdueMinor} currency={s.currency} /></span><span className="stat-note">{s.overdueCount} invoice(s)</span></div>
              <div className="stat"><span className="stat-label">Received this year</span><span className="stat-value"><Money minor={data.receivedThisYear.find((r: any) => r.currency === s.currency)?.minor ?? 0} currency={s.currency} /></span></div>
            </div>
          ))}
          <div className="segmented" role="group" aria-label="Filter">{FILTERS.map(([v, l]) => <button key={l} aria-pressed={filter === v} onClick={() => setParams(v ? { status: v } : {})}>{l}</button>)}</div>
          <div className="panel">{rows.length === 0 ? <Empty icon="coins" title="No commission bookings">Add a direct-billed booking, link one from an outreach request, or feed it in from a Claude chat.</Empty> : (
            <div className="table-wrap"><table className="table table-responsive">
              <thead><tr><th>Booking</th><th>Stay</th><th className="num">Room revenue</th><th className="num">Commission</th><th>Hotel paid</th><th>Invoice</th><th className="num">Received</th><th>Status</th></tr></thead>
              <tbody>{rows.map((c: any) => (
                <tr key={c.id} className="clickable" onClick={() => navigate(`/admin/commissions/${c.id}`)}>
                  <td><div className="table-title">{c.hotel_name}</div><div className="xs subtle">{c.reference} · {c.guest_or_group}</div></td>
                  <td className="small" data-hide-mobile>{fmtDate(c.check_in)} → {fmtDate(c.check_out)}</td>
                  <td className="num" data-hide-mobile><Money minor={c.room_revenue_minor} currency={c.currency} /></td>
                  <td className="num"><Money minor={c.commission_due_minor} currency={c.currency} /><div className="xs subtle">{c.commission_rate_bps / 100}%</div></td>
                  <td className="small" data-hide-mobile>{c.hotel_payment_status === 'paid_in_full' ? fmtDate(c.hotel_paid_in_full_at) : c.hotel_payment_status === 'partially_paid' ? 'Partly' : 'No'}</td>
                  <td className="small" data-hide-mobile>{c.invoice_number ? <>{c.invoice_number}<div className="xs subtle">due {fmtDate(c.invoice_due_at)}</div></> : '—'}</td>
                  <td className="num" data-hide-mobile><Money minor={c.received_minor} currency={c.currency} /></td>
                  <td><Pill tone={TONE[c.status]}>{data.labels[c.status]}</Pill></td>
                </tr>))}</tbody></table></div>)}
          </div>
        </div>
      )}
      {importing && <ImportCommissions onClose={() => setImporting(false)} />}
      {open && <NewCommission onClose={() => setOpen(false)} prefill={params.get('from') ? { outreachReference: params.get('from')! } : undefined} />}
    </div>
  );
}

export function CommissionDetail() {
  const { id } = useParams();
  const { data, error, loading, reload } = useApi<any>(`/admin/commissions/${id}`);
  const { data: status } = useApi<any>('/admin/outreach/status');
  const [dialog, setDialog] = useState<null | 'revenue' | 'hotel' | 'invoice' | 'payment' | 'reminder' | 'close'>(null);
  const [f, setF] = useState<any>({});
  const act = useAction(async () => {
    const base = `/admin/commissions/${id}`;
    if (dialog === 'revenue') { const m = toMinor(f.revenue); if (m === null) throw new Error('Enter an amount'); await post(`${base}/revenue`, { roomRevenueMinor: m, note: f.note }); }
    if (dialog === 'hotel') await post(`${base}/hotel-payment`, { status: f.status, paidInFullAt: f.status === 'paid_in_full' ? f.date : undefined, note: f.note || undefined });
    if (dialog === 'invoice') await post(`${base}/invoice`, { sentTo: f.sentTo, sentAt: f.sentAt, sendEmail: !!f.sendEmail, mailbox: f.mailbox || undefined });
    if (dialog === 'payment') { const m = toMinor(f.amount); if (!m) throw new Error('Enter the amount received'); await post(`${base}/payments`, { amountMinor: m, receivedAt: f.date, reference: f.reference }); }
    if (dialog === 'reminder') await post(`${base}/reminder`, { sendEmail: !!f.sendEmail, mailbox: f.mailbox || undefined, note: f.note || undefined });
    if (dialog === 'close') await post(`${base}/close`, { state: f.state, reason: f.reason });
  }, { success: 'Saved', onDone: () => { setDialog(null); reload(); } });
  if (loading) return <div className="page"><Loading /></div>;
  if (error || !data) return <div className="page"><ErrorNotice error={error} /></div>;
  const c = data.commission;
  const open = (d: typeof dialog, init: any = {}) => { setF(init); setDialog(d); };
  const emailLive = status?.email?.live, emailOn = status?.email?.configured;
  return (
    <div className="page">
      <PageHead back={{ to: '/admin/commissions', label: 'Commissions' }} title={c.hotel_name}
        subtitle={<span className="row gap-3 wrap"><span className="num">{c.reference}</span><Pill tone={TONE[c.status]}>{data.labels[c.status]}</Pill><span className="small">{c.guest_or_group}</span></span>}
        actions={<>
          {!c.invoice_number && !c.closed_state && <Button variant="secondary" onClick={() => open('revenue', { revenue: (c.room_revenue_minor / 100).toFixed(2) })}>Update revenue</Button>}
          {!c.invoice_number && !c.closed_state && <Button variant={c.hotel_payment_status === 'paid_in_full' ? 'secondary' : 'primary'} onClick={() => open('hotel', { status: 'paid_in_full', date: todayIso() })}>Hotel payment</Button>}
          {c.status === 'ready_to_invoice' && <Button onClick={() => open('invoice', { sentAt: todayIso() })}>Invoice commission</Button>}
          {c.invoice_number && <a className="btn btn-secondary" href={`/api/admin/commissions/${c.id}/invoice-document`} target="_blank" rel="noreferrer">Invoice document</a>}
          {['invoiced', 'partially_received', 'overdue'].includes(c.status) && <><Button variant="secondary" onClick={() => open('reminder')}>Chase</Button><Button onClick={() => open('payment', { date: todayIso(), amount: (c.outstanding_minor / 100).toFixed(2) })}>Record payment</Button></>}
          {!c.closed_state && c.status !== 'received' && <Button variant="ghost" onClick={() => open('close', { state: c.invoice_number ? 'written_off' : 'cancelled' })}>{c.invoice_number ? 'Write off' : 'Cancel'}</Button>}
        </>} />
      <div className="stack gap-6">
        {c.status === 'overdue' && <Notice tone="error" title="Overdue.">Invoice {c.invoice_number} was due {fmtDate(c.invoice_due_at)}; <Money minor={c.outstanding_minor} currency={c.currency} /> outstanding · {c.reminder_count} reminder(s).</Notice>}
        {c.status === 'awaiting_hotel_payment' && <Notice tone="info">Commission becomes payable once the hotel confirms it has been paid in full by the client.</Notice>}
        <div className="panel stat-row">
          <div className="stat"><span className="stat-label">Room revenue</span><span className="stat-value"><Money minor={c.room_revenue_minor} currency={c.currency} /></span><span className="stat-note">{c.room_nights ? `${c.room_nights} room nights` : 'Rooms only'}</span></div>
          <div className="stat"><span className="stat-label">Commission ({c.commission_rate_bps / 100}%)</span><span className="stat-value"><Money minor={c.commission_due_minor} currency={c.currency} /></span></div>
          <div className="stat"><span className="stat-label">Received</span><span className="stat-value"><Money minor={c.received_minor} currency={c.currency} /></span></div>
          <div className="stat"><span className="stat-label">Outstanding</span><span className="stat-value"><Money minor={c.outstanding_minor} currency={c.currency} /></span></div>
        </div>
        <div className="layout-2">
          <div className="stack gap-6">
            <Panel title="Booking">
              <dl className="kv">
                <dt>Guest / group</dt><dd>{c.guest_or_group}</dd>
                <dt>Hotel reference</dt><dd>{c.hotel_booking_ref ?? '—'}</dd>
                <dt>Stay</dt><dd>{fmtDate(c.check_in)} → {fmtDate(c.check_out)}</dd>
                <dt>Hotel paid in full</dt><dd>{c.hotel_payment_status === 'paid_in_full' ? fmtDate(c.hotel_paid_in_full_at) : c.hotel_payment_status === 'partially_paid' ? 'Partly paid' : 'Not yet'}{c.hotel_payment_note ? <div className="xs subtle">{c.hotel_payment_note}</div> : null}</dd>
                <dt>Invoice</dt><dd>{c.invoice_number ? <>{c.invoice_number} · sent {fmtDate(c.invoice_sent_at)} to {c.invoice_sent_to} ({c.invoice_sent_via}) · due {fmtDate(c.invoice_due_at)}</> : `Not invoiced · terms ${c.payment_terms_days} days`}</dd>
                {c.outreach_reference && <><dt>Outreach</dt><dd><Link to={`/admin/outreach/requests/${c.outreach_request_id}`}>{c.outreach_reference}</Link></dd></>}
                {c.closed_state && <><dt>Closed</dt><dd>{c.closed_state}: {c.closed_reason}</dd></>}
                {c.notes && <><dt>Notes</dt><dd>{c.notes}</dd></>}
                <dt>Source</dt><dd>{c.source}</dd>
              </dl>
            </Panel>
            <Panel title="Payments received" pad={false}>{data.payments.length === 0 ? <div className="panel-body small muted">None yet.</div> : (
              <table className="table"><tbody>{data.payments.map((p: any) => <tr key={p.id}><td className="small">{fmtDate(p.received_at)}</td><td className="small">{p.reference}</td><td className="num"><Money minor={p.amount_minor} currency={p.currency} /></td></tr>)}</tbody></table>)}
            </Panel>
            <Panel title="Ledger" pad={false}>{data.ledger.length === 0 ? <div className="panel-body small muted">Posted when the commission is invoiced.</div> : (
              <table className="table"><tbody>{data.ledger.map((l: any, i: number) => <tr key={i}><td className="xs">{fmtDateTime(l.created_at)}</td><td className="small">{l.kind}</td><td className="small">{l.account}</td><td className="num"><Money minor={l.amount_minor} currency={l.currency} /></td></tr>)}</tbody></table>)}
            </Panel>
          </div>
          <Panel title="History"><ol className="timeline">{data.events.map((e: any) => <li key={e.id}><div className="table-title small">{e.action.replace(/_/g, ' ')}</div>{e.note && <div className="xs muted">{e.note}</div>}<div className="xs subtle">{fmtDateTime(e.at)}{e.actor ? ` · ${e.actor}` : ''}</div></li>)}</ol></Panel>
        </div>
      </div>
      {dialog && (
        <Dialog title={{ revenue: 'Update room revenue', hotel: "Hotel's payment status", invoice: 'Invoice the commission', payment: 'Record commission received', reminder: 'Chase the hotel', close: c.invoice_number ? 'Write off' : 'Cancel commission' }[dialog]} onClose={() => setDialog(null)}
          footer={<><Button variant="secondary" onClick={() => setDialog(null)}>Cancel</Button><Button loading={act.busy} onClick={() => act.run()}>Save</Button></>}>
          <div className="stack gap-4">
            <ErrorNotice error={act.error} />
            {dialog === 'revenue' && <><TextInput label={`Room revenue (${c.currency})`} inputMode="decimal" value={f.revenue} onChange={(e) => setF({ ...f, revenue: e.target.value })} /><TextInput label="Reason" hint="e.g. attrition, no-shows, extra nights" value={f.note ?? ''} onChange={(e) => setF({ ...f, note: e.target.value })} /></>}
            {dialog === 'hotel' && <>
              <SelectInput label="Has the hotel been paid by the client?" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}><option value="not_paid">Not paid</option><option value="partially_paid">Partly paid</option><option value="paid_in_full">Paid in full</option></SelectInput>
              {f.status === 'paid_in_full' && <TextInput label="Date the hotel received full payment" type="date" max={todayIso()} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} />}
              <TextInput label="Note (e.g. who confirmed it)" value={f.note ?? ''} onChange={(e) => setF({ ...f, note: e.target.value })} />
            </>}
            {dialog === 'invoice' && <>
              <p className="small">Invoice <strong><Money minor={c.commission_due_minor} currency={c.currency} /></strong>, due {fmtDate(addDays(f.sentAt || todayIso(), c.payment_terms_days))}. The commission is booked as revenue now.</p>
              <TextInput label="Hotel accounts email" value={f.sentTo ?? ''} onChange={(e) => setF({ ...f, sentTo: e.target.value })} />
              <TextInput label="Invoice date" type="date" max={todayIso()} value={f.sentAt} onChange={(e) => setF({ ...f, sentAt: e.target.value })} />
              <Checkbox checked={!!f.sendEmail} onChange={(v) => setF({ ...f, sendEmail: v })}>Email it from the CRM {emailLive ? '' : emailOn ? '(development outbox — not a real email)' : '(email sending is off)'}</Checkbox>
              {f.sendEmail && <TextInput label="From mailbox" hint="Business domain only" value={f.mailbox ?? ''} onChange={(e) => setF({ ...f, mailbox: e.target.value })} />}
              {!f.sendEmail && <p className="xs subtle">Leave unticked to record an invoice you send yourself; open the invoice document afterwards to print or save it.</p>}
            </>}
            {dialog === 'payment' && <><TextInput label={`Amount (${c.currency})`} inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /><TextInput label="Received on" type="date" max={todayIso()} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /><TextInput label="Bank reference" value={f.reference ?? ''} onChange={(e) => setF({ ...f, reference: e.target.value })} /><p className="xs subtle">Recorded payments cannot be edited.</p></>}
            {dialog === 'reminder' && <><Checkbox checked={!!f.sendEmail} onChange={(v) => setF({ ...f, sendEmail: v })}>Email a reminder to {c.invoice_sent_to} {emailLive ? '' : emailOn ? '(development outbox — not a real email)' : '(email sending is off)'}</Checkbox>{f.sendEmail && <TextInput label="From mailbox" value={f.mailbox ?? ''} onChange={(e) => setF({ ...f, mailbox: e.target.value })} />}<TextInput label="Note (e.g. called accounts)" value={f.note ?? ''} onChange={(e) => setF({ ...f, note: e.target.value })} /></>}
            {dialog === 'close' && <><p className="small muted">{c.invoice_number ? 'Writes off the unpaid balance and reverses it from revenue.' : 'Use when the booking did not go ahead.'}</p><TextArea label="Reason" value={f.reason ?? ''} onChange={(e) => setF({ ...f, reason: e.target.value })} /></>}
          </div>
        </Dialog>
      )}
    </div>
  );
}
