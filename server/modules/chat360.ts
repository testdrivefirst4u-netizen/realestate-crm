/**
 * Chat360 (WhatsApp) — port of apps-script/17_Chat360.gs. Webhook: app/api/webhooks/chat360/route.ts.
 *
 * Inbound : POST /api/webhooks/chat360 (secret in `x-webhook-secret` header or `?secret=`).
 *           Events: message_received, session_message_sent, template_message_sent, sent_message_delivered,
 *           sent_message_read, lead capture. De-duplicated on event_response_id / m_id through the unique
 *           `dedupeKey` index (a duplicate insert = a Chat360 retry).
 * Outbound: Chat360's published API (https://api.chat360.io/) — templates with `Api-Key <key>`, typed replies
 *           (session messages) with an access token from a CRM login, refreshed when it expires.
 * Mapping : contacts ↔ leads by the last 10 digits of the phone; new WhatsApp customers become enquiries
 *           when chat360AutoCreateLeads is on, never duplicating a known phone.
 */
import { createHash } from 'node:crypto';
import type { ActionMap } from '../core/actions';
import { assertLeadAccess } from '../core/scope';
import { assertPhoneAccess, filterContacts } from '../core/scopeGuards';
import { auditLog, SYSTEM_CTX, type Ctx } from '../core/auth';
import { CFG } from '../core/config';
import { bumpVersion, col } from '../core/db';
import { ApiError, ApiErrorCode, fail } from '../core/errors';
import { currentTenant, tenantKey } from '../core/tenant';
import { addEvent, addTimeline, logError } from '../core/events';
import { getSecret, settingSet, settingsAll } from '../core/settings';
import { bool, digits, e164, last10, maskSecret, num, parseDate, safeJsonParse, shortId, str, toIso, truncate } from '../core/utils';
import { addLead, findLeadByPhone, getLead, updateLead, type UiLead } from './leads';

const L = CFG.LEAD;
const FETCH_TIMEOUT_MS = 20_000;
const RAW_MAX = 4000;
const upstream = (message: string) => fail('SERVER', message);

/* --------------------------------- config -------------------------------- */

/**
 * Values the CRM used to ship as defaults before it followed Chat360's published API (they never worked);
 * a company that saved them gets today's defaults instead.
 */
const LEGACY_DEFAULTS = new Set(['https://api.chat360.io', '/api/v1/messages/send', '/api/v1/messages/template']);
const orDefault = (v: string | undefined, d: string) => (v && !LEGACY_DEFAULTS.has(v.replace(/\/+$/, '')) ? v : d);

/** Chat360 endpoints that are not configurable (documented at https://api.chat360.io/). */
const LOGIN_PATH = '/api/auth/login';
const TEMPLATE_LIST_PATH = '/service/template/data';

/**
 * The template send is built for Chat360's task API, so only a `/service/.../task` path can work. A saved value that is
 * anything else (a stale or mistaken setting, e.g. `/api/whatsapp/whatsapp-template-messages`) only ever 404s, so it is
 * ignored in favour of the correct default. A deliberate task path (incl. `/service/v1/mmlite/task`) is kept.
 */
const taskPath = (saved: string, def: string): string => {
  const p = String(saved || '').trim();
  return /^\/service\/.*task\/?$/.test(p) ? p : def;
};

async function chatCfg() {
  const s = await settingsAll();
  const D = CFG.SETTING_DEFAULTS;
  return {
    /** Chat360 dashboard → Settings → API Key: sent as `Authorization: Api-Key <key>` (template messages). */
    apiKey: await getSecret('CHAT360_API_KEY'),
    baseUrl: orDefault(s.chat360BaseUrl, D.chat360BaseUrl).trim().replace(/\/+$/, ''),
    sendPath: orDefault(s.chat360SendPath, D.chat360SendPath).trim(),
    templatePath: taskPath(orDefault(s.chat360TemplatePath, D.chat360TemplatePath), D.chat360TemplatePath),
    /** The company's WhatsApp number in Chat360 (country code + number, digits only). */
    businessNumber: s.chat360BusinessNumber ? e164(s.chat360BusinessNumber) : '',
    /** A Chat360 login: typed replies need a short-lived access token, which only a login gives. */
    loginEmail: String(s.chat360LoginEmail || '').trim(),
    loginPassword: await getSecret('CHAT360_LOGIN_PASSWORD'),
    autoCreate: bool(s.chat360AutoCreateLeads === undefined || s.chat360AutoCreateLeads === '' ? D.chat360AutoCreateLeads : s.chat360AutoCreateLeads),
    defaultRM: s.chat360DefaultRM || '',
    defaultSource: s.chat360DefaultSource || 'Chat360',
  };
}
type ChatCfg = Awaited<ReturnType<typeof chatCfg>>;

/** Join base URL and a configured path, refusing anything that would leave the base host. Tolerant of a trailing
 *  slash or stray whitespace in a saved setting: `…/task/` or a leading space 404s on Chat360, so both are cleaned. */
function joinUrl(base: string, path: string) {
  const b = String(base || '').trim().replace(/\/+$/, '');
  let p = String(path || '').trim();
  if (/^[a-z]+:\/\//i.test(p) || p.startsWith('//')) throw fail('VALIDATION', 'Chat360 endpoint paths must be relative (e.g. /service/v1/task)');
  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/+(\?|$)/, '$1'); // drop a trailing slash before the query or end — that is what 404s
  return b + p;
}

const apiKeyHeaders = (cfg: ChatCfg): Record<string, string> => ({ 'Content-Type': 'application/json', Authorization: `Api-Key ${cfg.apiKey}` });
const bearerHeaders = (token: string): Record<string, string> => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });

/* ------------------------------ access token ------------------------------ */

/** Access tokens per company + login, reused until a minute before they expire. */
const tokenCache = new Map<string, { token: string; exp: number }>();
const TOKEN_FALLBACK_MS = 10 * 60_000;

/** Expiry (ms) from a JWT's `exp`, or 0 when it cannot be read. */
function jwtExpiry(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8'));
    return typeof payload?.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

const tokenKey = (cfg: ChatCfg) =>
  tenantKey(`${cfg.baseUrl}|${cfg.loginEmail.toLowerCase()}|${createHash('sha256').update(cfg.loginPassword).digest('hex').slice(0, 12)}`);

/** Sign in to Chat360 (or reuse a live token). `fresh` forces a new sign-in, e.g. after Chat360 answered 401. */
async function accessToken(cfg: ChatCfg, fresh = false): Promise<string> {
  if (!cfg.loginEmail || !cfg.loginPassword) {
    throw fail('NOT_CONFIGURED', 'Typed WhatsApp replies need a Chat360 login. Add the login e-mail and password under Settings → Integrations → Chat360.');
  }
  const key = tokenKey(cfg);
  const hit = tokenCache.get(key);
  if (!fresh && hit && hit.exp - 60_000 > Date.now()) return hit.token;
  let res: Response;
  try {
    res = await fetchWithTimeout(joinUrl(cfg.baseUrl, LOGIN_PATH), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: cfg.loginEmail, password: cfg.loginPassword }) });
  } catch (e: any) {
    throw upstream(e?.name === 'AbortError' ? 'Chat360 did not respond to the sign-in within 20 seconds.' : 'Could not reach Chat360 to sign in: ' + (e?.message || e));
  }
  const body = safeJsonParse<any>(await res.text(), {}) || {};
  const token = str(body.access || body.access_token || body.token || body.data?.access);
  if (!res.ok || !token) {
    tokenCache.delete(key);
    await logError('chat360.login', 'UPSTREAM_' + res.status, truncate(str(body.detail || body.message || ''), 300), '', '', { email: cfg.loginEmail });
    throw fail('NOT_CONFIGURED', `Chat360 did not accept the CRM's login (HTTP ${res.status}). Check the Chat360 login e-mail and password under Settings → Integrations → Chat360.`);
  }
  tokenCache.set(key, { token, exp: jwtExpiry(token) || Date.now() + TOKEN_FALLBACK_MS });
  return token;
}

/* -------------------------------- templates ------------------------------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const templateIdCache = new Map<string, { id: string; at: number }>();

/** The first object anywhere in `node` whose name is `name` and which carries a template id (UUID). */
function findTemplateId(node: unknown, name: string, depth = 0): string {
  if (!node || typeof node !== 'object' || depth > 6) return '';
  if (Array.isArray(node)) {
    for (const x of node) {
      const id = findTemplateId(x, name, depth + 1);
      if (id) return id;
    }
    return '';
  }
  const o = node as Record<string, unknown>;
  // match the same name fields the listing shows (the dashboard list uses `title` / `template_elementname`)
  const named = ['title', 'template_elementname', 'name', 'template_name', 'element_name'].some((k) => typeof o[k] === 'string' && (o[k] as string).toLowerCase() === name.toLowerCase());
  if (named) {
    // the send takes a UUID; the dashboard list carries it as `template_hash`, the service list as `template_id`
    const id = ['template_id', 'id', 'uuid', 'template_hash'].map((k) => str(o[k])).find((v) => UUID_RE.test(v));
    if (id) return id;
  }
  for (const v of Object.values(o)) {
    const id = findTemplateId(v, name, depth + 1);
    if (id) return id;
  }
  return '';
}

/**
 * Resolve a template id from the dashboard Templates list (/api/whatsappbot/maketemplate — what the Templates screen
 * shows). A template created and approved in Chat360 lives here by `title`, with the UUID in `template_hash`, even when
 * the service list leaves it out. Needs the signed-in login; returns '' when it can't resolve (the caller then errors).
 */
async function dashboardTemplateId(cfg: ChatCfg, name: string): Promise<string> {
  if (!cfg.loginEmail || !cfg.loginPassword) return '';
  try {
    const path = '/api/whatsappbot/maketemplate?page=1&gap=200&title=&sort_order=&template_code=&fetch_success_count=false&fetch_failed_count=false';
    const res = await fetchWithTimeout(joinUrl(cfg.baseUrl, path), { method: 'GET', headers: bearerHeaders(await accessToken(cfg)) });
    if (!res.ok) return '';
    const data = ((safeJsonParse<any>(await res.text(), null) || {}).data) as any[];
    for (const t of Array.isArray(data) ? data : []) {
      const tn = str(t?.title || t?.template_elementname);
      if (tn.toLowerCase() !== name.toLowerCase() || t?.delete_flag || !isApprovedStatus(str(t?.approval_status ?? t?.status))) continue;
      const id = [t?.template_hash, t?.template_id, t?.id, t?.uuid].map((v) => str(v)).find((v) => UUID_RE.test(v));
      if (id) return id;
    }
  } catch {
    /* fall through: the caller reports it could not find the template */
  }
  return '';
}

/** Chat360 sends templates by id; the CRM lets people type the template's name and looks the id up. */
async function templateIdFor(cfg: ChatCfg, nameOrId: string): Promise<string> {
  if (UUID_RE.test(nameOrId)) return nameOrId;
  const key = tenantKey('tpl:' + nameOrId.toLowerCase());
  const hit = templateIdCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.id;
  const list = (headers: Record<string, string>) => fetchWithTimeout(joinUrl(cfg.baseUrl, TEMPLATE_LIST_PATH), { method: 'GET', headers });
  let res: Response;
  try {
    res = await list(apiKeyHeaders(cfg));
    // The template list may only take a signed-in user: use the CRM's login when there is one.
    if ((res.status === 401 || res.status === 403) && cfg.loginEmail && cfg.loginPassword) res = await list(bearerHeaders(await accessToken(cfg)));
  } catch (e: any) {
    if (e instanceof ApiError) throw e;
    throw upstream('Could not reach Chat360 to look up the template: ' + (e?.name === 'AbortError' ? 'timed out' : e?.message || e));
  }
  // the service list first; then the dashboard Templates list, where templates made in Chat360 live by title
  let id = res.ok ? findTemplateId(safeJsonParse<any>(await res.text(), null), nameOrId) : '';
  if (!id) id = await dashboardTemplateId(cfg, nameOrId);
  if (!id) {
    if (!res.ok && (res.status === 401 || res.status === 403))
      throw fail('NOT_CONFIGURED', `Chat360 would not list your templates (HTTP ${res.status}). Paste the template ID instead (Chat360 → Campaigns → Templates), or check the API key.`);
    throw fail('VALIDATION', `Chat360 has no approved template called “${nameOrId}”. Check the name, or paste the template ID from Chat360 → Campaigns → Templates.`);
  }
  templateIdCache.set(key, { id, at: Date.now() });
  return id;
}

/**
 * Collect usable template names from a Chat360 (or Meta-style) response. Chat360's dashboard list uses `title` +
 * `approval_status` ("1" approved, "4" not applied); the service API uses `name`/`element_name` + a word status.
 * A template is skipped when it is deleted or its status says rejected / not-applied / pending.
 */
function collectTemplateNames(node: unknown, out: Set<string>, depth = 0): void {
  if (!node || typeof node !== 'object' || depth > 7) return;
  if (Array.isArray(node)) { for (const x of node) collectTemplateNames(x, out, depth + 1); return; }
  const o = node as Record<string, unknown>;
  const name = ['title', 'template_elementname', 'name', 'template_name', 'element_name'].map((k) => (typeof o[k] === 'string' ? (o[k] as string) : '')).find(Boolean);
  const isTemplate = ['template_hash', 'template_id', 'id', 'uuid', 'template_namespace'].some((k) => !!str(o[k])) || ['approval_status', 'status', 'template_code', 'language', 'components', 'category', 'template_category', 'namespace'].some((k) => k in o);
  const status = str(o.approval_status ?? o.status ?? o.template_status).toUpperCase();
  const unusable = o.delete_flag === true || status === '4' || /REJECT|DISABL|DELET|PAUSE|PENDING|DRAFT|FAIL/.test(status);
  if (name && isTemplate && !unusable) out.add(name.trim());
  for (const v of Object.values(o)) collectTemplateNames(v, out, depth + 1);
}

/** A WhatsApp template for the drip builder: its name, body text, header kind and a sample header image (for preview). */
export interface WaTemplate { name: string; body: string; header: 'none' | 'image' | 'document' | 'video'; sampleUrl: string }
const headerKind = (t: unknown): WaTemplate['header'] => {
  const s = String(t || '').toLowerCase();
  return s === 'image' || s === 'document' || s === 'video' ? s : 'none';
};
const isApprovedStatus = (s: string) => s === '1' || /approv/i.test(s);

/** Approved Chat360 templates with body + header, for the drip dropdown and preview ([] when the list can't be fetched). */
export async function templateDetails(): Promise<WaTemplate[]> {
  const cfg = await chatCfg();
  // The dashboard's template list (Campaigns → Templates): body text, header type and a sample image. Needs the
  // signed-in login, and its own paging is unreliable (later pages 400), so ask for one big page.
  if (cfg.loginEmail && cfg.loginPassword) {
    try {
      const path = '/api/whatsappbot/maketemplate?page=1&gap=200&title=&sort_order=&template_code=&fetch_success_count=false&fetch_failed_count=false';
      const res = await fetchWithTimeout(joinUrl(cfg.baseUrl, path), { method: 'GET', headers: bearerHeaders(await accessToken(cfg)) });
      if (res.ok) {
        const data = ((safeJsonParse<any>(await res.text(), null) || {}).data) as any[];
        const byName = new Map<string, WaTemplate>();
        for (const t of Array.isArray(data) ? data : []) {
          const name = str(t?.title || t?.template_elementname);
          if (!name || t?.delete_flag || !isApprovedStatus(str(t?.approval_status ?? t?.status))) continue;
          if (!byName.has(name.toLowerCase())) byName.set(name.toLowerCase(), { name, body: str(t?.template_text), header: headerKind(t?.template_type), sampleUrl: /^https:\/\//i.test(str(t?.sample_url)) ? str(t?.sample_url) : '' });
        }
        if (byName.size) return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
      }
    } catch {
      /* fall back to the service list (names only) */
    }
  }
  // Fallback: the service template list (works with the API key on some accounts) — names only, no body.
  if (!cfg.apiKey && !(cfg.loginEmail && cfg.loginPassword)) return [];
  const list = (headers: Record<string, string>) => fetchWithTimeout(joinUrl(cfg.baseUrl, TEMPLATE_LIST_PATH), { method: 'GET', headers });
  let res: Response;
  try {
    res = await list(apiKeyHeaders(cfg));
    if ((res.status === 401 || res.status === 403) && cfg.loginEmail && cfg.loginPassword) res = await list(bearerHeaders(await accessToken(cfg)));
  } catch {
    return [];
  }
  if (!res.ok) return [];
  const names = new Set<string>();
  collectTemplateNames(safeJsonParse<any>(await res.text(), null), names);
  return [...names].sort((a, b) => a.localeCompare(b)).map((name) => ({ name, body: '', header: 'none' as const, sampleUrl: '' }));
}

/** Just the approved template names (built on templateDetails). */
export async function templateNames(): Promise<string[]> {
  return (await templateDetails()).map((t) => t.name);
}

const sampleUrlCache = new Map<string, { url: string; at: number }>();

/**
 * The template's own sample media URL (from the dashboard list) — the fallback `link` for a Chat360 template send when
 * no attachment was provided. Meta refuses a media-header template without a link ("Either one of media ID or link must
 * be present"), and Chat360 does not substitute the sample by itself. '' when the template has no media header or sample.
 */
/* ------------------------- task delivery report ------------------------- */

export interface TaskReportRow {
  wamid: string;
  phoneLast10: string;
  /** 'failed' | 'successful' as Chat360 reports it. */
  sentStatus: string;
  delivered: boolean;
  read: boolean;
  /** Meta's exact reason on a failed row ('' otherwise). */
  failureMsg: string;
  at: Date | null;
}

const reportCache = new Map<string, { at: number; rows: TaskReportRow[] }>();

/**
 * Chat360's per-recipient report for one template's task sends (GET /service/v1/record, Api-Key auth) — the data
 * behind its dashboard table. This is where per-number FAILURES live: Chat360 webhooks delivered/read but never
 * failed, so without this report a dead send just looks "sent". Cached 5 minutes; [] on any error.
 */
export async function taskReport(templateName: string, days = 7): Promise<TaskReportRow[]> {
  const key = tenantKey('tplreport:' + String(templateName || '').toLowerCase());
  const hit = reportCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.rows;
  const rows: TaskReportRow[] = [];
  try {
    const cfg = await chatCfg();
    if (!cfg.apiKey) return [];
    const templateId = await templateIdFor(cfg, templateName);
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const qs = (page: number) => `?end_date=${day(new Date(Date.now() + 86400_000))}&start_date=${day(new Date(Date.now() - days * 86400_000))}&task_name=whatsapp_push_notification&template_id=${encodeURIComponent(templateId)}&page=${page}&gap=200&search=`;
    for (let page = 1; page <= 5; page++) {
      const res = await fetchWithTimeout(joinUrl(cfg.baseUrl, '/service/v1/record') + qs(page), { method: 'GET', headers: apiKeyHeaders(cfg) });
      if (!res.ok) break;
      const parsed = safeJsonParse<any>(await res.text(), null);
      const records = Array.isArray(parsed?.records) ? parsed.records : [];
      for (const r of records) {
        const createdOn = str(r?.created_on);
        rows.push({
          wamid: str(r?.response?.messages?.[0]?.id),
          phoneLast10: str(r?.number).replace(/\D/g, '').slice(-10),
          sentStatus: str(r?.sent_status).toLowerCase(),
          delivered: r?.delivered_status === true,
          read: r?.read_status === true,
          failureMsg: truncate(str(r?.failure_msg || r?.response?.failure_msg), 300),
          at: createdOn ? new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(createdOn) ? createdOn : createdOn + 'Z') : null,
        });
      }
      if (!records.length || page >= Number(parsed?.total_page || 1)) break;
    }
  } catch {
    /* the report is best-effort: webhooks and the no-receipt flag still stand */
  }
  reportCache.set(key, { at: Date.now(), rows });
  return rows;
}

export async function templateSampleUrl(name: string): Promise<string> {
  const key = tenantKey('tplsample:' + String(name || '').toLowerCase());
  const hit = sampleUrlCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.url;
  let url = '';
  try {
    const t = (await templateDetails()).find((x) => x.name.toLowerCase() === String(name || '').toLowerCase());
    if (t && t.header !== 'none' && /^https:\/\//i.test(t.sampleUrl)) url = t.sampleUrl;
  } catch {
    /* no sample available */
  }
  sampleUrlCache.set(key, { url, at: Date.now() });
  return url;
}

/** Languages offered when creating a template (code → label). Chat360 lists 66; these are the common Indian ones. */
export const TEMPLATE_LANGUAGES: Array<{ code: string; label: string }> = [
  { code: 'en', label: 'English' }, { code: 'en_US', label: 'English (US)' }, { code: 'hi', label: 'Hindi' }, { code: 'te', label: 'Telugu' }, { code: 'ta', label: 'Tamil' },
  { code: 'kn', label: 'Kannada' }, { code: 'ml', label: 'Malayalam' }, { code: 'mr', label: 'Marathi' }, { code: 'gu', label: 'Gujarati' }, { code: 'bn', label: 'Bengali' }, { code: 'pa', label: 'Punjabi' }, { code: 'ur', label: 'Urdu' },
];
const TEMPLATE_CATEGORIES = ['MARKETING', 'UTILITY', 'AUTHENTICATION'];

/**
 * Create a WhatsApp template DRAFT in Chat360 (POST /api/whatsappbot/template_draft). A text template only for now —
 * the draft is saved in Chat360 (approval_status "3"); the business submits it for Meta approval from Chat360, after
 * which it appears in the CRM template list. Needs the signed-in login.
 */
export async function createTemplateDraft(d: any, ctx: Ctx): Promise<{ title: string; status: 'draft'; templateHash: string }> {
  const cfg = await chatCfg();
  if (!cfg.loginEmail || !cfg.loginPassword) throw fail('NOT_CONFIGURED', 'Save the Chat360 login (e-mail + password) under Settings → Integrations → Chat360 to create templates.');
  if (!cfg.businessNumber) cfg.businessNumber = await learnBusinessNumber();
  if (!cfg.businessNumber) throw fail('NOT_CONFIGURED', 'Add your business WhatsApp number under Settings → Integrations → Chat360 first.');
  // WhatsApp template names are lowercase letters, numbers and underscores: turn anything else into an underscore
  const title = String(d?.name || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 512);
  if (!title) throw fail('VALIDATION', 'Enter a template name (letters, numbers and underscores), e.g. welcome_message.');
  const category = String(d?.category || '').toUpperCase();
  if (!TEMPLATE_CATEGORIES.includes(category)) throw fail('VALIDATION', 'Choose a category: Marketing, Utility or Authentication.');
  const code = String(d?.language || 'en').trim() || 'en';
  const text = String(d?.text || '').trim();
  if (!text) throw fail('VALIDATION', 'Enter the template text. Use {{1}}, {{2}} for values you fill in when sending.');
  if (text.length > 1024) throw fail('VALIDATION', 'The template text is up to 1024 characters.');
  const footer = truncate(String(d?.footer || '').trim(), 60);
  const body = {
    extra: { button: false, button_list: [], button_type: 'hybrid', is_call_request: false },
    temp_header: { text: '' }, business_number: cfg.businessNumber,
    template_category: category, template_code: code, template_text: text, template_type: 'text', title,
    custom_category: truncate(String(d?.customCategory || '').trim(), 60),
    media_example: { url: '' }, media_id: '', allow_category_change: true,
    carousel: [], url_tracking: false, params: {}, button_params: {}, footer: { text: footer }, carousel_params: [],
  };
  let res: Response;
  try {
    res = await fetchWithTimeout(joinUrl(cfg.baseUrl, '/api/whatsappbot/template_draft'), { method: 'POST', headers: { ...bearerHeaders(await accessToken(cfg)), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.status === 401) res = await fetchWithTimeout(joinUrl(cfg.baseUrl, '/api/whatsappbot/template_draft'), { method: 'POST', headers: { ...bearerHeaders(await accessToken(cfg, true)), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e: any) {
    throw upstream('Could not reach Chat360 to create the template: ' + (e?.name === 'AbortError' ? 'timed out' : e?.message || e));
  }
  const out = safeJsonParse<any>(await res.text(), {}) || {};
  if (res.status < 200 || res.status >= 300) {
    await logError('chat360.createTemplate', 'UPSTREAM_' + res.status, truncate(JSON.stringify(out), 300), '', ctx.user?.email || '');
    const why = str(out?.detail || out?.message || out?.error);
    throw fail(res.status === 409 || /exist/i.test(why) ? 'CONFLICT' : 'SERVER', why ? `Chat360: ${why}` : `Chat360 did not accept the template (HTTP ${res.status}).`);
  }
  await auditLog(ctx, 'WhatsApp Template Draft Created', 'Settings', title, `${category} · ${code}`);
  return { title, status: 'draft', templateHash: str(out?.template_hash) };
}

/** The company's Chat360 wallet balance (GET /api/credits/<accountId>, field `credit`), or null when it can't be read. */
export async function chat360Balance(): Promise<{ credit: number; currency: string } | null> {
  const cfg = await chatCfg();
  if (!cfg.loginEmail || !cfg.loginPassword) return null; // the balance endpoint needs the signed-in login
  try {
    const admin = jwtUserId(await accessToken(cfg));
    if (!admin) return null;
    const body = await chat360Get(cfg, `/api/credits/${encodeURIComponent(admin)}`);
    const credit = Number(body?.credit);
    if (!isFinite(credit)) return null;
    return { credit: Math.round(credit * 100) / 100, currency: str(body?.currency) || 'INR' };
  } catch {
    return null;
  }
}

/**
 * Template variables: Chat360 names them (`{"first_name": "Meera"}`). `name=value` entries keep their name;
 * plain entries are numbered 1, 2, 3… in order.
 */
export function templateParamData(params: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  let nth = 0;
  for (const p of params) {
    // a Chat360 param name may contain spaces, and for a numbered template ({{1}}, {{2}}) its keys are the sample
    // texts WITH their angle brackets (e.g. "<Customer Name>=Ramesh"); anything without a name is positional,
    // numbered by its place among the positional values (a named entry like link= must not shift the numbering)
    const m = /^\s*(<?[A-Za-z_][A-Za-z0-9_ ]{0,78}>?)=(.*)$/s.exec(p);
    if (m) out[m[1].trim()] = m[2].trim();
    else out[String(++nth)] = p;
  }
  return out;
}

const templateVarsCache = new Map<string, { vars: string[]; at: number }>();

/** The template's variable names, in body order (from the dashboard's template text; [] when unknown or unnamed). */
export async function templateVariables(name: string): Promise<string[]> {
  const key = tenantKey('tplvars:' + String(name || '').toLowerCase());
  const hit = templateVarsCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.vars;
  const vars: string[] = [];
  try {
    const t = (await templateDetails()).find((x) => x.name.toLowerCase() === String(name || '').toLowerCase());
    const seen = new Set<string>();
    for (const m of str(t?.body).matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
      if (!seen.has(m[1])) { seen.add(m[1]); vars.push(m[1]); }
    }
  } catch { /* body not readable: leave the params as given */ }
  templateVarsCache.set(key, { vars, at: Date.now() });
  return vars;
}

const templateBodyCache = new Map<string, { body: string; at: number }>();

/** The template's body text from the dashboard list, cached 10 minutes ('' when unknown). */
async function templateBody(name: string): Promise<string> {
  const key = tenantKey('tplbody:' + String(name || '').toLowerCase());
  const hit = templateBodyCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.body;
  let body = '';
  try {
    body = str((await templateDetails()).find((t) => t.name.toLowerCase() === String(name || '').toLowerCase())?.body);
  } catch { /* body not readable */ }
  if (!body) {
    // a company on its own Meta number keeps its templates locally, not in Chat360
    try {
      body = str((await (await import('./whatsappDirect')).directTemplateInfo(name))?.body);
    } catch { /* direct not connected */ }
  }
  templateBodyCache.set(key, { body, at: Date.now() });
  return body;
}

/**
 * What the customer actually sees — for the CRM's chat thread: the template's body with the values filled in,
 * instead of the raw "[Template: x] key=value | …" send line. Falls back to the plain values when the body is
 * not readable.
 */
export async function templateMessageText(name: string, data: Record<string, string>, rawParams: string[] = []): Promise<string> {
  // the values in the order they were given (JS hoists numeric keys in `data`, so the object's order can lie)
  const ordered = rawParams
    .map((p) => { const m = /^\s*(<?[A-Za-z_][A-Za-z0-9_ ]{0,78}>?)=(.*)$/s.exec(p); return m ? ([m[1].trim(), m[2].trim()] as const) : (['', p] as const); })
    .filter(([k]) => k.toLowerCase() !== 'link')
    .map(([, v]) => v);
  if (!ordered.length && !Object.keys(data).some((k) => k.toLowerCase() !== 'link')) return `[Template: ${name}]`; // nothing to fill: no lookup
  const body = await templateBody(name);
  if (body) {
    const filled = body.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (all, raw) => {
      const k = String(raw).trim();
      const named = data[k] ?? data[`<${k}>`];
      if (named !== undefined) return named;
      if (/^\d+$/.test(k)) return data[k] ?? ordered[Number(k) - 1] ?? all; // numbered slots take the values in order
      return all;
    });
    return truncate(filled, 1500);
  }
  return `[Template: ${name}]${ordered.length ? ' ' + ordered.join(' · ') : ''}`;
}

/**
 * Sends from before the filled-body change stored the raw send line ("[Template: x] key=value | …"). Fill those
 * when their thread is read, and keep the healed text, so each message is healed once.
 */
const LEGACY_TEMPLATE_TEXT = /^\[Template: ([\w.-]{1,100})\] (.+)$/s;
async function healLegacyTemplateTexts(rows: any[]): Promise<void> {
  for (const r of rows) {
    if (str(r.direction) !== 'Outbound' || str(r.messageType) !== 'template') continue;
    const m = LEGACY_TEMPLATE_TEXT.exec(str(r.text));
    if (!m) continue;
    const params = m[2].split(' | ');
    // "name=value | …" lines carry their names; bare values are the raw positional send line (whatsappDirect),
    // EXCEPT "v1 · v2": that is the filled-text fallback, whose positions are unknowable — leave it
    if (!params.some((p) => p.includes('=')) && params.some((p) => p.includes(' · '))) continue;
    const data = templateParamData(params);
    let filled = '';
    try {
      filled = await templateMessageText(m[1], data, params);
    } catch {
      return; // Chat360 unreachable: keep the stored lines, try again on the next open
    }
    if (!filled || filled.startsWith('[Template:')) continue; // body not readable for this template
    if (/\{\{/.test(filled)) continue; // a named-variable body the positional values can't fill: leave it
    const link = !str(r.mediaUrl) && /^https?:\/\//i.test(str(data.link)) ? str(data.link) : ''; // the header image the customer saw
    r.text = filled;
    if (link) r.mediaUrl = link;
    await (await msgs()).updateOne({ _id: r._id, text: m[0] }, { $set: { text: filled, ...(link ? { mediaUrl: link } : {}) } }).catch(() => undefined);
  }
}

/**
 * Chat360's task API fills NAMED variables; a numbered key it does not know is ignored and the template's sample
 * text goes out instead ("Dear <Customer Name>" to a real lead). So plain positional values are mapped onto the
 * template's own variable names, first value → first variable. Named entries, and templates whose variables are
 * themselves numbers, pass through untouched.
 */
export async function withTemplateVarNames(templateName: string, data: Record<string, string>): Promise<Record<string, string>> {
  const positional = Object.keys(data).filter((k) => /^\d+$/.test(k));
  if (!positional.length) return data;
  const vars = (await templateVariables(templateName)).filter((v) => !/^\d+$/.test(v));
  if (!vars.length) return data;
  const out = { ...data };
  for (const k of positional) {
    const v = vars[Number(k) - 1];
    if (v && out[v] === undefined) { out[v] = out[k]; delete out[k]; }
  }
  return out;
}

/** Chat360 sometimes answers 200 with an error in the body. */
function bodyError(parsed: any): string {
  if (!parsed || typeof parsed !== 'object') return '';
  const task = taskSendError(parsed);
  if (task) return task;
  if (parsed.success === false || parsed.status === false || /^(error|fail(ed|ure)?)$/i.test(str(parsed.status))) {
    return str(parsed.message || parsed.detail || parsed.error || 'Chat360 reported an error');
  }
  return parsed.error && typeof parsed.error === 'string' ? parsed.error : '';
}

/**
 * Chat360's task API (/service/v1/task) answers with a per-recipient result:
 * `{ msg, response: { response_result: [ { "<number>": { "sent status": "failed", msg: <reason>, ... } } ] } }`.
 * Pull the real per-recipient reason out, so the error is Meta's actual message, not a truncated blob of JSON.
 */
function taskSendError(parsed: any): string {
  const results = parsed?.response?.response_result;
  const top = str(parsed?.msg ?? parsed?.message);
  if (Array.isArray(results)) {
    for (const row of results) {
      if (!row || typeof row !== 'object') continue;
      for (const v of Object.values(row)) {
        if (!v || typeof v !== 'object') continue;
        const o = v as Record<string, unknown>;
        // a fresh send is "sent" but not yet "delivered" — delivered:false alone is NOT a failure
        const sentStatus = str(o['sent status'] ?? o['sent_status'] ?? o.status);
        if (/success|^sent$/i.test(sentStatus)) continue;
        const failed = /fail/i.test(sentStatus) || (!sentStatus && (o['delivered status'] === false || str(o.message_id).toLowerCase() === 'null'));
        if (!failed) continue;
        // a value may itself be an object (e.g. failed_reason: { error: {...} }) — show its JSON, never "[object Object]"
        const valStr = (val: unknown) => (val && typeof val === 'object' ? truncate(JSON.stringify(val), 300) : str(val));
        let why = '';
        for (const k of ['failed_reason', 'msg', 'message', 'error', 'reason', 'error_message', 'failure_reason', 'errors']) {
          if (k in o && (typeof o[k] === 'object' ? !!o[k] : !!str(o[k]))) { why = valStr(o[k]); break; }
        }
        if (!why) {
          // no named reason field — surface whatever extra fields the result carries, so the cause is still visible
          why = Object.entries(o).filter(([k, val]) => !/^(sent[ _]?status|delivered[ _]?status|message_id|msg_deduction_on)$/i.test(k) && (typeof val === 'object' ? !!val : !!str(val))).map(([k, val]) => `${k}: ${valStr(val)}`).join(', ');
        }
        return why ? (top && top.toLowerCase() !== why.toLowerCase() ? `${top} — ${why}` : why) : top;
      }
    }
  }
  return '';
}

async function fetchWithTimeout(url: string, init: RequestInit, ms = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal, redirect: 'manual' });
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------ serialization ----------------------------- */

const msgs = () => col<any>(CFG.COLL.CHAT_MESSAGES);
const contactsCol = () => col<any>(CFG.COLL.CHAT_CONTACTS);

function serializeMsg(r: any) {
  return {
    id: str(r._id), eventId: str(r.eventId), direction: (str(r.direction) || 'Inbound') as 'Inbound' | 'Outbound', phone: str(r.phone),
    contactName: str(r.contactName), leadId: str(r.leadId), messageType: str(r.messageType),
    text: str(r.text) === UNREAD_TEXT ? textFromRaw(r.raw) || UNREAD_TEXT : str(r.text),
    mediaUrl: str(r.mediaUrl), status: str(r.status), timestamp: toIso(r.timestamp), agent: str(r.agent),
    ...(r.error ? { error: str(r.error) } : {}),
  };
}

function serializeContact(r: any) {
  return {
    phone: str(r.phone), contactName: str(r.contactName), leadId: str(r.leadId), lastMessageAt: toIso(r.lastMessageAt),
    lastMessage: str(r.lastMessage), unreadCount: num(r.unreadCount), assignedRM: str(r.assignedRM), status: str(r.status),
  };
}

/* --------------------------------- reads --------------------------------- */

/**
 * Leads saved as "WhatsApp +91…" (or as their number) before the customer's name was known: take the WhatsApp name
 * from their saved messages. Runs at most once a day per company (when the WhatsApp screen is opened).
 */
export async function fixPlaceholderNames(force = false): Promise<number> {
  if (!force) {
    try {
      await (await col<any>(CFG.COLL.META)).insertOne({ _id: `once:wanames:${new Date().toISOString().slice(0, 10)}`, at: new Date() });
    } catch {
      return 0; // already done today
    }
  }
  const leads = await (await col<any>(CFG.COLL.LEADS))
    .find({ $or: [{ name: { $regex: '^\\s*whats ?app\\b', $options: 'i' } }, { name: { $regex: '^[+\\d\\s()-]{6,}$' } }, { name: '' }], phoneLast10: { $nin: ['', null] }, stage: { $ne: CFG.STAGES.DELETED } }, { projection: { _id: 1, name: 1, phone: 1, phoneLast10: 1 } })
    .limit(1000)
    .toArray();
  let fixed = 0;
  for (const l of leads) {
    const rows = await (await msgs()).find({ phoneLast10: l.phoneLast10, direction: 'Inbound' }).sort({ timestamp: -1 }).limit(20).project({ raw: 1 }).toArray();
    let name = '';
    for (const r of rows) {
      try {
        name = extractName(JSON.parse(String(r.raw || '')));
      } catch {
        name = '';
      }
      if (name) break;
    }
    if (!name) {
      // the answer to the chatbot's name question: the second message, within 15 minutes of the first
      const firstTwo = await (await msgs()).find({ phoneLast10: l.phoneLast10, direction: 'Inbound' }).sort({ timestamp: 1, createdAt: 1, _id: 1 }).limit(2).project({ text: 1, timestamp: 1 }).toArray();
      if (firstTwo.length === 2 && new Date(firstTwo[1].timestamp).getTime() - new Date(firstTwo[0].timestamp).getTime() <= 15 * 60_000) name = nameFromReply(String(firstTwo[1].text || ''));
    }
    if (!name || !isPlaceholderName(l.name, l.phone)) continue;
    try {
      await updateLead(String(l._id), { [L.NAME]: name }, chat360Ctx());
      await (await contactsCol()).updateOne({ phoneLast10: l.phoneLast10 }, { $set: { contactName: name } });
      fixed++;
    } catch (e: any) {
      await logError('chat360.fixNames', e?.code || 'INTERNAL', e?.message, e?.stack, '', { leadId: l._id });
    }
  }
  if (fixed) await bumpVersion();
  return fixed;
}

export async function contacts(): Promise<any[]> {
  await fixPlaceholderNames().catch(() => 0);
  const rows = await (await contactsCol()).find({}).sort({ lastMessageAt: -1 }).limit(5000).toArray();
  return rows.map(serializeContact).filter((c) => c.phone);
}

export async function messages(phone: string): Promise<any[]> {
  const key = last10(phone);
  if (!key) return [];
  // newest 2000, returned oldest → newest. createdAt (insertion/arrival order) breaks ties when several
  // messages share the same timestamp — Chat360 stamps only to the minute, so same-minute bursts would
  // otherwise come back in an undefined order and appear shuffled in the thread.
  const rows = await (await msgs()).find({ phoneLast10: key }).sort({ timestamp: -1, createdAt: -1, _id: -1 }).limit(2000).toArray();
  await healLegacyTemplateTexts(rows).catch(() => undefined);
  return rows.reverse().map(serializeMsg);
}

/* --------------------------------- contacts -------------------------------- */

/** Upsert the contact for a phone; `inc` adds to counters atomically. Returns the contact after the write. */
export async function upsertContact(phone: string, patch: Record<string, any>, inc?: Record<string, number>) {
  const key = last10(phone);
  if (!key) throw fail('VALIDATION', 'A valid phone number is required');
  const c = await contactsCol();
  const $set = { ...patch, updatedAt: new Date() };
  const $setOnInsert: Record<string, any> = { phone: e164(phone), status: 'Open', unreadCount: 0, createdAt: new Date() };
  for (const k of [...Object.keys($set), ...Object.keys(inc || {})]) delete $setOnInsert[k];
  const update: any = { $set, $setOnInsert };
  if (inc) update.$inc = inc;
  for (let attempt = 0; ; attempt++) {
    try {
      return await c.findOneAndUpdate({ phoneLast10: key }, update, { upsert: true, returnDocument: 'after' });
    } catch (e: any) {
      if (e?.code === 11000 && attempt === 0) continue; // concurrent upsert of a new contact — retry as an update
      throw e;
    }
  }
}

export async function markRead(phone: string): Promise<void> {
  if (!last10(phone)) throw fail('VALIDATION', 'phone is required');
  await upsertContact(phone, { unreadCount: 0 });
}

export async function mapContact(phone: string, leadId: string, ctx: Ctx): Promise<void> {
  const key = last10(phone);
  if (!key || key.length < 10) throw fail('VALIDATION', 'A valid phone number is required');
  if (!leadId) throw fail('VALIDATION', 'leadId is required');
  const lead = await getLead(String(leadId));
  if (!lead) throw fail('NOT_FOUND', 'Lead not found');
  await upsertContact(phone, { leadId: String(leadId), contactName: lead[L.NAME] || '', assignedRM: lead[L.RM] || '' });
  // back-fill the lead id on earlier messages
  await (await msgs()).updateMany({ phoneLast10: key, $or: [{ leadId: '' }, { leadId: { $exists: false } }, { leadId: null }] }, { $set: { leadId: String(leadId) } });
  await addTimeline(String(leadId), 'chat_linked', 'WhatsApp contact linked', e164(phone), ctx.user?.name, 'Chat', phone);
  await auditLog(ctx, 'Chat Contact Mapped', 'Chat', phone, String(leadId));
  await bumpVersion();
}

/* ------------------------------ lead resolution ----------------------------- */

/** Per-phone in-process lock: parallel webhook deliveries for one customer must not double-create a lead. */
const phoneLocks = new Map<string, Promise<unknown>>();
export async function withPhoneLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = phoneLocks.get(tenantKey(key)) || Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  phoneLocks.set(tenantKey(key), tail);
  try {
    return await run;
  } finally {
    if (phoneLocks.get(tenantKey(key)) === tail) phoneLocks.delete(tenantKey(key));
  }
}

const chat360Ctx = (): Ctx => ({ ...SYSTEM_CTX, user: { ...SYSTEM_CTX.user!, name: 'Chat360' }, action: 'chat360.webhook' });

async function resolveLead(phone: string, contactName: string, cfg: ChatCfg): Promise<UiLead | null> {
  return withPhoneLock(last10(phone), async () => {
    const existing = await findLeadByPhone(phone);
    if (existing) return existing;
    if (!cfg.autoCreate) return null;
    const obj: UiLead = {
      [L.NAME]: contactName || 'WhatsApp ' + e164(phone),
      [L.PHONE]: '+' + e164(phone),
      [L.STAGE]: CFG.STAGES.NEW,
      [L.SOURCE]: cfg.defaultSource,
      [L.RM]: cfg.defaultRM,
      [L.BROCHURE]: 'No',
    };
    try {
      const res = await addLead(obj, chat360Ctx(), { returnExisting: true, actor: 'Chat360', eventSource: 'chat360' });
      return res.lead;
    } catch (e: any) {
      // A concurrent request (or another instance) may have created it — use that one.
      const again = await findLeadByPhone(phone);
      if (again) return again;
      throw e;
    }
  });
}

/* ---------------------------- payload extraction ---------------------------- */

export function deepFind(obj: any, keys: string[], depth = 0): any {
  if (!obj || typeof obj !== 'object' || depth > 6) return undefined;
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v && typeof v === 'object') {
      const found = deepFind(v, keys, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

const MEDIA_LABEL: Record<string, string> = { image: '📷 Photo', video: '🎥 Video', audio: '🎤 Voice note', voice: '🎤 Voice note', document: '📄 Document', sticker: 'Sticker', file: '📄 Document' };

/**
 * A chatbot "offer" message — one that asks a question and presents choices (Chat360 MULTI_CHOICE, or a WhatsApp
 * interactive button / list the business sent). Returns the question (preferred) or, if there is none, the offered
 * options, so the message is never lost. '' when the payload is not such a message.
 */
function extractOffer(wr: any): string {
  if (!wr || typeof wr !== 'object') return '';
  const sections = deepFind(wr, ['sections']);
  let question = '';
  const qt = deepFind(wr, ['questionText']);
  if (typeof qt === 'string' && qt.trim()) question = chat360Text(qt);
  if (!question && Array.isArray(sections)) {
    const st = sections.map((s: any) => (s && typeof s.title === 'string' ? s.title.trim() : '')).find(Boolean);
    if (st) question = chat360Text(st);
  }
  if (!question) {
    const b = deepFind(wr, ['body']);
    if (typeof b === 'string' && b.trim()) question = b.trim();
    else if (b && typeof b === 'object' && typeof b.text === 'string' && b.text.trim()) question = b.text.trim();
  }
  const opts: string[] = [];
  const pushOpt = (it: any) => {
    const t = it && typeof it === 'object' ? (it.reply?.title ?? it.title ?? it.text ?? it.label) : it;
    if (typeof t === 'string' && t.trim()) opts.push(t.trim());
  };
  const btns = deepFind(wr, ['buttons', 'quick_replies']);
  if (Array.isArray(btns)) btns.forEach(pushOpt);
  if (Array.isArray(sections)) for (const s of sections) if (Array.isArray(s?.rows)) s.rows.forEach(pushOpt);
  if (question) return question;
  if (opts.length) return 'Options: ' + [...new Set(opts)].join(' / ');
  return '';
}

export function extractText(p: any): string {
  if (!p || typeof p !== 'object') return '';
  const wr = p.wab_response || p.message || p.data || p;
  // some providers send the bot/agent text as a plain string in `message`
  if (typeof wr === 'string' && wr.trim()) return wr.trim();
  // A chatbot message that asks a question and offers choices (Chat360 MULTI_CHOICE / WhatsApp button or list). The
  // question is in `questionText` (or a list section's title), the options in the button / list-row labels — the text
  // is NOT in `message`/`text`. Handle this first: the generic lookups below would grab the first button's label.
  const offered = extractOffer(wr);
  if (offered) return offered;
  const candidates = [deepFind(wr, ['body']), deepFind(wr, ['text']), deepFind(wr, ['caption']), deepFind(p, ['message_text', 'msg', 'content', 'user_reply', 'button_text', 'selected_option'])];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
    if (c && typeof c === 'object' && typeof c.body === 'string' && c.body.trim()) return c.body.trim();
  }
  // a tap on a button / list option the bot offered
  const reply = deepFind(wr, ['button_reply', 'list_reply']);
  if (reply && typeof reply === 'object' && (reply.title || reply.description)) return [reply.title, reply.description].filter(Boolean).map(String).join(' — ').trim();
  // a WhatsApp Flow form: its answers
  const flow = deepFind(wr, ['nfm_reply']);
  if (flow && typeof flow === 'object') {
    try {
      const ans = typeof flow.response_json === 'string' ? JSON.parse(flow.response_json) : flow.response_json || {};
      const lines = Object.entries(ans).filter(([k, v]) => k !== 'flow_token' && v !== '' && v != null).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${Array.isArray(v) ? v.join(', ') : String(v)}`);
      if (lines.length) return lines.join('\n');
    } catch {
      /* not JSON */
    }
  }
  const loc = deepFind(wr, ['location']);
  if (loc && typeof loc === 'object' && (loc.latitude || loc.name || loc.address)) {
    return `📍 ${[loc.name, loc.address].filter(Boolean).join(', ') || 'Location'}${loc.latitude ? ` (${loc.latitude}, ${loc.longitude})` : ''}`;
  }
  const contact = deepFind(wr, ['contacts']);
  if (Array.isArray(contact) && contact[0]) {
    const c = contact[0];
    const ph = Array.isArray(c.phones) && c.phones[0] ? c.phones[0].phone || c.phones[0].wa_id || '' : '';
    return `👤 Contact: ${[c.name?.formatted_name || c.name?.first_name, ph].filter(Boolean).join(' ')}`.trim();
  }
  const reaction = deepFind(wr, ['reaction']);
  if (reaction && typeof reaction === 'object' && reaction.emoji) return `Reacted ${reaction.emoji}`;
  const type = String(deepFind(wr, ['type']) || p.msg_type || '').toLowerCase();
  if (MEDIA_LABEL[type]) {
    const fname = deepFind(wr, ['filename']);
    return type === 'document' && typeof fname === 'string' && fname ? `📄 ${fname}` : MEDIA_LABEL[type];
  }
  const title = deepFind(wr, ['title']);
  return typeof title === 'string' ? title.trim() : '';
}

const UNREAD_TEXT = '[Message]';

/** A message stored before its kind could be read: read it again from the saved Chat360 payload. */
function textFromRaw(raw: unknown): string {
  const s = String(raw || '');
  if (!s) return '';
  try {
    return extractText(JSON.parse(s));
  } catch {
    // cut-off payload: the chosen option's title is usually still there
    const m = /"(?:button_reply|list_reply)"\s*:\s*\{[^}]*?"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(s) || /"(?:body|caption)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(s);
    if (!m) return '';
    try {
      return String(JSON.parse(`"${m[1]}"`)).trim();
    } catch {
      return m[1];
    }
  }
}

function extractPhone(p: any, inbound: boolean): string {
  const keys = inbound
    ? ['sender_num', 'from', 'user_num', 'customer_num', 'wa_id', 'mobile', 'phone', 'receiver_num']
    : ['receiver_num', 'to', 'user_num', 'customer_num', 'wa_id', 'mobile', 'phone'];
  const v = deepFind(p, keys);
  const d = digits(v === undefined || typeof v === 'object' ? '' : String(v));
  return d.length >= 10 && d.length <= 15 ? d : '';
}

/**
 * Find the company's WhatsApp number in the incoming messages already stored (their raw Chat360 payload),
 * save it to Settings and return it; '' when none shows it.
 */
async function learnBusinessNumber(): Promise<string> {
  const rows = await (await msgs()).find({ direction: 'Inbound', raw: { $type: 'string', $ne: '' } }).sort({ timestamp: -1 }).limit(25).project({ raw: 1, phone: 1 }).toArray();
  for (const r of rows) {
    const m = /"(?:receiver_num|client_number|business_number|display_phone_number)"\s*:\s*"?\+?(\d{10,15})/.exec(String(r.raw));
    if (m && last10(m[1]) !== last10(r.phone)) {
      const own = e164(m[1]);
      await settingSet('chat360BusinessNumber', own, 'Chat360 messages');
      return own;
    }
  }
  return '';
}

/** On an incoming message Chat360's `receiver_num` is the company's WhatsApp number (never the customer's). */
export function businessNumberFrom(p: any, customer: string): string {
  const v = deepFind(p, ['receiver_num', 'client_number', 'business_number', 'display_phone_number']);
  const d = digits(v === undefined || typeof v === 'object' ? '' : String(v));
  return d.length >= 10 && d.length <= 15 && last10(d) !== last10(customer) ? e164(d) : '';
}

/**
 * The customer's WhatsApp name: Chat360's own fields first, then WhatsApp's contact profile
 * (wab_response.contacts[0].profile.name). A loose "name" deep inside the payload (a location, a template, a
 * button) is never taken for the customer's name.
 */
export function extractName(p: any): string {
  if (!p || typeof p !== 'object') return '';
  const pick = (v: unknown) => (typeof v === 'string' ? v.trim() : v && typeof v === 'object' && typeof (v as any).name === 'string' ? String((v as any).name).trim() : '');
  const wr = p.wab_response || p.data || p.message || {};
  const contact = Array.isArray(wr?.contacts) ? wr.contacts[0] : Array.isArray(p.contacts) ? p.contacts[0] : null;
  const candidates = [
    deepFind(p, ['profile_name', 'contact_name', 'customer_name', 'sender_name', 'user_name', 'wa_name', 'push_name']),
    // on Chat360's message_received the customer is the "receiver" (receiver_num / receiver_name)
    p.receiver_name,
    contact?.profile?.name, contact?.name?.formatted_name,
    p.name, p.user?.name, p.customer?.name, p.contact?.name,
  ];
  for (const c of candidates) {
    const n = pick(c);
    // not a number or an id dressed as a name, and at least one letter ("😊" is not a name)
    if (n && !/^[+\d\s()-]{6,}$/.test(n) && /\p{L}/u.test(n)) return truncate(n, 120);
  }
  return '';
}

const NOT_A_NAME = /^(hi+|hii+|hello+|hey+|hlo|helo|ok(ay)?|k|yes|yeah|yup|no|nope|thanks?|thank you|thx|ty|good (morning|afternoon|evening|night)|gm|namaste|namaskar|info|details?|price|prices|cost|brochure|location|address|site visit|visit|call( me)?|interested|not interested|sure|done|start|menu|help|stop|test message)$/i;

/** A reply that reads as a person's name ("testing" → "Testing", "ravi kumar" → "Ravi Kumar"); '' when it does not. */
export function nameFromReply(text: string): string {
  const t = String(text || '').trim().replace(/\s+/g, ' ').replace(/[.!]+$/, '');
  if (t.length < 2 || t.length > 40 || NOT_A_NAME.test(t)) return '';
  const words = t.split(' ');
  if (words.length > 4 || !words.every((w) => /^[\p{L}][\p{L}.'-]*$/u.test(w))) return '';
  return words.map((w) => (w === w.toLowerCase() || w === w.toUpperCase() ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w)).join(' ');
}

/** A lead name the CRM made up because WhatsApp gave none ("WhatsApp +91…", the number itself, or empty). */
export function isPlaceholderName(name: unknown, phone = ''): boolean {
  const n = String(name || '').trim();
  return !n || /^whats ?app\b/i.test(n) || /^[+\d\s()-]{6,}$/.test(n) || (!!phone && last10(n) === last10(phone));
}

function extractMedia(p: any): string {
  const v = deepFind(p, ['media_url', 'url', 'link', 'file_url']);
  return typeof v === 'string' && /^https?:\/\//.test(v) ? truncate(v, 2000) : '';
}

/* --------------------------------- records --------------------------------- */

interface RecordIn {
  id?: string; eventId?: string; dedupeKey?: string; direction: 'Inbound' | 'Outbound'; phone: string; contactName?: string; leadId?: string;
  text?: string; mediaUrl?: string; status?: string; agent?: string; type?: string; raw?: unknown; ts?: unknown;
  /** Fields only another way of sending needs. */
  extra?: Record<string, unknown>;
}

/** Insert a message. Returns null when `dedupeKey` (or the provider id) was already stored — i.e. a retry. */
export async function record(m: RecordIn) {
  const doc: Record<string, any> = {
    _id: m.id || shortId('MSG'),
    eventId: m.eventId || '',
    direction: m.direction,
    phone: e164(m.phone),
    phoneLast10: last10(m.phone),
    contactName: m.contactName || '',
    leadId: m.leadId || '',
    messageType: truncate(String(m.type || 'text'), 60),
    text: truncate(m.text || '', 4000),
    mediaUrl: m.mediaUrl || '',
    status: m.status || '',
    timestamp: parseDate(m.ts) || new Date(),
    agent: m.agent || '',
    raw: m.raw ? truncate(JSON.stringify(m.raw), RAW_MAX) : '',
    createdAt: new Date(),
    ...(m.extra || {}),
  };
  if (m.dedupeKey) doc.dedupeKey = m.dedupeKey;
  try {
    await (await msgs()).insertOne(doc);
  } catch (e: any) {
    if (e?.code === 11000) return null;
    throw e;
  }
  return serializeMsg(doc);
}

/* --------------------------------- webhook --------------------------------- */

const webhookEventsCol = () => col<any>(CFG.COLL.CHAT_WEBHOOK_EVENTS);

/** The placeholder payload Chat360 sends to test a webhook ("This is a test message!", template "template_name", number 1234567890). */
export function isChat360Sample(p: any): boolean {
  const text = extractText(p);
  const tpl = String(p?.template_name || deepFind(p, ['template_name']) || '');
  const nums = [p?.sender_num, p?.receiver_num].map((v) => digits(String(v || '')));
  return /^this is a test message!?$/i.test(text) || tpl === 'template_name' || nums.some((n) => /^(91)?1234567890$/.test(n));
}

/**
 * Keep a tally of the webhook events Chat360 sends (count, last time, the last payload's shape) so Settings can show
 * which ones arrive — e.g. whether the chatbot's and agents' messages are being sent to the CRM at all.
 */
export async function noteWebhookEvent(type: string, payload: any) {
  const shape = (o: any, depth = 0): any =>
    !o || typeof o !== 'object' || depth > 2 ? typeof o : Array.isArray(o) ? [o.length ? shape(o[0], depth + 1) : 'empty'] : Object.fromEntries(Object.keys(o).slice(0, 25).map((k) => [k, shape(o[k], depth + 1)]));
  await (await webhookEventsCol()).updateOne(
    { _id: truncate(type || '(no event type)', 80) },
    { $inc: { count: 1 }, $set: { lastAt: new Date(), lastShape: truncate(JSON.stringify(shape(payload)), 1500), lastPayload: truncate(JSON.stringify(payload), 30_000) }, $setOnInsert: { firstAt: new Date() } },
    { upsert: true },
  );
}

/** The webhook events seen so far, newest first, each with its last payload (Settings › Integrations › Chat360, for setting up). */
export async function webhookStats(): Promise<Array<{ event: string; count: number; firstAt: string; lastAt: string; shape: string; payload: string }>> {
  const rows = await (await webhookEventsCol()).find({}).sort({ lastAt: -1 }).limit(50).toArray();
  return rows.map((r) => ({ event: String(r._id), count: num(r.count), firstAt: toIso(r.firstAt), lastAt: toIso(r.lastAt), shape: str(r.lastShape), payload: str(r.lastPayload) }));
}

/**
 * A message sent from Chat360 itself (console, chatbot, campaign), not from the CRM: logged as outbound (once), so
 * the whole conversation shows in the CRM.
 */
async function saveSentByChat360(payload: any, phone: string, type: string, mid: string, eventId: string, providerKey: string): Promise<'saved' | 'ignored' | 'duplicate'> {
  // a step in the Chat360 chatbot (its Webhook component) may hand over the name the customer typed
  const told = extractName(payload);
  if (told) {
    const l = await findLeadByPhone(phone).catch(() => null);
    if (l && isPlaceholderName(l[L.NAME], phone)) {
      try {
        await updateLead(l[L.ID], { [L.NAME]: told }, chat360Ctx());
        await (await contactsCol()).updateOne({ phoneLast10: last10(phone) }, { $set: { contactName: told } });
      } catch (e: any) {
        await logError('chat360.leadName', e?.code || 'INTERNAL', e?.message, e?.stack, 'webhook', { leadId: l[L.ID] });
      }
    }
  }
  const msgType = String(payload.msg_type || deepFind(payload.wab_response || payload, ['type']) || '').toLowerCase();
  // last resort: an interactive/button/list message whose text we could not read is still a real message — keep it
  // in the thread (never leave a gap) rather than dropping it.
  const text = extractText(payload) || (payload.template_name ? `Template: ${payload.template_name}` : '') || (/interactive|button|list/.test(msgType) ? '[Interactive message]' : '');
  if (!text && !extractMedia(payload)) return 'ignored';
  const rec = await record({
    id: mid || undefined, eventId, dedupeKey: providerKey || undefined, direction: 'Outbound', phone, text,
    mediaUrl: extractMedia(payload), status: 'sent', agent: /bot|flow|auto/.test(type) ? 'Chat360 Bot' : /broadcast|campaign/.test(type) ? 'Chat360 Campaign' : 'Chat360 Console',
    type: payload.msg_type || payload.template_name || 'text', raw: payload, ts: payload.created,
  });
  if (!rec) return 'duplicate';
  const lead = await findLeadByPhone(phone).catch(() => null);
  if (lead) await (await msgs()).updateOne({ _id: rec.id as any }, { $set: { leadId: lead[L.ID] || '', contactName: lead[L.NAME] || '' } });
  await upsertContact(phone, { lastMessageAt: new Date(), lastMessage: truncate(text, 200), ...(lead ? { leadId: lead[L.ID] || '' } : {}) });
  return 'saved';
}

/** Chat360's own variables in a chatbot session — everything else in `variables` is an answer to a bot question. */
const BOT_SYSTEM_VARS = /^@?(name|room_id|session|session_id|user_.*|lead_score|country_code|room_created|room_updated|end_user_time|archieve_count|first_response|last_response|followers_count|current_datetime|current_variable|profile_username|catalog_cart_details|recent_context_wamid|waba_catalog_total_price)$/i;

/** "For a friend" → the Enquired For option it means ('' when none fits). */
export function enquiredForFrom(answer: string): string {
  const a = answer.toLowerCase();
  if (/grand ?parent/.test(a)) return 'Grandparents';
  if (/parent/.test(a)) return 'Parents';
  if (/father|dad/.test(a)) return 'Father';
  if (/mother|mom|mum/.test(a)) return 'Mother';
  if (/friend/.test(a)) return 'Friend';
  if (/relative/.test(a)) return 'Relative';
  if (/family/.test(a)) return 'Family';
  if (/\b(self|myself|me|for me)\b/.test(a)) return 'Self';
  return '';
}

/**
 * Chat360 `lead_captured`: the chatbot collected the customer's details (data.variables: @name typed by the
 * customer, @user_name = WhatsApp name, @user_number, and one variable per answered question). The lead gets the
 * name (when it has only "WhatsApp +91…") and Enquired For; the chat and the lead's timeline get a summary.
 */
async function handleLeadCaptured(payload: any, cfg: ChatCfg) {
  const v: Record<string, unknown> = payload.data.variables;
  const val = (k: string) => (typeof v[k] === 'string' || typeof v[k] === 'number' ? String(v[k]).trim() : '');
  const phone = digits(val('@user_number') || extractPhone(payload, true));
  if (phone.length < 10) return { ok: true, ignored: 'no-phone' };
  const typed = val('@name');
  const name = (typed && !/^[+\d\s()-]{6,}$/.test(typed) ? typed : '') || val('@user_name');
  const answers = Object.entries(v)
    .filter(([k, x]) => !BOT_SYSTEM_VARS.test(k) && (typeof x === 'string' || typeof x === 'number') && String(x).trim())
    .map(([, x]) => truncate(String(x).trim(), 200));
  const session = str(val('@session_id') || val('@session') || payload.room_id);

  let lead: UiLead | null = null;
  try {
    lead = await resolveLead(phone, name, cfg);
  } catch (e: any) {
    await logError('chat360.resolveLead', e?.code || 'INTERNAL', e?.message, e?.stack, 'webhook', { phone: last10(phone) });
  }
  const leadId = lead ? lead[L.ID] || '' : '';
  if (lead) {
    const patch: Record<string, string> = {};
    if (name && isPlaceholderName(lead[L.NAME], phone)) patch[L.NAME] = name;
    const forWhom = answers.map(enquiredForFrom).find(Boolean);
    if (forWhom && !String(lead[L.ENQUIRED_FOR] || '').trim()) patch[L.ENQUIRED_FOR] = forWhom;
    if (Object.keys(patch).length) {
      try {
        await updateLead(leadId, patch, chat360Ctx());
        lead = { ...lead, ...patch };
      } catch (e: any) {
        await logError('chat360.leadCaptured', e?.code || 'INTERNAL', e?.message, e?.stack, 'webhook', { leadId });
      }
    }
  }
  const summary = [`🤖 Chatbot details${name ? ` — name: ${name}` : ''}`, ...answers.map((a) => `• ${a}`)].join('\n');
  const rec = await record({
    eventId: session ? `lead:${session}` : shortId('C360'), dedupeKey: session ? `lead:${session}` : undefined, direction: 'Outbound', phone,
    contactName: (lead && lead[L.NAME]) || name, leadId, text: summary, status: 'sent', agent: 'Chat360 Bot', type: 'lead_captured', raw: payload,
  });
  if (!rec) return { ok: true, duplicate: true };
  await upsertContact(phone, { contactName: (lead && lead[L.NAME]) || name, ...(leadId ? { leadId, assignedRM: lead![L.RM] || '' } : {}), lastMessageAt: new Date(), lastMessage: truncate(summary, 200) });
  if (leadId) await addTimeline(leadId, 'chat_received', 'Chatbot collected details', summary, 'Chat360 Bot', 'Chat', rec.id);
  await bumpVersion();
  return { ok: true, leadId: leadId || null };
}

/** Process one inbound webhook payload (already authenticated by the route). */
export async function handleWebhook(payload: any): Promise<unknown> {
  if (!payload || typeof payload !== 'object') return { ok: true, ignored: 'empty' };
  const cfg = await chatCfg();
  const type = String(payload.event_type || payload.event || payload.type || '').toLowerCase();
  await noteWebhookEvent(type, payload).catch(() => undefined);
  // Not chat messages (or not understood yet): only counted, with their shape, in Settings › Events received —
  // chatbot session summaries (get_chatroom_response, get_chat_session_data), assignments, template approvals,
  // SMS / RCS / e-mail. Never shown as a message from the customer.
  if (/chatroom|session_data|chat_session|assign|template_update|^sms|^rcs|email/.test(type)) return { ok: true, ignored: type };
  // Chat360's sample event (sent when a webhook is saved or tested): never a chat in the CRM
  if (isChat360Sample(payload)) return { ok: true, ignored: 'sample' };
  // the chatbot finished collecting details: name, phone and answers are in data.variables
  if (type === 'lead_captured' && payload?.data?.variables && typeof payload.data.variables === 'object') return handleLeadCaptured(payload, cfg);
  const providerKey = str(payload.event_response_id || payload.m_id || payload.message_id);
  const eventId = providerKey || shortId('C360');

  const inbound = type === 'message_received' || type === 'incoming_message' || type === 'message' || /lead/.test(type);
  // Everything that is not the customer writing: delivery / read receipts, and messages sent to the customer —
  // by an agent in the Chat360 console, by the Chat360 chatbot or a campaign (e.g. template_message_sent,
  // session_message_sent, bot_message_sent, message_sent, outgoing_message). Those are never shown as the customer's.
  const outgoingEvent = !inbound && /sent|outgoing|outbound|bot|agent|reply|broadcast|campaign/.test(type) && !/deliver|read|fail/.test(type);
  const statusEvent = !inbound && (outgoingEvent || /deliver|read|fail|sent/.test(type));
  const phone = extractPhone(payload, inbound);
  if (!phone) {
    await logError('chat360.webhook', 'VALIDATION', `No phone number in payload (${type})`, '', 'webhook', { keys: Object.keys(payload).slice(0, 40) });
    return { ok: true, ignored: 'no-phone' };
  }

  // Status updates for messages we sent (idempotent, so not subject to de-duplication).
  if (statusEvent) {
    const mid = str(payload.m_id || payload.message_id);
    const status = /read/.test(type) ? 'read' : /deliver/.test(type) ? 'delivered' : /fail/.test(type) ? 'failed' : 'sent';
    let changed = false;
    let known = false;
    if (mid) {
      const doc = await (await msgs()).findOne({ $or: [{ _id: mid }, { eventId: mid }] }, { projection: { _id: 1, status: 1 } });
      known = !!doc;
      if (doc) {
        const r = await (await msgs()).updateOne({ _id: doc._id }, { $set: { status } });
        changed = r.modifiedCount > 0;
      }
      // a drip-campaign WhatsApp step carries this message: record its delivery / read / failure on that step's log.
      // Older logs stored the chat row's own id instead of WhatsApp's, so both ids are matched.
      if (status !== 'sent') {
        const ids = [mid, ...(doc && String(doc._id) !== mid ? [String(doc._id)] : [])];
        await (await col('dripLogs')).updateMany({ providerId: { $in: ids } }, { $set: { delivery: status } } as any).catch(() => undefined);
      }
    }
    if (outgoingEvent && !known) {
      const r = await saveSentByChat360(payload, phone, type, mid, eventId, providerKey);
      if (r !== 'saved') return { ok: true, [r]: true };
      changed = true;
    }
    if (changed) await bumpVersion();
    return { ok: true };
  }

  // an event of a kind not known here, without the customer as sender: a message sent to the customer, not by them
  if (!inbound && type && !deepFind(payload, ['sender_num', 'from'])) {
    const r = await saveSentByChat360(payload, phone, type, str(payload.m_id || payload.message_id), eventId, providerKey);
    if (r === 'saved') await bumpVersion();
    return { ok: true, ...(r === 'saved' ? {} : { [r]: true }) };
  }

  const name = extractName(payload);
  const text = extractText(payload) || (/lead/.test(type) ? '[Lead captured]' : UNREAD_TEXT);

  // The number that received this message is the company's own WhatsApp number: fill it in when Settings has none.
  if (!cfg.businessNumber && type === 'message_received') {
    const own = businessNumberFrom(payload, phone);
    if (own) await settingSet('chat360BusinessNumber', own, 'Chat360 webhook').catch(() => undefined);
  }

  // Claim the event first: a Chat360 retry stops here before touching leads or unread counts.
  const rec = await record({
    eventId, dedupeKey: providerKey || undefined, direction: 'Inbound', phone, contactName: name, text,
    mediaUrl: extractMedia(payload), status: 'received',
    type: payload.msg_type || deepFind(payload.wab_response || {}, ['type']) || 'text', raw: payload, ts: payload.created,
  });
  if (!rec) return { ok: true, duplicate: true };
  // STOP suppresses marketing to this number at once, whichever system sends it
  await (await import('./consent')).noteInbound(phone, text).catch((e: any) => logError('consent.inbound', 'INTERNAL', e?.message));

  let lead: UiLead | null = null;
  try {
    lead = await resolveLead(phone, name, cfg);
  } catch (e: any) {
    await logError('chat360.resolveLead', e?.code || 'INTERNAL', e?.message, e?.stack, 'webhook', { phone: last10(phone) });
  }
  const leadId = lead ? lead[L.ID] || '' : '';
  // the lead was saved as "WhatsApp +91…" (no name in that first message): use the customer's WhatsApp name now
  if (lead && name && isPlaceholderName(lead[L.NAME], phone)) {
    try {
      await updateLead(leadId, { [L.NAME]: name }, chat360Ctx());
      lead = { ...lead, [L.NAME]: name };
    } catch (e: any) {
      await logError('chat360.leadName', e?.code || 'INTERNAL', e?.message, e?.stack, 'webhook', { leadId });
    }
  }
  // still no real name: the chatbot's first question is "May I know your name?", so the customer's second-ever
  // message, a few minutes after the first, is their name when it looks like one
  if (lead && isPlaceholderName(lead[L.NAME], phone)) {
    const typed = nameFromReply(text);
    if (typed) {
      const before = await (await msgs()).find({ phoneLast10: last10(phone), direction: 'Inbound', _id: { $ne: rec.id } }, { projection: { timestamp: 1 } }).sort({ timestamp: 1 }).limit(2).toArray();
      const first = before[0]?.timestamp ? new Date(before[0].timestamp).getTime() : 0;
      if (before.length === 1 && first && Date.now() - first <= 15 * 60_000) {
        try {
          await updateLead(leadId, { [L.NAME]: typed }, chat360Ctx());
          lead = { ...lead, [L.NAME]: typed };
          await addTimeline(leadId, 'lead_updated', `Name taken from WhatsApp: ${typed}`, 'The customer\'s answer to the chatbot\'s name question', 'Chat360', 'Chat', rec.id);
        } catch (e: any) {
          await logError('chat360.nameFromReply', e?.code || 'INTERNAL', e?.message, e?.stack, 'webhook', { leadId });
        }
      }
    }
  }
  const displayName = (lead && !isPlaceholderName(lead[L.NAME], phone) ? lead[L.NAME] : '') || name || (lead ? lead[L.NAME] || '' : '');
  if (lead) await (await msgs()).updateOne({ _id: rec.id as any }, { $set: { leadId, contactName: displayName } });

  await upsertContact(
    phone,
    { contactName: displayName, leadId, lastMessageAt: new Date(), lastMessage: truncate(text, 200), assignedRM: lead ? lead[L.RM] || '' : '', status: 'Open' },
    { unreadCount: 1 }
  );

  if (leadId) await addTimeline(leadId, 'chat_received', 'WhatsApp message received', truncate(text, 300), name || 'Customer', 'Chat', rec.id);
  await addEvent('chat_received', 'Chat', phone, 'WhatsApp from ' + (displayName || e164(phone)), truncate(text, 140), 'Chat360', { leadId });
  await bumpVersion();
  return { ok: true, leadId: leadId || null };
}

/* ------------------------ the whole conversation from Chat360 ------------------------ */
//
// Chat360's webhook carries what the customer writes, not what its chatbot sends. Its inbox reads every message
// (bot, agents, customer) from its own API with a signed-in user's token — the CRM does the same with its Chat360
// login (Settings › Integrations › Chat360), when a chat is opened, at most every SYNC_EVERY_MS.

const SYNC_EVERY_MS = 20_000;
const SYNC_PAGE = 50;
const SYNC_MAX_PAGES = 6;

/** The signed-in Chat360 user's id (the inbox's admin_id) from the access token. */
function jwtUserId(token: string): string {
  try {
    return str(JSON.parse(Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8'))?.user_id);
  } catch {
    return '';
  }
}

/** GET a Chat360 inbox API path with the CRM's login (signing in again once on 401). */
async function chat360Get(cfg: ChatCfg, path: string): Promise<any> {
  const get = async (token: string) => fetchWithTimeout(joinUrl(cfg.baseUrl, path), { method: 'GET', headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } });
  let res = await get(await accessToken(cfg));
  if (res.status === 401) res = await get(await accessToken(cfg, true));
  if (!res.ok) throw upstream(`Chat360 answered HTTP ${res.status} for the conversation`);
  return safeJsonParse<any>(await res.text(), null);
}

/** The Chat360 chat (room) of a phone number: its id and the name the customer gave the bot. */
async function findRoom(cfg: ChatCfg, phone: string): Promise<{ roomId: string; name: string } | null> {
  const admin = jwtUserId(await accessToken(cfg));
  if (!/^\d+$/.test(admin)) return null;
  const q = `?current_length=0&admin_id=${admin}&assigned=0&room_source=&room_name=${encodeURIComponent(last10(phone))}`;
  const body = await chat360Get(cfg, `/api/clientwidget_updated/listing/active/${admin}${q}`);
  const rooms: any[] = Array.isArray(body?.data) ? body.data : [];
  const hit = rooms.find((r) => last10(str(r?.variables?.['@user_number'])) === last10(phone));
  return hit && str(hit.room_id) ? { roomId: str(hit.room_id), name: str(hit.variables?.['@name']) } : null;
}

const decodeEntities = (s: string) => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** Chat360 message HTML ("<strong>…</strong>", "<p></p>") as plain text. */
export function chat360Text(html: string): string {
  return decodeEntities(String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>\s*<p[^>]*>/gi, '\n\n').replace(/<[^>]+>/g, ''))
    .replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export interface Chat360HistoryMessage { messageId: string; direction: 'Inbound' | 'Outbound'; text: string; mediaUrl: string; agent: string; at: Date | null }

/** One message of Chat360's history → what the CRM stores (null for system notes and empty messages). */
export function mapChat360Message(m: any): Chat360HistoryMessage | null {
  const sender = m?.sender;
  if (!sender || m?.message_type === 'highlights' || !str(m.message_id)) return null;
  const data = m.extra?.data || {};
  const isMedia = m.extra?.msg_type === 'media' || /media/i.test(str(data.nodeType));
  let text = chat360Text(str(m.text));
  // A bot message that only OFFERED buttons / a list has no plain `text` — its body and options live in `data`.
  // Without this the whole message was dropped (the gaps you saw in the CRM thread). Bot messages reach the CRM
  // through this history sync, not the webhook, so this is where they must be recovered.
  if (!text && !isMedia) text = extractText(data) || extractText(m.extra || {});
  let mediaUrl = '';
  if (isMedia) {
    mediaUrl = /^https:\/\//i.test(str(data.media_url)) ? str(data.media_url) : '';
    const file = mediaUrl ? decodeURIComponent(mediaUrl.split('?')[0].split('/').pop() || '') : '';
    text = [`📄 ${str(data.mediaName) || str(data.custom_name) || file || 'File'}`, text].filter(Boolean).join('\n');
  }
  if (!text && !mediaUrl) return null;
  const inbound = sender === 'end_user';
  // Chat360's text date fields mix UTC and IST with no marker, so they can't be trusted. Prefer its unix timestamp
  // (seconds or milliseconds) when present; fall back to created_on (treated as UTC) only when there is no unix time.
  const unix = deepFind(m, ['timestampInt', 'timestamp_int']);
  const n = unix === undefined || unix === null ? NaN : Number(unix);
  let at: Date | null = isFinite(n) && n > 0 ? new Date(n > 1e11 ? n : n * 1000) : null;
  if (!at || isNaN(at.getTime())) {
    const created = str(m.created_on);
    at = created ? new Date(/(Z|[+-]\d\d:?\d\d)$/.test(created) ? created : created + 'Z') : null;
  }
  return {
    messageId: str(m.message_id), direction: inbound ? 'Inbound' : 'Outbound', text: truncate(text, 4000), mediaUrl,
    agent: inbound ? '' : sender === 'bot' ? 'Chat360 Bot' : truncate(String(sender), 120), at: at && !isNaN(at.getTime()) ? at : null,
  };
}

const sameText = (a: string, b: string) => {
  const n = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 80);
  return n(a) === n(b);
};

/**
 * Bring a chat's whole conversation in from Chat360 (bot and agent messages the webhook never carries). Messages
 * already in the CRM (from the webhook or sent from the CRM) are recognised and not added twice. Returns how many
 * were added; 0 when Chat360 has no login set, or the chat was synced moments ago.
 */
export async function syncConversation(phone: string, opts: { force?: boolean } = {}): Promise<number> {
  const key = last10(phone);
  if (key.length < 10) return 0;
  const contactsC = await contactsCol();
  const now = new Date();
  const claim = await contactsC.updateOne(
    { phoneLast10: key, ...(opts.force ? {} : { $or: [{ c360SyncedAt: { $exists: false } }, { c360SyncedAt: { $lt: new Date(now.getTime() - SYNC_EVERY_MS) } }] }) },
    { $set: { c360SyncedAt: now } },
  );
  if (!claim.matchedCount) return 0;
  const cfg = await chatCfg();
  if (!cfg.loginEmail || !cfg.loginPassword) return 0;
  const contact = await contactsC.findOne({ phoneLast10: key });
  let roomId = str(contact?.c360RoomId);
  let botName = '';
  if (!roomId) {
    const room = await findRoom(cfg, phone);
    if (!room) return 0;
    roomId = room.roomId;
    botName = room.name;
    await contactsC.updateOne({ phoneLast10: key }, { $set: { c360RoomId: roomId } });
  }

  // newest page first, then older pages until the CRM already has them
  const coll = await msgs();
  const history: Chat360HistoryMessage[] = [];
  let path = `/api/clientwidget_updated/${encodeURIComponent(roomId)}/messages?from_db=true&limit=${SYNC_PAGE}`;
  for (let page = 0; page < SYNC_MAX_PAGES; page++) {
    const body = await chat360Get(cfg, path);
    const items: Chat360HistoryMessage[] = (Array.isArray(body?.history) ? body.history : []).map(mapChat360Message).filter(Boolean) as Chat360HistoryMessage[];
    history.push(...items);
    const known = items.length ? await coll.countDocuments({ dedupeKey: { $in: items.map((m) => `c360:${m.messageId}`) } }) : 0;
    const cursor = str(body?.previous_cursor);
    if (!items.length || known > 0 || !cursor) break;
    path = `/api/clientwidget_updated/${encodeURIComponent(roomId)}/messages?task_type=PREVIOUS&task_value=${encodeURIComponent(cursor)}&from_db=true&limit=${SYNC_PAGE}`;
  }

  const leadId = str(contact?.leadId);
  let added = 0;
  let changed = 0;
  let newest: Chat360HistoryMessage | null = null;
  for (const m of history.sort((a, b) => (a.at?.getTime() || 0) - (b.at?.getTime() || 0))) {
    // Already stored from an earlier sync. Refresh its text and time: an earlier parser may have saved the wrong text
    // (e.g. a button label instead of the chatbot's question) or a coarser timestamp. This is what brings EXISTING
    // conversations up to date — a bot message with the wrong text/order is corrected on the next sync, not only new ones.
    const existing = await coll.findOne({ dedupeKey: `c360:${m.messageId}` }, { projection: { _id: 1, text: 1, timestamp: 1 } });
    if (existing) {
      const set: Record<string, unknown> = {};
      if (m.text && str(existing.text) !== m.text) set.text = truncate(m.text, 4000);
      if (m.at && (!existing.timestamp || new Date(existing.timestamp as any).getTime() !== m.at.getTime())) set.timestamp = m.at;
      if (Object.keys(set).length) {
        await coll.updateOne({ _id: existing._id }, { $set: set });
        changed++;
      }
      continue;
    }
    // the same message already came by webhook (customer) or was sent from the CRM: just mark it as known
    if (m.at) {
      const near = await coll.find({ phoneLast10: key, direction: m.direction, timestamp: { $gte: new Date(m.at.getTime() - 180_000), $lte: new Date(m.at.getTime() + 180_000) }, dedupeKey: { $not: /^c360:/ } }, { projection: { text: 1 } }).limit(20).toArray();
      const twin = near.find((x) => sameText(str(x.text), m.text));
      if (twin) {
        // Adopt Chat360's own history timestamp for the customer's webhook copy. Bot messages come only from this
        // history sync, while customer messages arrive by webhook (stamped to the minute), so the two sources sat on
        // different clocks and interleaved wrongly within a minute. Putting both on Chat360's history time fixes the
        // order (a bot prompt now stays before the customer's reply it asked for).
        await coll.updateOne({ _id: twin._id }, { $set: { c360MessageId: m.messageId, ...(m.at ? { timestamp: m.at } : {}) } });
        continue;
      }
    }
    const rec = await record({
      id: `C360-${m.messageId}`, eventId: m.messageId, dedupeKey: `c360:${m.messageId}`, direction: m.direction, phone, leadId,
      contactName: str(contact?.contactName), text: m.text, mediaUrl: m.mediaUrl, status: m.direction === 'Inbound' ? 'received' : 'sent',
      agent: m.agent, type: 'chat360', ts: m.at?.toISOString(),
    });
    if (rec) {
      added++;
      if (!newest || (m.at && newest.at && m.at > newest.at)) newest = m;
    }
  }

  // the name the customer gave the chatbot
  if (leadId && botName && !isMadeUpBotName(botName)) {
    const lead = await getLead(leadId).catch(() => null);
    if (lead && isPlaceholderName(lead[L.NAME], phone)) {
      try {
        await updateLead(leadId, { [L.NAME]: botName }, chat360Ctx());
        await contactsC.updateOne({ phoneLast10: key }, { $set: { contactName: botName } });
      } catch (e: any) {
        await logError('chat360.syncName', e?.code || 'INTERNAL', e?.message, e?.stack, '', { leadId });
      }
    }
  }
  if (newest && (!contact?.lastMessageAt || (newest.at && newest.at > new Date(contact.lastMessageAt)))) {
    await contactsC.updateOne({ phoneLast10: key }, { $set: { lastMessage: truncate(newest.text, 200), lastMessageAt: newest.at || now } });
  }
  if (added || changed) await bumpVersion();
  return added;
}

/** Not a usable name from the bot's @name variable (empty, a number, "@name" itself, no letters). */
const isMadeUpBotName = (n: string) => !n.trim() || n.trim().startsWith('@') || isPlaceholderName(n) || !/\p{L}/u.test(n);

/**
 * Settings › Chat360 › "Bring in old chats": one batch of the whole inbox. Phase 1 pages through Chat360's chat list
 * (`offset` = chats seen so far): each chat becomes a CRM chat (linked to the lead with that number) and a lead still
 * called "WhatsApp +91…" gets the name the customer gave the bot. Phase 2 brings in each chat's conversation.
 * Stops at `deadline`; call again with the returned `offset` until `done`. Safe to run again (nothing is doubled).
 */
export async function backfillFromChat360(d: { offset?: number; phase?: 'rooms' | 'messages' }, deadline = Date.now() + 45_000): Promise<{ done: boolean; phase: 'rooms' | 'messages'; offset: number; rooms: number; named: number; synced: number; added: number; left: number }> {
  const cfg = await chatCfg();
  if (!cfg.loginEmail || !cfg.loginPassword) throw fail('NOT_CONFIGURED', 'Add the Chat360 login (e-mail and password) under Settings → Integrations → Chat360 first.');
  const out = { done: false, phase: d?.phase === 'messages' ? 'messages' as const : 'rooms' as const, offset: Math.max(0, Number(d?.offset) || 0), rooms: 0, named: 0, synced: 0, added: 0, left: 0 };
  const contactsC = await contactsCol();

  if (out.phase === 'rooms') {
    const admin = jwtUserId(await accessToken(cfg));
    if (!/^\d+$/.test(admin)) throw fail('SERVER', 'Could not read the Chat360 account id from its login.');
    while (Date.now() < deadline) {
      const body = await chat360Get(cfg, `/api/clientwidget_updated/listing/active/${admin}?current_length=${out.offset}&admin_id=${admin}&assigned=0&room_source=&room_name=`);
      const rooms: any[] = Array.isArray(body?.data) ? body.data : [];
      for (const r of rooms) {
        const phone = digits(str(r?.variables?.['@user_number']));
        const roomId = str(r?.room_id);
        if (phone.length < 10 || !roomId) continue;
        out.rooms++;
        const botName = str(r.variables?.['@name']);
        const name = !isMadeUpBotName(botName) ? truncate(botName, 120) : '';
        const lead = await findLeadByPhone(phone).catch(() => null);
        if (lead && name && isPlaceholderName(lead[L.NAME], phone)) {
          try {
            await updateLead(lead[L.ID], { [L.NAME]: name }, chat360Ctx());
            out.named++;
          } catch (e: any) {
            await logError('chat360.backfillName', e?.code || 'INTERNAL', e?.message, e?.stack, '', { leadId: lead[L.ID] });
          }
        }
        const updated = r.updated_on ? new Date(/(Z|[+-]\d\d:?\d\d)$/.test(str(r.updated_on)) ? str(r.updated_on) : str(r.updated_on) + 'Z') : null;
        const set: Record<string, any> = { c360RoomId: roomId };
        if (lead) Object.assign(set, { leadId: lead[L.ID] || '', assignedRM: lead[L.RM] || '' });
        if (name || lead) set.contactName = (lead && !isPlaceholderName(lead[L.NAME], phone) ? lead[L.NAME] : '') || name;
        const existing = await contactsC.findOne({ phoneLast10: last10(phone) }, { projection: { _id: 1, lastMessageAt: 1 } });
        if (!existing) {
          Object.assign(set, { lastMessage: truncate(chat360Text(str(r.last_message)), 200), lastMessageAt: updated && !isNaN(updated.getTime()) ? updated : new Date() });
        }
        await upsertContact(phone, set);
      }
      out.offset += rooms.length;
      if (!rooms.length || body?.has_more === false) {
        out.phase = 'messages';
        out.offset = 0;
        break;
      }
    }
    if (out.phase === 'rooms') return out;
  }

  // phase 2: each chat's conversation, chats not yet brought in first
  const todo = await contactsC.find({ c360RoomId: { $nin: ['', null] }, c360Backfilled: { $ne: true } }, { projection: { phone: 1 } }).sort({ lastMessageAt: -1 }).limit(500).toArray();
  for (const c of todo) {
    if (Date.now() > deadline) break;
    try {
      out.added += await syncConversation(str(c.phone), { force: true });
    } catch (e: any) {
      await logError('chat360.backfillChat', e?.code || 'UPSTREAM', e?.message, e?.stack, '', { phone: last10(str(c.phone)) });
    }
    await contactsC.updateOne({ _id: c._id }, { $set: { c360Backfilled: true } });
    out.synced++;
  }
  out.left = await contactsC.countDocuments({ c360RoomId: { $nin: ['', null] }, c360Backfilled: { $ne: true } });
  out.done = out.left === 0;
  if (out.named || out.added) await bumpVersion();
  return out;
}

/** The chat's messages for the CRM: first brings in from Chat360 whatever the webhook did not carry. */
export async function messagesWithSync(phone: string): Promise<any[]> {
  // a chat on Meta has nothing to bring in from Chat360
  if ((currentTenant()?.features as any)?.whatsappDirect && (await (await import('./whatsappDirect')).isConnected())) return messages(phone);
  try {
    await syncConversation(phone);
  } catch (e: any) {
    // the conversation still shows what the CRM has (a chat is retried at most every SYNC_EVERY_MS)
    if (!(e instanceof ApiError && e.code === 'NOT_CONFIGURED')) await logError('chat360.sync', e?.code || 'UPSTREAM', e?.message, e?.stack, '', { phone: last10(phone) });
  }
  return messages(phone);
}

/* --------------------------------- outbound -------------------------------- */

export const WHATSAPP_FILE_CATEGORY = 'WhatsApp files';
/** What WhatsApp itself takes, by the kind of message it becomes. */
export const WHATSAPP_FILE_KINDS: Record<string, 'image' | 'video' | 'document'> = {
  'image/jpeg': 'image', 'image/png': 'image', 'video/mp4': 'video', 'application/pdf': 'document', 'text/plain': 'document',
  'application/msword': 'document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'application/vnd.ms-excel': 'document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'document',
  'application/vnd.ms-powerpoint': 'document', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'document',
};
/** One request can carry about this much once encoded. */
const WHATSAPP_FILE_MAX = 3 * 1024 * 1024;

/** A file for a WhatsApp message. It stays in the company's files; WhatsApp fetches it from a signed link when it is sent. */
export async function uploadWhatsappFile(d: any, ctx: Ctx): Promise<{ fileId: string; name: string; mime: string; kind: string }> {
  const mime = String(d?.mime || '').toLowerCase();
  const kind = WHATSAPP_FILE_KINDS[mime];
  if (!kind) throw fail('VALIDATION', 'WhatsApp can send JPG and PNG photos, MP4 videos, and PDF, Word, Excel, PowerPoint or text documents.');
  const { decodeBase64, saveFile } = await import('./storage');
  const data = decodeBase64(d?.base64);
  if (data.length > WHATSAPP_FILE_MAX) throw fail('VALIDATION', 'This file is larger than 3 MB, so it cannot be sent from here yet.');
  const name = truncate(String(d?.name || 'file').replace(/[\\/\r\n]+/g, ' ').trim(), 150) || 'file';
  const saved = await saveFile({ category: WHATSAPP_FILE_CATEGORY, name, mime, data, uploadedBy: ctx.user?.name || 'System' });
  return { fileId: saved.fileId, name, mime, kind };
}

export async function send(d: any, ctx: Ctx): Promise<{ message: any }> {
  // only a company deliberately switched to Meta goes elsewhere: without the plan switch, nothing else is even asked
  if ((currentTenant()?.features as any)?.whatsappDirect) {
    const direct = await import('./whatsappDirect');
    if (await direct.isConnected()) return direct.sendDirect(d, ctx);
  }
  const cfg = await chatCfg();
  if (!cfg.apiKey) throw fail('NOT_CONFIGURED', 'Chat360 API key is not configured. Add it under Settings → Integrations → Chat360.');
  if (!cfg.businessNumber) cfg.businessNumber = await learnBusinessNumber();
  if (!cfg.businessNumber) throw fail('NOT_CONFIGURED', 'Add your business WhatsApp number (as registered in Chat360) under Settings → Integrations → Chat360.');
  d = d || {};
  const phone = e164(d.phone);
  if (!phone || phone.length < 11 || phone.length > 15) throw fail('VALIDATION', 'A valid phone number is required');
  const text = String(d.text || '').trim();
  const templateName = d.templateName ? String(d.templateName).trim() : '';
  const isTemplate = !!templateName;
  // a file the screen uploaded: only one of the company's WhatsApp files, sent by its own kind
  const fileId = !isTemplate && d.fileId ? String(d.fileId) : '';
  const { publicMediaUrl } = fileId ? await import('./socialPosts') : { publicMediaUrl: null };
  const file = fileId ? await (await import('./storage')).statFile(fileId) : null;
  if (fileId && (!file || file.category !== WHATSAPP_FILE_CATEGORY || !WHATSAPP_FILE_KINDS[file.mime])) throw fail('VALIDATION', 'Attach the file again.');
  const fileKind = file ? WHATSAPP_FILE_KINDS[file.mime] : '';
  if (!text && !isTemplate && !file) throw fail('VALIDATION', 'Message text or template is required');
  if (text.length > 4096) throw fail('VALIDATION', 'Message is too long (max 4096 characters)');
  const params: string[] = Array.isArray(d.params) ? d.params.slice(0, 20).map((p: unknown) => truncate(String(p ?? ''), 1000)) : [];

  // Chat360's two send APIs (https://api.chat360.io/):
  //  - template → /service/v1/task with `Authorization: Api-Key <key>` and the template's id;
  //  - typed text (a "session message", only inside WhatsApp's 24-hour window after the customer's last
  //    message) → /api/whatsapp/whatsapp-session-messages with a login access token.
  const url = joinUrl(cfg.baseUrl, isTemplate ? cfg.templatePath : cfg.sendPath);
  const paramData = isTemplate ? await withTemplateVarNames(templateName, templateParamData(params)) : {};
  const body = isTemplate
    ? {
        task_name: 'whatsapp_push_notification', extra: '',
        task_body: [{ client_number: cfg.businessNumber, receiver_number: phone, template_data: { template_id: await templateIdFor(cfg, templateName), param_data: paramData, button_param_data: {} } }],
      }
    : file
      ? { api_key: cfg.apiKey, from: cfg.businessNumber, recipient_type: 'individual', to: phone, type: fileKind, [fileKind]: { link: publicMediaUrl!(fileId), ...(text ? { caption: text } : {}), ...(fileKind === 'document' ? { filename: file.name } : {}) } }
      : { api_key: cfg.apiKey, from: cfg.businessNumber, recipient_type: 'individual', to: phone, type: 'text', text: { body: text } };

  const post = async (headers: Record<string, string>) => {
    const res = await fetchWithTimeout(url, { method: 'POST', headers, body: JSON.stringify(body) });
    return { code: res.status, text: await res.text() };
  };
  let code = 0;
  let bodyText = '';
  try {
    let r = await post(isTemplate ? apiKeyHeaders(cfg) : bearerHeaders(await accessToken(cfg)));
    if (!isTemplate && r.code === 401) r = await post(bearerHeaders(await accessToken(cfg, true))); // token expired early: sign in again once
    ({ code, text: bodyText } = r);
  } catch (e: any) {
    if (e instanceof ApiError) throw e; // a configuration or sign-in problem, already explained
    await logError('chat360.send', 'NETWORK', e?.message, e?.stack, ctx.user?.email || '', { url });
    throw upstream(e?.name === 'AbortError' ? 'Chat360 did not respond within 20 seconds. Please try again.' : 'Could not reach Chat360: ' + (e?.message || e));
  }
  const parsed = safeJsonParse<any>(bodyText, {}) || {};
  const reason = code < 200 || code >= 300 ? (taskSendError(parsed) || str(parsed.detail || parsed.message || parsed.error || bodyText)) : bodyError(parsed);
  // Chat360's bare "message not sent" hides the real cause — attach the raw JSON response so it is visible
  const vague = !!reason && /^message not sent\.?$/i.test(String(reason).trim()) && !/^\s*<(?:!doctype|html)/i.test(bodyText);
  const rejected = truncate(vague ? `${reason} · ${bodyText}` : reason, 500);
  if (rejected) {
    await logError('chat360.send', 'UPSTREAM_' + code, truncate(bodyText, 500), '', ctx.user?.email || '', { url });
    if (isTemplate && (code === 401 || code === 403)) throw fail('NOT_CONFIGURED', `Chat360 did not accept the API key (HTTP ${code}). Copy it again from Chat360 → Settings → API Key.`);
    // a 404 or an HTML page means the endpoint URL itself was not found — the service API / key, base URL or template path is wrong
    const htmlPage = /^\s*<(?:!doctype|html)/i.test(bodyText);
    if (isTemplate && (code === 404 || htmlPage)) {
      throw fail('NOT_CONFIGURED', `Chat360's template-send endpoint was not found (HTTP ${code}) at ${url}. The Chat360 service API or its API key may not be set up for this account. Check the API key, base URL and template path under Settings → Integrations → Chat360 — or connect WhatsApp Direct (Meta) to send without Chat360.`);
    }
    const shown = htmlPage ? `HTTP ${code}` : rejected; // never dump an HTML error page into the message
    const hint = isTemplate ? '' : ' Typed replies only reach customers who messaged you in the last 24 hours — after that, send an approved template.';
    throw upstream(`Chat360 rejected the message (HTTP ${code}): ${shown}.${hint}`);
  }
  // The task API answers per recipient: response.response_result[i][phone].message_id is WhatsApp's own id (wamid),
  // the key delivery / read / failure receipts are reported against. Without it, receipts can never find the message.
  const taskMsgId = (() => {
    const rr = (parsed as any)?.response?.response_result;
    if (!Array.isArray(rr)) return '';
    for (const entry of rr) for (const v of Object.values(entry || {})) {
      const id = str((v as any)?.message_id);
      if (id && !/^null$/i.test(id)) return id;
    }
    return '';
  })();
  const providerId = truncate(str(parsed.message_id || parsed.m_id || parsed.messages?.[0]?.id || parsed.id || (parsed.data && (parsed.data.message_id || parsed.data.id)) || '') || taskMsgId, 200);
  const lead = d.leadId ? await getLead(String(d.leadId)) : await findLeadByPhone(phone);
  const msgText = isTemplate ? await templateMessageText(templateName, paramData, params) : file ? [fileKind === 'document' ? `📄 ${file.name}` : '', text].filter(Boolean).join('\n') : text;
  // a template's header image goes to the customer via the `link` param (or the template's sample) — keep it on
  // the message so the chat thread shows the picture the customer saw, not just the body text
  const tplMediaUrl = isTemplate ? (/^https?:\/\//i.test(str(paramData.link)) ? str(paramData.link) : UUID_RE.test(templateName) ? '' : await templateSampleUrl(templateName).catch(() => '')) : '';
  let msg = await record({
    id: providerId || undefined, eventId: providerId, dedupeKey: providerId || undefined, direction: 'Outbound', phone,
    contactName: lead ? lead[L.NAME] || '' : truncate(String(d.contactName || ''), 120), leadId: lead ? lead[L.ID] || '' : '',
    text: msgText, status: 'sent', agent: ctx.user?.name || '', type: isTemplate ? 'template' : fileKind || 'text', mediaUrl: fileId ? `/api/files/${fileId}` : tplMediaUrl, raw: parsed,
  });
  if (!msg) {
    // The provider id was already recorded (e.g. its webhook arrived first) — return that row.
    const existing = await (await msgs()).findOne({ $or: [{ _id: providerId }, { dedupeKey: providerId }] });
    msg = existing ? serializeMsg(existing) : serializeMsg({ _id: providerId, eventId: providerId, direction: 'Outbound', phone, text: msgText, status: 'sent', timestamp: new Date() });
  }
  await upsertContact(phone, { lastMessageAt: new Date(), lastMessage: truncate(msg.text, 200), contactName: msg.contactName, leadId: msg.leadId, assignedRM: lead ? lead[L.RM] || '' : '' });
  if (lead && lead[L.ID]) await addTimeline(lead[L.ID], 'chat_sent', 'WhatsApp message sent', truncate(msg.text, 300), ctx.user?.name, 'Chat', msg.id);
  await auditLog(ctx, 'WhatsApp Sent', 'Chat', phone, truncate(msg.text, 100));
  await bumpVersion();
  return { message: msg };
}

/**
 * What is visibly wrong with a saved API key, if anything. Chat360 API keys look like `AbCd1234.xxxxxxxx`
 * (a short prefix, a dot, a long secret); a login token (`eyJ…`) is a common wrong paste.
 */
export function apiKeyShapeProblem(key: string): string {
  const k = String(key || '');
  if (!k) return '';
  if (/^(bearer|api-key|token)\s/i.test(k)) return 'The saved key starts with a word such as “Bearer” — save only the key itself.';
  if (/^eyJ/.test(k)) return 'The saved value is a login token (it starts with “eyJ”), not Chat360’s API key.';
  if (/\s/.test(k)) return 'The saved key contains spaces or line breaks.';
  if (!k.includes('.')) return 'It does not look like a Chat360 API key, which has a dot in it (like AbCd1234.xxxxxxxx).';
  return '';
}

/** Checks everything outgoing messages need, for real: the API key, the business number and the login. */
export async function test(): Promise<{ ok: boolean; message: string }> {
  const cfg = await chatCfg();
  const lines: string[] = [];
  let ok = true;

  const shape = apiKeyShapeProblem(cfg.apiKey);
  if (!cfg.apiKey) {
    ok = false;
    lines.push('✗ API key: not saved (Chat360 dashboard → Settings → API Key).');
  } else {
    try {
      // Ask the template-send endpoint with an empty task list: nothing is sent, but Chat360 checks the key
      // first (401 = not accepted; anything else = the key got through).
      const res = await fetchWithTimeout(joinUrl(cfg.baseUrl, cfg.templatePath), {
        method: 'POST', headers: apiKeyHeaders(cfg), body: JSON.stringify({ task_name: 'whatsapp_push_notification', extra: '', task_body: [] }),
      });
      if (res.status === 401 || res.status === 403) {
        ok = false;
        lines.push(`✗ API key rejected by Chat360 (HTTP ${res.status}).${shape ? ' ' + shape : ''} Copy the key again from Chat360 → Settings → API Key and save it here.`);
      } else if (res.status === 404) {
        // a 404 is not "key accepted": the endpoint itself was not found, so no template can be sent
        ok = false;
        lines.push(`✗ Template-send endpoint not found (HTTP 404) at ${joinUrl(cfg.baseUrl, cfg.templatePath)}. The Chat360 service API may not be enabled for this account, or the base URL / template path is wrong. Fix it here, or connect WhatsApp Direct (Meta) to send without Chat360.`);
      } else {
        lines.push(`✓ API key accepted (${maskSecret(cfg.apiKey)}) — template messages can be sent.`);
      }
    } catch (e: any) {
      ok = false;
      lines.push(`✗ Could not reach ${cfg.baseUrl}: ${e?.name === 'AbortError' ? 'timed out after 20 s' : e?.message || e}`);
    }
  }

  if (!cfg.businessNumber) {
    const learned = await learnBusinessNumber();
    if (learned) {
      cfg.businessNumber = learned;
      lines.push(`✓ Business number: +${learned} — found in your incoming WhatsApp messages and saved (change it in the field above if it is wrong).`);
    }
  } else lines.push(`✓ Business number: +${cfg.businessNumber}.`);
  if (!cfg.businessNumber) {
    ok = false;
    lines.push('✗ Business WhatsApp number: not set, and no incoming message shows it yet. Type it in the field above.');
  }

  if (!cfg.loginEmail || !cfg.loginPassword) {
    ok = false;
    lines.push('✗ Chat360 login: not set — typed replies need it.');
  } else {
    try {
      await accessToken(cfg, true);
      lines.push(`✓ Signed in to Chat360 as ${cfg.loginEmail} — typed replies can be sent.`);
    } catch (e: any) {
      ok = false;
      lines.push('✗ ' + (e?.message || 'Chat360 sign-in failed.'));
    }
  }

  lines.push((await getSecret('CHAT360_WEBHOOK_SECRET')) ? '✓ Webhook secret set (incoming messages).' : '• Webhook secret not set — generate one to receive messages.');
  return { ok, message: lines.join('\n') };
}

export const actions: ActionMap = {
  chat360GetContacts: { fn: async (_d, ctx) => filterContacts(ctx.user, await contacts()), perm: 'chat.view' },
  chat360Balance: { fn: () => chat360Balance(), perm: 'chat.view' },
  chat360CreateTemplate: { fn: (d, ctx) => createTemplateDraft(d, ctx), perm: 'chat.send' },
  // the chat's messages, with the whole conversation (chatbot and agents) brought in from Chat360 first
  chat360GetMessages: { fn: async (d, ctx) => { await assertPhoneAccess(ctx, d.phone); return messagesWithSync(d.phone); }, perm: 'chat.view' },
  chat360UploadFile: { fn: (d, ctx) => uploadWhatsappFile(d, ctx), perm: 'chat.send' },
  chat360Send: { fn: async (d, ctx) => { await assertPhoneAccess(ctx, d.phone); await assertLeadAccess(ctx, d.leadId); return send(d, ctx); }, perm: 'chat.send' },
  chat360Test: { fn: () => test(), perm: 'settings.view' },
  chat360WebhookStats: { fn: () => webhookStats(), perm: 'settings.view' },
  // Settings › Chat360 › Bring in old chats (one batch per call; the page calls again until done)
  chat360Backfill: { fn: (d) => backfillFromChat360(d), perm: 'settings.edit' },
  chat360MapContact: { fn: async (d, ctx) => { await assertPhoneAccess(ctx, d.phone); await assertLeadAccess(ctx, d.leadId); return mapContact(d.phone, d.leadId, ctx); }, perm: 'chat.send' },
  chat360MarkRead: { fn: async (d, ctx) => { await assertPhoneAccess(ctx, d.phone); return markRead(d.phone); }, perm: 'chat.view' },
};
