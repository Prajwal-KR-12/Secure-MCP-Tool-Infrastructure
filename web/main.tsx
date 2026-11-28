import { StrictMode, useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

type Identity = { user_id: string; organization_id: string; role: string };
type Account = { id: string; name: string; email: string };
type Ticket = { id: string; accountId: string; title: string; description: string; status: string; createdBy: string; createdAt: string; updatedAt: string };
type AuditEvent = { id: string; request_id: string; created_at: string; user_id: string | null; tool: string | null; outcome: string; reason: string };
let csrfToken = '';
class ApiError extends Error { constructor(message: string, public status: number) { super(message); } }
async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new ApiError(result.error ?? 'Request failed. Try again.', response.status);
  return result;
}
const tool = <T,>(name: string, args: unknown) => api<T>(`/tools/${name}`, args);
const human = (value: string) => value.replaceAll('_', ' ');
const date = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function Icon({ name }: { name: 'tickets' | 'accounts' | 'audit' | 'plus' | 'arrow' | 'refresh' }) {
  const paths = {
    tickets: 'M5 4h14v16H5z M9 8h6 M9 12h6 M9 16h3', accounts: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8',
    audit: 'M8 3h8v3H8z M8 5H5v16h14V5h-3 M9 11h6 M9 15h6', plus: 'M12 5v14 M5 12h14', arrow: 'm9 5 7 7-7 7', refresh: 'M20 7v5h-5 M4 17v-5h5 M6 7a7 7 0 0 1 12-2l2 3 M4 16l2 3a7 7 0 0 0 12-2'
  };
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
function Badge({ value }: { value: string }) { return <span className={`badge ${value}`}>{human(value)}</span>; }
function App() {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    api<{ identity: Identity; csrfToken: string }>('/session').then(data => {
      csrfToken = data.csrfToken; setIdentity(data.identity);
    }).catch(error => { if (!(error instanceof ApiError && error.status === 401)) setNotice('Could not connect. Check the server and try signing in.'); }).finally(() => setLoading(false));
  }, []);
  if (loading) return <div className="boot" role="status">Opening workspace…</div>;
  if (!identity) return <Login notice={notice} onLogin={(user, csrf) => { csrfToken = csrf; setNotice(''); setIdentity(user); }} />;
  return <Workspace key={identity.user_id} identity={identity} onExit={(message = '') => { csrfToken = ''; setIdentity(null); setNotice(message); }} />;
}

function Login({ onLogin, notice }: { onLogin: (identity: Identity, csrf: string) => void; notice: string }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState(notice);
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const data = await api<{ identity: Identity; csrfToken: string }>('/login', { token: token.trim() });
      setToken(''); onLogin(data.identity, data.csrfToken);
    } catch (error) { setError(error instanceof Error ? error.message : 'Sign-in failed. Try again.'); }
    finally { setBusy(false); }
  }
  return <main className="login-layout">
    <section className="login-story"><a className="brand" href="/"><img src="/icon.svg" alt="" />Secure MCP</a>
      <div><h1>Support, with clear boundaries.</h1><p>One workspace for customer issues. Every action follows your role and stays within your organization.</p>
        <div className="role-preview"><div><strong>Analyst</strong><span>Read and investigate</span></div><div><strong>Operator</strong><span>Create and resolve</span></div><div><strong>Administrator</strong><span>Manage and inspect</span></div></div>
      </div><p className="local-note">Personal project · Synthetic customer data</p>
    </section>
    <section className="login-main"><form className="login-form" onSubmit={submit}>
      <h2>Open your workspace</h2><p>Sign in with your organization’s access token.</p>
      <label htmlFor="access-token">Access token</label><input id="access-token" type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)} required maxLength={512} placeholder="Paste your access token" aria-describedby="token-help" />
      <p className="field-help" id="token-help">Use a current analyst, operator, or administrator token from the seed command. Tokens expire after 24 hours.</p>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary full" disabled={busy || !token.trim()}>{busy ? 'Signing in…' : 'Sign in'}<Icon name="arrow" /></button>
      <div className="login-foot">Your role is assigned by the server. There is no role selector.</div>
    </form></section>
  </main>;
}

function Workspace({ identity, onExit }: { identity: Identity; onExit: (message?: string) => void }) {
  const [view, setView] = useState<'tickets' | 'accounts' | 'audit'>('tickets');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState<Ticket | 'new' | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const canWrite = identity.role !== 'analyst';
  function fail(error: unknown) {
    if (error instanceof ApiError && error.status === 401) { onExit('Your session ended. Sign in again.'); return; }
    setError(error instanceof Error ? error.message : 'Something went wrong. Try again.');
  }
  async function logout() {
    setSigningOut(true);
    try { await api('/logout', {}); onExit(); } catch (error) { fail(error); } finally { setSigningOut(false); }
  }
  function navigate(next: typeof view) { setView(next); setSelected(null); setError(''); setMessage(''); }
  return <div className="workspace">
    <a className="skip" href="#main">Skip to content</a>
    <aside className="sidebar"><a className="brand" href="/"><img src="/icon.svg" alt="" />Secure MCP</a>
      <div className="workspace-label">Support workspace</div>
      <nav aria-label="Main navigation">{(['tickets', 'accounts', ...(identity.role === 'administrator' ? ['audit'] as const : [])] as const).map(item =>
        <button key={item} className={view === item ? 'nav active' : 'nav'} aria-current={view === item ? 'page' : undefined} onClick={() => navigate(item)}><Icon name={item} />{item === 'audit' ? 'Audit log' : item === 'tickets' ? 'Tickets' : 'Accounts'}{view === item && <span className="nav-dot" />}</button>)}</nav>
      <div className="sidebar-bottom"><div className="org-mark">{identity.organization_id.slice(0, 1).toUpperCase()}</div><div><strong className="capitalize">{identity.organization_id}</strong><span>Organization workspace</span></div></div>
    </aside>
    <div className="main-area"><header className="topbar"><span>Workspace / <strong>{view === 'audit' ? 'Audit log' : human(view)}</strong></span><div className="profile"><Badge value={identity.role} /><span className="user-name">{identity.user_id}</span><button className="quiet" onClick={logout} disabled={signingOut}>{signingOut ? 'Signing out…' : 'Sign out'}</button></div></header>
      <main id="main" className="content"><div className="page-heading"><div><h1>{view === 'tickets' ? 'Support tickets' : view === 'accounts' ? 'Customer accounts' : 'Audit log'}</h1><p>{view === 'tickets' ? 'Track customer issues from the first report to resolution.' : view === 'accounts' ? 'Customer records belonging to your organization.' : 'Inspect tool calls, access decisions, and recorded outcomes.'}</p></div>
        <div className="heading-actions"><button className="secondary" onClick={() => { setError(''); setVersion(v => v + 1); }}><Icon name="refresh" />Refresh</button>{view === 'tickets' && canWrite && <button className="primary" onClick={() => { setSelected('new'); setError(''); setMessage(''); }}><Icon name="plus" />Create ticket</button>}</div>
      </div>
      <div aria-live="polite">{message && <p className="success">{message}</p>}</div>{error && <p className="error" role="alert">{error}<button className="quiet" onClick={() => setError('')}>Dismiss</button></p>}
      {view === 'tickets' && <><div className="permission-note">{canWrite ? 'Create and update tickets for your organization.' : 'Read-only access. You can inspect tickets; an operator can create or update them.'}{identity.role === 'administrator' && ' Only administrators can delete tickets.'}</div>
        <div className={selected ? 'ticket-layout expanded' : 'ticket-layout'}><Tickets version={version} selected={typeof selected === 'object' ? selected?.id : undefined} onSelect={ticket => { setSelected(ticket); setError(''); }} fail={fail} />
          {selected && <TicketForm key={selected === 'new' ? 'new' : `${selected.id}-${selected.updatedAt}`} ticket={selected === 'new' ? null : selected} identity={identity} onClose={() => setSelected(null)} fail={fail} onSaved={(ticket, message) => { setSelected(ticket); setMessage(message); setError(''); setVersion(v => v + 1); }} />}</div></>}
      {view === 'accounts' && <Accounts key={version} fail={fail} />}
      {view === 'audit' && <AuditLog key={version} fail={fail} />}
      <footer>Organization access is enforced by the server.<span>Synthetic data · Local workspace</span></footer>
      </main>
    </div>
  </div>;
}

function Tickets({ version, selected, onSelect, fail }: { version: number; selected?: string; onSelect: (ticket: Ticket) => void; fail: (error: unknown) => void }) {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [loadError, setLoadError] = useState(false);
  async function load(afterId?: string) {
    setLoading(true); setLoadError(false);
    try { const data = await tool<{ tickets: Ticket[]; nextCursor: string | null }>('list_tickets', { limit: 20, ...(afterId ? { afterId } : {}) }); setTickets(prev => afterId ? [...prev, ...data.tickets] : data.tickets); setCursor(data.nextCursor); }
    catch (error) { setLoadError(true); fail(error); } finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, [version]);
  const visible = tickets.filter(ticket => (!status || ticket.status === status) && `${ticket.title} ${ticket.id}`.toLowerCase().includes(search.toLowerCase()));
  return <section className="ticket-list" aria-label="Tickets"><div className="list-toolbar"><label className="search-label"><span className="sr-only">Search loaded tickets</span><input type="search" placeholder="Search loaded tickets…" value={search} onChange={e => setSearch(e.target.value)} /></label><label><span className="sr-only">Filter by status</span><select value={status} onChange={e => setStatus(e.target.value)}><option value="">All statuses</option><option value="open">Open</option><option value="in_progress">In progress</option><option value="resolved">Resolved</option></select></label></div>
    <div className="list-caption"><span>Ticket</span><span>Status</span></div>
    {visible.map(ticket => <button className={`ticket-row ${selected === ticket.id ? 'selected' : ''}`} key={ticket.id} onClick={() => onSelect(ticket)}><div><strong>{ticket.title}</strong><span className="ticket-meta">{ticket.accountId}<span>·</span>{date(ticket.createdAt)}</span></div><Badge value={ticket.status} /><Icon name="arrow" /></button>)}
    {loading && <p className="empty" role="status">Loading tickets…</p>}
    {!loading && loadError && <div className="empty"><p>Tickets could not be loaded.</p><button className="secondary" onClick={() => load()}>Try again</button></div>}
    {!loading && !loadError && !visible.length && <div className="empty"><Icon name="tickets" /><h2>{tickets.length ? 'No matching tickets' : 'No tickets yet'}</h2><p>{tickets.length ? 'Try another search or status.' : 'Operators can create the first ticket for this organization.'}</p></div>}
    <div className="list-bottom"><span>{tickets.length} loaded{search || status ? ` · ${visible.length} shown` : ''}</span>{cursor && <button className="quiet" disabled={loading} onClick={() => load(cursor)}>Load more tickets</button>}</div>
  </section>;
}

function TicketForm({ ticket, identity, onClose, onSaved, fail }: { ticket: Ticket | null; identity: Identity; onClose: () => void; onSaved: (ticket: Ticket | null, message: string) => void; fail: (error: unknown) => void }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountId, setAccountId] = useState(ticket?.accountId ?? '');
  const [title, setTitle] = useState(ticket?.title ?? '');
  const [description, setDescription] = useState(ticket?.description ?? '');
  const [status, setStatus] = useState(ticket?.status ?? 'open');
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [accountsCursor, setAccountsCursor] = useState<string | null>(null);
  const [accountLoading, setAccountLoading] = useState(false);
  const retry = useRef({ payload: '', key: '' });
  const canWrite = identity.role !== 'analyst';
  async function loadAccounts(afterId?: string) {
    setAccountLoading(true);
    try { const data = await api<{ accounts: Account[]; nextCursor: string | null }>(`/accounts${afterId ? `?afterId=${encodeURIComponent(afterId)}` : ''}`); setAccounts(prev => afterId ? [...prev, ...data.accounts] : data.accounts); setAccountsCursor(data.nextCursor); if (!afterId && !accountId) setAccountId(data.accounts[0]?.id ?? ''); }
    catch (error) { fail(error); } finally { setAccountLoading(false); }
  }
  useEffect(() => { if (!ticket) void loadAccounts(); }, []);
  function keyFor(payload: unknown) {
    const value = JSON.stringify(payload);
    if (retry.current.payload !== value) retry.current = { payload: value, key: crypto.randomUUID() };
    return retry.current.key;
  }
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true);
    const name = ticket ? 'update_ticket' : 'create_ticket';
    const args = ticket ? { ticketId: ticket.id, title, description, status } : { accountId, title, description };
    try { const data = await tool<{ ticket: Ticket }>(name, { ...args, idempotencyKey: keyFor({ name, ...args }) }); onSaved(data.ticket, ticket ? 'Ticket updated.' : 'Ticket created.'); }
    catch (error) { fail(error); } finally { setBusy(false); }
  }
  async function remove() {
    if (!ticket) return;
    setBusy(true);
    try { await tool('delete_ticket', { ticketId: ticket.id, idempotencyKey: keyFor({ delete: ticket.id }) }); onSaved(null, 'Ticket deleted. Its audit history is preserved.'); }
    catch (error) { fail(error); } finally { setBusy(false); }
  }
  return <section className="detail-panel" aria-label={ticket ? 'Ticket details' : 'Create ticket'}><div className="panel-heading"><h2>{ticket ? 'Ticket details' : 'Create ticket'}</h2><button className="quiet" onClick={onClose}>Close</button></div>
    {ticket && <div className="detail-meta"><code>{ticket.id}</code><span>Created by {ticket.createdBy}</span><span>Updated {date(ticket.updatedAt)}</span></div>}
    <form onSubmit={save}><fieldset disabled={busy || !canWrite}>
      {!ticket ? <><label htmlFor="account">Customer account</label><select id="account" required value={accountId} onChange={e => setAccountId(e.target.value)}><option value="">Select an account</option>{accounts.map(account => <option key={account.id} value={account.id}>{account.name} · {account.id}</option>)}</select>{accountLoading && <p role="status" className="field-help">Loading accounts…</p>}{!accountLoading && !accounts.length && <button type="button" className="quiet" onClick={() => loadAccounts()}>Reload accounts</button>}{accountsCursor && <button type="button" className="quiet" disabled={accountLoading} onClick={() => loadAccounts(accountsCursor)}>Load more accounts</button>}</> : <p className="account-line">Account <strong>{ticket.accountId}</strong></p>}
      <label htmlFor="ticket-title">Title</label><input id="ticket-title" required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} placeholder="Briefly describe the issue" />
      <label htmlFor="ticket-description">Description</label><textarea id="ticket-description" rows={5} required maxLength={5000} value={description} onChange={e => setDescription(e.target.value)} placeholder="What happened, and how can support reproduce it?" />
      {ticket && <><label htmlFor="ticket-status">Status</label><select id="ticket-status" value={status} onChange={e => setStatus(e.target.value)}><option value="open">Open</option><option value="in_progress">In progress</option><option value="resolved">Resolved</option></select></>}
      {canWrite && <button className="primary full" disabled={busy || !title.trim() || !description.trim() || (!ticket && !accountId)}>{busy ? 'Saving…' : ticket ? 'Save changes' : 'Create ticket'}</button>}
    </fieldset></form>
    {!canWrite && <p className="field-help">You have read-only access to this ticket.</p>}
    {ticket && identity.role === 'administrator' && <div className="delete-area">{confirmDelete ? <><p>Delete this ticket? It will disappear from normal views. Its audit history stays available.</p><div className="button-row"><button className="danger" disabled={busy} onClick={remove}>{busy ? 'Deleting…' : 'Confirm delete'}</button><button className="secondary" disabled={busy} onClick={() => setConfirmDelete(false)}>Cancel</button></div></> : <button className="quiet destructive" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete ticket</button>}</div>}
  </section>;
}

function Accounts({ fail }: { fail: (error: unknown) => void }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  async function load(afterId?: string) {
    setLoading(true); setFailed(false);
    try { const data = await api<{ accounts: Account[]; nextCursor: string | null }>(`/accounts${afterId ? `?afterId=${encodeURIComponent(afterId)}` : ''}`); setAccounts(prev => afterId ? [...prev, ...data.accounts] : data.accounts); setCursor(data.nextCursor); }
    catch (error) { setFailed(true); fail(error); } finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);
  return <section className="data-surface" aria-label="Customer accounts"><div className="table-scroll"><table><thead><tr><th>Customer</th><th>Email</th><th>Account ID</th></tr></thead><tbody>{accounts.map(account => <tr key={account.id}><td><strong>{account.name}</strong></td><td>{account.email}</td><td><code>{account.id}</code></td></tr>)}</tbody></table></div>{loading && <p className="empty" role="status">Loading accounts…</p>}{!loading && !failed && !accounts.length && <p className="empty">No customer accounts in this organization.</p>}{failed && <div className="empty"><button className="secondary" onClick={() => load()}>Try again</button></div>}{cursor && <button className="quiet load-more" disabled={loading} onClick={() => load(cursor)}>Load more accounts</button>}</section>;
}

function AuditLog({ fail }: { fail: (error: unknown) => void }) {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [outcome, setOutcome] = useState('');
  const [filterTool, setFilterTool] = useState('');
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState<AuditEvent[] | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  async function load(after?: string) {
    const seq = ++sequence.current;
    setLoading(true); setFailed(false);
    const query = new URLSearchParams();
    if (outcome) query.set('outcome', outcome);
    if (filterTool) query.set('tool', filterTool);
    if (after) query.set('cursor', after);
    try { const data = await api<{ events: AuditEvent[]; nextCursor: string | null }>(`/audit?${query}`); if (sequence.current !== seq) return; setEvents(prev => after ? [...prev, ...data.events] : data.events); setCursor(data.nextCursor); }
    catch (error) { if (sequence.current === seq) { setFailed(true); fail(error); } } finally { if (sequence.current === seq) setLoading(false); }
  }
  useEffect(() => { setDetail(null); void load(); }, [outcome, filterTool]);
  async function inspect(requestId: string) {
    setDetailBusy(true);
    try { const data = await api<{ events: AuditEvent[] }>(`/audit/${requestId}`); setDetail(data.events); } catch (error) { fail(error); } finally { setDetailBusy(false); }
  }
  return <><section className="data-surface" aria-label="Audit events"><div className="list-toolbar"><label>Outcome<select aria-label="Outcome" value={outcome} onChange={e => setOutcome(e.target.value)}><option value="">All outcomes</option>{['received', 'authorized', 'succeeded', 'rejected', 'failed', 'completed'].map(value => <option key={value}>{value}</option>)}</select></label><label>Tool<select aria-label="Tool" value={filterTool} onChange={e => setFilterTool(e.target.value)}><option value="">All tools</option>{['get_account', 'list_tickets', 'get_ticket', 'create_ticket', 'update_ticket', 'delete_ticket', 'generate_report', 'web_login', 'web_logout', 'web_list_accounts'].map(name => <option key={name}>{name}</option>)}</select></label></div>
    <div className="table-scroll"><table><thead><tr><th>Time</th><th>User / tool</th><th>Outcome</th><th>Reason</th><th><span className="sr-only">Inspect</span></th></tr></thead><tbody>{events.map(event => <tr key={event.id}><td className="nowrap">{date(event.created_at)}</td><td><strong>{event.tool ?? 'Protocol request'}</strong><span className="table-sub">{event.user_id ?? 'Unknown user'}</span></td><td><Badge value={event.outcome} /></td><td>{human(event.reason)}</td><td><button className="quiet" disabled={detailBusy} onClick={() => inspect(event.request_id)}>Inspect<span className="sr-only"> request {event.request_id}</span></button></td></tr>)}</tbody></table></div>
    {loading && <p className="empty" role="status">Loading events…</p>}{!loading && !failed && !events.length && <div className="empty"><h2>No events match these filters</h2><p>Try another filter, or run a ticket operation and refresh.</p></div>}{failed && <div className="empty"><button className="secondary" onClick={() => load()}>Try again</button></div>}
    <div className="list-bottom"><span>{events.length} {events.length === 1 ? 'event' : 'events'} loaded</span>{cursor && <button className="quiet" disabled={loading} onClick={() => load(cursor)}>Load more events</button>}</div></section>
    {detail && <section className="request-detail"><div className="panel-heading"><h2>Request details</h2><button className="quiet" onClick={() => setDetail(null)}>Close details</button></div><code>{detail[0]?.request_id}</code><ol className="event-timeline">{detail.map(event => <li key={event.id}><Badge value={event.outcome} /><span>{human(event.reason)}</span><time>{date(event.created_at)}</time></li>)}</ol></section>}</>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);



