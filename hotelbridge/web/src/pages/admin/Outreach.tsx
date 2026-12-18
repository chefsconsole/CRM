import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, Checkbox, Dialog, Empty, ErrorNotice, Loading, LoadingRows, Notice, PageHead, Panel, Pill, SelectInput, TextArea, TextInput, useAction } from '../../components/ui';
import { post, put, patch } from '../../lib/api';
import { useApi } from '../../lib/useApi';
import { fmtDate, fmtDateTime, fmtRelative } from '../../lib/format';

const TONE: Record<string, any> = {
  draft: 'neutral', queued: 'pending', sent: 'pending', requested: 'pending', replied: 'attention', offer_received: 'positive', rates_received: 'attention',
  negotiating: 'attention', signed: 'positive', declined: 'neutral', no_response: 'negative', closed: 'neutral', lost: 'neutral',
};
const NEXT: Record<string, Record<string, string[]>> = {
  group_rfq: { sent: ['replied', 'offer_received', 'declined', 'no_response', 'closed'], replied: ['offer_received', 'declined', 'no_response', 'closed'], offer_received: ['closed', 'declined'], no_response: ['replied', 'offer_received', 'declined', 'closed'], declined: ['closed'], draft: ['closed'], queued: ['closed'] },
  contract_request: { requested: ['rates_received', 'negotiating', 'declined', 'lost'], rates_received: ['negotiating', 'signed', 'declined', 'lost'], negotiating: ['rates_received', 'signed', 'declined', 'lost'], declined: ['negotiating', 'lost'], draft: ['lost'], queued: ['lost'] },
};

function useLabels() {
  const { data } = useApi<any>('/admin/outreach/status');
  return { status: data, label: (s: string) => data?.labels?.[s] ?? s };
}

function EmailStatus({ s }: { s: any }) {
  if (!s) return null;
  return s.email.live
    ? <Notice tone="warn" title="Live email.">Requests are sent from real mailboxes via {s.email.provider}.</Notice>
    : s.email.configured
      ? <Notice tone="info" title="Development outbox.">"Send" stores emails locally — nothing leaves the server. Connect a business mailbox to send for real.</Notice>
      : <Notice tone="neutral" title="Email sending is off.">{s.email.missing.join('; ')}. Record sends made outside the system, or import them.</Notice>;
}

export function OutreachList({ japan = false }: { japan?: boolean }) {
  const tracker = japan ? 'japan' : 'main';
  const { data, error, loading, reload } = useApi<any[]>(`/admin/outreach/campaigns?tracker=${tracker}`);
  const { status } = useLabels();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ code: '', name: '', kind: 'group_rfq', region: '', mailbox: '', signature: '', requirementText: '' });
  const create = useAction(async () => {
    const r = await post('/admin/outreach/campaigns', { code: f.code, name: f.name, kind: f.kind, tracker, region: f.region || undefined, mailbox: f.mailbox || undefined, signature: f.signature || undefined, requirement: f.requirementText ? { text: f.requirementText } : {} });
    navigate(`/admin/outreach/campaigns/${r.id}`);
  }, { success: 'Campaign created' });
  return (
    <div className="page">
      <PageHead title={tracker === 'japan' ? 'Japan tracker' : 'Outreach'} subtitle="HotelBridge's own requests to hotels: group RFQs and yearly contract requests. Every hotel request has its own code."
        actions={<><a className="btn btn-secondary" href={`/api/admin/outreach/export.csv?tracker=${tracker}`}>Export CSV</a><Link className="btn btn-secondary" to="/admin/outreach/import">Import sent requests</Link><Button icon="plus" onClick={() => setOpen(true)}>New campaign</Button></>} />
      <div className="stack gap-4">
        <div className="segmented" role="group" aria-label="Tracker">
          <button aria-pressed={tracker === 'main'} onClick={() => navigate('/admin/outreach')}>Main</button>
          <button aria-pressed={tracker === 'japan'} onClick={() => navigate('/admin/outreach/japan')}>Japan</button>
        </div>
        <EmailStatus s={status} />
        <ErrorNotice error={error} />
        <div className="panel">{loading ? <div className="panel-body"><LoadingRows /></div> : !data?.length ? <Empty icon="inbox" title="No campaigns yet">Create a campaign (e.g. EU27, VIE27, SG27{tracker === 'japan' ? ', JP27' : ''}), then add hotels or import requests already sent.</Empty> : (
          <div className="table-wrap"><table className="table table-responsive"><thead><tr><th>Campaign</th><th>Type</th><th className="num">Hotels</th><th className="num">Sent</th><th className="num">Replied</th><th className="num">In progress / signed</th><th className="num">Chase due</th></tr></thead>
            <tbody>{data.map((c) => <tr key={c.id} className="clickable" onClick={() => navigate(`/admin/outreach/campaigns/${c.id}`)}>
              <td><div className="table-title">{c.code} · {c.name}</div><div className="xs subtle">{c.region ?? '—'}{c.status !== 'active' ? ` · ${c.status}` : ''}</div></td>
              <td className="small" data-hide-mobile>{c.kind === 'group_rfq' ? 'Group RFQ' : 'Contract request'}</td>
              <td className="num">{c.requests}{c.drafts ? <div className="xs subtle">{c.drafts} draft</div> : null}</td><td className="num">{c.sent}</td><td className="num">{c.replied}</td>
              <td className="num" data-hide-mobile>{c.in_progress} / {c.signed}</td><td className="num">{c.chase_due ? <Pill tone="attention">{c.chase_due}</Pill> : '—'}</td></tr>)}</tbody></table></div>)}
        </div>
        <div className="row gap-4 wrap small"><Link to="/admin/outreach/hotels">Hotel directory</Link><Link to="/admin/outreach/inbox">Unmatched replies</Link></div>
      </div>
      {open && (
        <Dialog title="New campaign" onClose={() => setOpen(false)} footer={<><Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button><Button loading={create.busy} onClick={() => create.run()}>Create</Button></>}>
          <div className="stack gap-4">
            <ErrorNotice error={create.error} />
            <div className="grid-2"><TextInput label="Code" hint="e.g. EU27, VIE27, SG27, JP27" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} />
              <SelectInput label="Type" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="group_rfq">Group RFQ</option><option value="contract_request">Contract request</option></SelectInput></div>
            <TextInput label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
            <TextInput label="Region" value={f.region} onChange={(e) => setF({ ...f, region: e.target.value })} />
            <TextArea label="Requirement (shown in every request)" hint="Dates, rooming, meal plan — or the contract period" value={f.requirementText} onChange={(e) => setF({ ...f, requirementText: e.target.value })} />
            <TextInput label="Sending mailbox" hint="A business address on the company domain — never a personal account" value={f.mailbox} onChange={(e) => setF({ ...f, mailbox: e.target.value })} />
            <TextArea label="Signature" value={f.signature} onChange={(e) => setF({ ...f, signature: e.target.value })} />
            <p className="xs subtle">{tracker === 'japan' ? 'This campaign will appear in the Japan tracker.' : 'This campaign will appear in the main tracker.'}</p>
          </div>
        </Dialog>
      )}
    </div>
  );
}

export function OutreachCampaign() {
  const { id } = useParams();
  const { data, error, loading, reload } = useApi<any>(`/admin/outreach/campaigns/${id}`);
  const { status, label } = useLabels();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<null | 'hotels' | 'settings' | 'sendAll'>(null);
  const [lines, setLines] = useState('');
  const [settings, setSettings] = useState<any>(null);
  const addHotels = useAction(async () => {
    // One hotel per line: Name, City, Country code, Contact email, Contact name
    const hotels = lines.split('\n').map((l) => l.split(',').map((x) => x.trim())).filter((p) => p[0]).map(([name, city, countryCode, email, contactName]) => ({
      name, city, countryCode: countryCode || undefined, contact: email ? { email, name: contactName || undefined, source: 'entered in CRM' } : undefined,
    }));
    await post(`/admin/outreach/campaigns/${id}/requests`, { hotels });
  }, { success: 'Hotels added as drafts', onDone: () => { setDialog(null); setLines(''); reload(); } });
  const saveSettings = useAction(() => put(`/admin/outreach/campaigns/${id}`, settings), { success: 'Campaign saved', onDone: () => { setDialog(null); reload(); } });
  const [sendResult, setSendResult] = useState<any>(null);
  const sendAll = useAction(async () => setSendResult(await post(`/admin/outreach/campaigns/${id}/send-drafts`)), { onDone: reload });
  if (loading) return <div className="page"><Loading /></div>;
  if (error || !data) return <div className="page"><ErrorNotice error={error} /></div>;
  const c = data.campaign;
  const drafts = data.requests.filter((r: any) => r.status === 'draft').length;
  const openSettings = () => { setSettings({ code: c.code, name: c.name, kind: c.kind, tracker: c.tracker, region: c.region ?? undefined, requirement: c.requirement, mailbox: c.mailbox ?? undefined, signature: c.signature ?? undefined, subjectTemplate: c.subject_template ?? undefined, bodyTemplate: c.body_template ?? undefined, chaseAfterDays: c.chase_after_days, maxFollowUps: c.max_follow_ups, autoFollowUp: c.auto_follow_up, status: c.status }); setDialog('settings'); };
  return (
    <div className="page">
      <PageHead back={{ to: `/admin/outreach${c.tracker === 'japan' ? '/japan' : ''}`, label: c.tracker === 'japan' ? 'Japan tracker' : 'Outreach' }} title={`${c.code} · ${c.name}`}
        subtitle={`${c.kind === 'group_rfq' ? 'Group RFQ' : 'Contract request'} · chase after ${c.chase_after_days} days · up to ${c.max_follow_ups} follow-ups${c.auto_follow_up ? ' (automatic)' : ' (manual)'}`}
        actions={<><a className="btn btn-secondary" href={`/api/admin/outreach/export.csv?campaign=${c.code}`}>Export CSV</a><Button variant="secondary" onClick={openSettings}>Settings</Button><Button variant="secondary" icon="plus" onClick={() => setDialog('hotels')}>Add hotels</Button><Button disabled={!drafts} onClick={() => { setSendResult(null); setDialog('sendAll'); }}>Send {drafts} draft{drafts === 1 ? '' : 's'}</Button></>} />
      <div className="stack gap-4">
        <EmailStatus s={status} />
        {(!c.mailbox || !c.signature) && <Notice tone="warn">Set a sending mailbox and signature in Settings before sending.</Notice>}
        <div className="panel">{data.requests.length === 0 ? <Empty icon="building" title="No hotels in this campaign">Add hotels, feed them in from a Claude chat via the intake API, or import requests already sent.</Empty> : (
          <div className="table-wrap"><table className="table table-responsive"><thead><tr><th>Code</th><th>Hotel</th><th>Sent</th><th className="num">Follow-ups</th><th>Next chase</th><th>Reply</th><th>Status</th></tr></thead>
            <tbody>{data.requests.map((r: any) => <tr key={r.id} className="clickable" onClick={() => navigate(`/admin/outreach/requests/${r.id}`)}>
              <td className="num small">{r.reference}</td>
              <td><div className="table-title">{r.hotel_name}</div><div className="xs subtle">{r.city}{r.to_email ? ` · ${r.to_email}` : ' · no email'}</div></td>
              <td className="small" data-hide-mobile>{r.sent_at ? <>{fmtDate(r.sent_at)}<div className="xs subtle">{r.delivery === 'email' ? r.provider : r.delivery}{r.delivery_status ? ` · ${r.delivery_status}` : ''}</div></> : '—'}</td>
              <td className="num" data-hide-mobile>{r.follow_up_count}</td>
              <td className="small" data-hide-mobile>{r.next_chase_at ? (new Date(r.next_chase_at) <= new Date() ? <Pill tone="attention">Due</Pill> : fmtDate(r.next_chase_at)) : '—'}</td>
              <td className="small" data-hide-mobile>{r.replied_at ? <span title={r.last_reply_snippet ?? ''}>{fmtRelative(r.replied_at)}</span> : '—'}</td>
              <td><Pill tone={TONE[r.status] ?? 'neutral'}>{label(r.status)}</Pill></td></tr>)}</tbody></table></div>)}
        </div>
      </div>
      {dialog === 'hotels' && (
        <Dialog title="Add hotels" onClose={() => setDialog(null)} footer={<><Button variant="secondary" onClick={() => setDialog(null)}>Cancel</Button><Button loading={addHotels.busy} onClick={() => addHotels.run()}>Add as drafts</Button></>}>
          <div className="stack gap-3"><ErrorNotice error={addHotels.error} />
            <p className="small muted">One hotel per line: <code>Name, City, Country code, Contact email, Contact name</code>. Hotels already in this campaign are skipped. Each new hotel gets its own request code; nothing is sent.</p>
            <textarea className="textarea code-block" style={{ minHeight: 180 }} value={lines} onChange={(e) => setLines(e.target.value)} aria-label="Hotels" />
          </div>
        </Dialog>
      )}
      {dialog === 'settings' && settings && (
        <Dialog title="Campaign settings" onClose={() => setDialog(null)} footer={<><Button variant="secondary" onClick={() => setDialog(null)}>Cancel</Button><Button loading={saveSettings.busy} onClick={() => saveSettings.run()}>Save</Button></>}>
          <div className="stack gap-4"><ErrorNotice error={saveSettings.error} />
            <TextInput label="Name" value={settings.name} onChange={(e) => setSettings({ ...settings, name: e.target.value })} />
            <TextInput label="Sending mailbox" hint="Business domain only" value={settings.mailbox ?? ''} onChange={(e) => setSettings({ ...settings, mailbox: e.target.value || undefined })} />
            <TextArea label="Signature" value={settings.signature ?? ''} onChange={(e) => setSettings({ ...settings, signature: e.target.value || undefined })} />
            <TextArea label="Requirement text" value={settings.requirement?.text ?? ''} onChange={(e) => setSettings({ ...settings, requirement: { ...settings.requirement, text: e.target.value } })} />
            <div className="grid-2">
              <TextInput label="Chase after (days)" type="number" value={settings.chaseAfterDays} onChange={(e) => setSettings({ ...settings, chaseAfterDays: Number(e.target.value) })} />
              <TextInput label="Max follow-ups" type="number" value={settings.maxFollowUps} onChange={(e) => setSettings({ ...settings, maxFollowUps: Number(e.target.value) })} />
            </div>
            <Checkbox checked={settings.autoFollowUp} onChange={(v) => setSettings({ ...settings, autoFollowUp: v })}>Send follow-ups automatically when due (only works once a mailbox is connected)</Checkbox>
            <SelectInput label="Tracker" value={settings.tracker} onChange={(e) => setSettings({ ...settings, tracker: e.target.value })}><option value="main">Main</option><option value="japan">Japan</option></SelectInput>
            <SelectInput label="Status" value={settings.status} onChange={(e) => setSettings({ ...settings, status: e.target.value })}><option value="active">Active</option><option value="paused">Paused</option><option value="closed">Closed</option></SelectInput>
            <p className="xs subtle">Template changes apply to hotels added afterwards. Existing drafts can be edited individually.</p>
          </div>
        </Dialog>
      )}
      {dialog === 'sendAll' && (
        <Dialog title={`Send ${drafts} draft request(s)?`} onClose={() => setDialog(null)} footer={<><Button variant="secondary" onClick={() => setDialog(null)}>Close</Button>{!sendResult && <Button loading={sendAll.busy} onClick={() => sendAll.run()}>Send</Button>}</>}>
          <div className="stack gap-3">
            <EmailStatus s={status} />
            <ErrorNotice error={sendAll.error} />
            {sendResult && <div className="code-block">{sendResult.results.map((r: any) => `${r.reference}: ${r.ok ? `sent (${r.provider}${r.live ? '' : ', not a real email'})` : r.error}`).join('\n')}</div>}
          </div>
        </Dialog>
      )}
    </div>
  );
}

export function OutreachRequest() {
  const { id } = useParams();
  const { data, error, loading, reload } = useApi<any>(`/admin/outreach/requests/${id}`);
  const { status, label } = useLabels();
  const [dialog, setDialog] = useState<null | 'edit' | 'manual' | 'status' | 'reply' | 'note'>(null);
  const [form, setForm] = useState<any>({});
  const done = () => { setDialog(null); reload(); };
  const send = useAction(() => post(`/admin/outreach/requests/${id}/send`), { success: 'Sent', onDone: reload });
  const chase = useAction(() => post(`/admin/outreach/requests/${id}/follow-up`), { success: 'Follow-up sent', onDone: reload });
  const act = useAction(async () => {
    if (dialog === 'edit') await patch(`/admin/outreach/requests/${id}`, { toEmail: form.toEmail || undefined, subject: form.subject, body: form.body });
    if (dialog === 'manual') await post(`/admin/outreach/requests/${id}/manual-send`, { sentAt: new Date(`${form.sentAt}:00Z`).toISOString(), mailbox: form.mailbox, toEmail: form.toEmail || undefined, threadId: form.threadId || undefined, note: form.note || undefined });
    if (dialog === 'status') await post(`/admin/outreach/requests/${id}/status`, { status: form.status, note: form.note || undefined });
    if (dialog === 'reply') await post(`/admin/outreach/requests/${id}/reply`, { from: form.from, subject: form.subject ?? '', text: form.text });
    if (dialog === 'note') await post(`/admin/outreach/requests/${id}/notes`, { body: form.body });
  }, { success: 'Saved', onDone: done });
  if (loading) return <div className="page"><Loading /></div>;
  if (error || !data) return <div className="page"><ErrorNotice error={error} /></div>;
  const r = data.request;
  const unsent = ['draft', 'queued'].includes(r.status);
  const nexts = NEXT[r.kind]?.[r.status] ?? [];
  return (
    <div className="page">
      <PageHead back={{ to: `/admin/outreach/campaigns/${r.campaign_id}`, label: `${r.campaign_code} · ${r.campaign_name}` }} title={r.hotel_name}
        subtitle={<span className="row gap-3 wrap"><span className="num">{r.reference}</span><Pill tone={TONE[r.status] ?? 'neutral'}>{label(r.status)}</Pill><span className="small">{r.city}</span></span>}
        actions={<>
          {unsent && <Button variant="secondary" onClick={() => { setForm({ toEmail: r.to_email ?? '', subject: r.subject ?? '', body: r.body ?? '' }); setDialog('edit'); }}>Edit email</Button>}
          {unsent && <Button variant="secondary" onClick={() => { setForm({ sentAt: new Date().toISOString().slice(0, 16), mailbox: r.mailbox ?? '', toEmail: r.to_email ?? '' }); setDialog('manual'); }}>Record sent elsewhere</Button>}
          {unsent && <Button loading={send.busy} onClick={() => send.run()}>Send</Button>}
          {!unsent && !r.replied_at && r.delivery === 'email' && r.follow_up_count < r.max_follow_ups && <Button variant="secondary" loading={chase.busy} onClick={() => chase.run()}>Send follow-up</Button>}
          {!unsent && <Button variant="secondary" onClick={() => { setForm({ from: r.to_email ?? '' }); setDialog('reply'); }}>Record reply</Button>}
          {nexts.length > 0 && <Button onClick={() => { setForm({ status: nexts[0] }); setDialog('status'); }}>Update status</Button>}
          {!unsent && <Link className="btn btn-ghost" to={`/admin/commissions?from=${r.reference}`}>Add commission</Link>}
        </>} />
      <div className="stack gap-4">
        {unsent && <EmailStatus s={status} />}
        <ErrorNotice error={send.error || chase.error} />
        <div className="layout-2">
          <div className="stack gap-6">
            <Panel title="Conversation">
              {data.messages.length === 0 ? <div className="stack gap-3"><p className="small muted">Not sent yet. Draft:</p><div className="code-block"><strong>{r.subject}</strong>{'\n\n'}{r.body}</div></div> : (
                <div className="stack gap-3">{data.messages.map((m: any) => (
                  <div key={m.id} className={`message${m.direction === 'inbound' ? ' internal' : ''}`}>
                    <div className="xs subtle">{m.kind === 'note' ? 'Note' : m.direction === 'inbound' ? `Reply from ${m.from_email}` : `${m.kind === 'follow_up' ? 'Follow-up' : 'Request'} from ${m.from_email ?? '—'} to ${m.to_emails.join(', ')}`} · {fmtDateTime(m.at)} · {m.status}{m.provider ? ` · ${m.provider}` : ''}</div>
                    {m.subject && <div className="small mt-2"><strong>{m.subject}</strong></div>}
                    {m.body && <div className="mt-2">{m.body}</div>}
                    {m.error && <div className="xs mt-2" style={{ color: 'var(--negative)' }}>{m.error}</div>}
                  </div>))}</div>)}
              <div className="mt-4"><Button size="sm" variant="ghost" onClick={() => { setForm({}); setDialog('note'); }}>Add note</Button></div>
            </Panel>
          </div>
          <div className="stack gap-6">
            <Panel title="Tracking">
              <dl className="kv">
                <dt>Code</dt><dd className="num">{r.reference}</dd>
                <dt>To</dt><dd>{r.to_email ?? '—'}{r.contact_name ? <div className="xs subtle">{r.contact_name}{r.contact_role ? ` · ${r.contact_role}` : ''}</div> : null}</dd>
                <dt>Mailbox</dt><dd>{r.mailbox ?? '—'}</dd>
                <dt>Sent</dt><dd>{r.sent_at ? fmtDateTime(r.sent_at) : '—'}{r.delivery ? <div className="xs subtle">{r.delivery}{r.delivery_status ? ` · ${r.delivery_status}` : ''}</div> : null}</dd>
                <dt>Thread id</dt><dd className="xs" style={{ wordBreak: 'break-all' }}>{r.thread_id ?? '—'}</dd>
                <dt>Follow-ups</dt><dd>{r.follow_up_count} of {r.max_follow_ups}</dd>
                <dt>Next chase</dt><dd>{r.next_chase_at ? fmtDateTime(r.next_chase_at) : '—'}</dd>
                <dt>Replied</dt><dd>{r.replied_at ? fmtDateTime(r.replied_at) : '—'}</dd>
                <dt>Source</dt><dd>{r.source}</dd>
                {r.notes && <><dt>Notes</dt><dd>{r.notes}</dd></>}
              </dl>
            </Panel>
            <Panel title="History"><ol className="timeline">{data.events.map((e: any) => <li key={e.id}><div className="table-title small">{label(e.to_status)}</div>{e.note && <div className="xs muted">{e.note}</div>}<div className="xs subtle">{fmtDateTime(e.at)}{e.actor ? ` · ${e.actor}` : ''}</div></li>)}</ol></Panel>
            <Panel title="Hotel contacts">{data.contacts.map((c: any) => <div key={c.id} className="small">{c.email}{c.is_primary ? ' · primary' : ''}{c.bounced_at ? ' · bounced' : ''}<div className="xs subtle">{[c.name, c.role, c.source].filter(Boolean).join(' · ')}</div></div>)}</Panel>
          </div>
        </div>
      </div>
      {dialog && (
        <Dialog title={{ edit: 'Edit email', manual: 'Record a send made outside the system', status: 'Update status', reply: 'Record a reply', note: 'Add note' }[dialog]} onClose={() => setDialog(null)} footer={<><Button variant="secondary" onClick={() => setDialog(null)}>Cancel</Button><Button loading={act.busy} onClick={() => act.run()}>Save</Button></>}>
          <div className="stack gap-4"><ErrorNotice error={act.error} />
            {dialog === 'edit' && <><TextInput label="To" value={form.toEmail} onChange={(e) => setForm({ ...form, toEmail: e.target.value })} /><TextInput label="Subject" value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} /><TextArea label="Body" value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} /></>}
            {dialog === 'manual' && <><TextInput label="Sent at (UTC)" type="datetime-local" value={form.sentAt} onChange={(e) => setForm({ ...form, sentAt: e.target.value })} /><TextInput label="From mailbox" value={form.mailbox} onChange={(e) => setForm({ ...form, mailbox: e.target.value })} /><TextInput label="To" value={form.toEmail} onChange={(e) => setForm({ ...form, toEmail: e.target.value })} /><TextInput label="Message-ID (optional)" hint="From the sent email's headers; lets replies match automatically" value={form.threadId ?? ''} onChange={(e) => setForm({ ...form, threadId: e.target.value })} /><TextInput label="Note" value={form.note ?? ''} onChange={(e) => setForm({ ...form, note: e.target.value })} /></>}
            {dialog === 'status' && <><SelectInput label="New status" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>{nexts.map((s) => <option key={s} value={s}>{label(s)}</option>)}</SelectInput><TextArea label="Note (required to close)" value={form.note ?? ''} onChange={(e) => setForm({ ...form, note: e.target.value })} /></>}
            {dialog === 'reply' && <><TextInput label="From" value={form.from} onChange={(e) => setForm({ ...form, from: e.target.value })} /><TextInput label="Subject" value={form.subject ?? ''} onChange={(e) => setForm({ ...form, subject: e.target.value })} /><TextArea label="Reply text" value={form.text ?? ''} onChange={(e) => setForm({ ...form, text: e.target.value })} /></>}
            {dialog === 'note' && <TextArea label="Note" value={form.body ?? ''} onChange={(e) => setForm({ ...form, body: e.target.value })} />}
          </div>
        </Dialog>
      )}
    </div>
  );
}

export function OutreachHotels() {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const { data, error, loading } = useApi<any[]>(`/admin/outreach/hotels?q=${encodeURIComponent(query)}`);
  return (
    <div className="page">
      <PageHead back={{ to: '/admin/outreach', label: 'Outreach' }} title="Hotel directory" subtitle="Every hotel contacted, with its contacts and every request sent to it." />
      <form onSubmit={(e) => { e.preventDefault(); setQuery(q); }} style={{ marginBottom: 'var(--s4)' }}><input className="input input-sm" style={{ width: 280 }} placeholder="Hotel or city" value={q} onChange={(e) => setQ(e.target.value)} /></form>
      <ErrorNotice error={error} />
      <div className="panel">{loading ? <div className="panel-body"><LoadingRows /></div> : !data?.length ? <Empty icon="building" title="No hotels yet" /> : (
        <div className="table-wrap"><table className="table table-responsive"><thead><tr><th>Hotel</th><th>Contacts</th><th>Requests</th></tr></thead>
          <tbody>{data.map((h) => <tr key={h.id}><td><div className="table-title">{h.name}</div><div className="xs subtle">{h.city}{h.country_code ? `, ${h.country_code}` : ''}{h.brand_group ? ` · ${h.brand_group}` : ''}</div></td>
            <td className="small">{(h.contacts ?? []).map((c: any) => <div key={c.id}>{c.email}{c.isPrimary ? ' ★' : ''}{c.bouncedAt ? ' (bounced)' : ''}<span className="xs subtle">{c.name ? ` · ${c.name}` : ''}</span></div>)}</td>
            <td className="small">{(h.requests ?? []).map((r: any) => <div key={r.reference}>{r.reference} · {r.campaign} · {r.status}</div>)}</td></tr>)}</tbody></table></div>)}
      </div>
    </div>
  );
}

const SAMPLE = 'campaign_code,hotel,city,country_code,contact_name,contact_email,sent_at,mailbox,subject,thread_id,status,follow_up_count,notes\n';
export function OutreachImport() {
  const [csv, setCsv] = useState(SAMPLE);
  const [result, setResult] = useState<any>(null);
  const run = useAction(async (dryRun: boolean) => setResult(await post('/admin/outreach/import', { csv, dryRun })));
  return (
    <div className="page">
      <PageHead back={{ to: '/admin/outreach', label: 'Outreach' }} title="Import requests already sent" subtitle="For hotel requests sent from a mailbox before this system tracked them. Each row becomes a coded request marked as sent." />
      <Panel>
        <div className="stack gap-4">
          <p className="small muted">Required columns: <code>campaign_code, hotel, city, contact_email, sent_at, mailbox</code>. Optional: <code>country_code, contact_name, subject, thread_id</code> (the sent email's Message-ID — lets replies match automatically), <code>status, follow_up_count, notes</code>. The campaign must exist first. If any row is invalid, nothing is imported. Hotels already in the campaign are skipped.</p>
          <textarea className="textarea code-block" style={{ minHeight: 240 }} value={csv} onChange={(e) => setCsv(e.target.value)} aria-label="CSV" />
          <ErrorNotice error={run.error} />
          {run.error?.details && Array.isArray(run.error.details) && typeof run.error.details[0] === 'string' && <div className="code-block">{run.error.details.join('\n')}</div>}
          <div className="row gap-3"><Button variant="secondary" loading={run.busy} onClick={() => run.run(true)}>Preview</Button><Button loading={run.busy} disabled={!result?.dryRun} onClick={() => run.run(false)}>Import</Button></div>
          {result && <div className="code-block">{result.dryRun ? 'Preview — nothing written yet\n' : `Imported ${result.created} request(s)\n`}{result.rows.map((r: any) => `Row ${r.line}: ${r.campaign} · ${r.hotel}, ${r.city} → ${r.action === 'create' ? 'will be created' : 'already in campaign, skipped'}`).join('\n')}{result.references ? `\n\nCodes: ${result.references.join(', ')}` : ''}</div>}
        </div>
      </Panel>
    </div>
  );
}

export function OutreachInbox() {
  const { data, error, loading, reload } = useApi<any[]>('/admin/outreach/inbox/unmatched');
  const [assign, setAssign] = useState<{ id: number; ref: string } | null>(null);
  const run = useAction(async () => {
    const r = await post<any>(`/admin/outreach/inbox/${assign!.id}/assign`, { reference: assign!.ref });
    return r;
  }, { success: 'Reply assigned', onDone: () => { setAssign(null); reload(); } });
  return (
    <div className="page">
      <PageHead back={{ to: '/admin/outreach', label: 'Outreach' }} title="Unmatched replies" subtitle="Hotel emails that couldn't be matched by thread, request code or sender. Assign each to its request." />
      <ErrorNotice error={error} />
      <div className="panel">{loading ? <div className="panel-body"><LoadingRows /></div> : !data?.length ? <Empty icon="check" title="Nothing to triage" /> : (
        <table className="table"><tbody>{data.map((m) => <tr key={m.id}><td><div className="table-title small">{m.subject || '(no subject)'}</div><div className="xs subtle">{m.from_email} · {fmtDateTime(m.received_at)}</div><div className="xs muted mt-2">{m.snippet}</div></td>
          <td className="num"><Button size="sm" variant="secondary" onClick={() => setAssign({ id: m.id, ref: '' })}>Assign</Button></td></tr>)}</tbody></table>)}
      </div>
      {assign && (
        <Dialog title="Assign to request" onClose={() => setAssign(null)} footer={<><Button variant="secondary" onClick={() => setAssign(null)}>Cancel</Button><Button loading={run.busy} onClick={() => run.run()}>Assign</Button></>}>
          <div className="stack gap-3"><ErrorNotice error={run.error} /><TextInput label="Request code" hint="e.g. RFQ-ABC234 or CRQ-ABC234" value={assign.ref} onChange={(e) => setAssign({ ...assign, ref: e.target.value.trim().toUpperCase() })} /></div>
        </Dialog>
      )}
    </div>
  );
}

export function OutreachJapan() { return <OutreachList japan />; }
