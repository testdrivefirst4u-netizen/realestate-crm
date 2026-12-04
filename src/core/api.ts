/**
 * CRM API client — the only place that talks to the backend.
 *
 * Transport: same-origin `POST /api/rpc` with a JSON body `{action, data}`.
 * The session lives in an httpOnly cookie set by the server on login, so the
 * browser never sees (or stores) the real token; the backend enforces roles.
 * Responses use the envelope `{status:'success', data}` | `{status:'error', code, message}`
 * — also on non-2xx HTTP statuses, so the body is always parsed.
 */
import type { RoleAccessConfig } from './roleAccess';
import { API, SYNC } from './config';
import { AppError, ErrorCode, toAppError } from './errors';
import type { LibraryContent, LibraryResponse } from '../documents/projectLibrary';
import type {
  AuthSession,
  CallRecord,
  Chat360Contact,
  Chat360Message,
  CodeVersion,
  CrmDocument,
  CrmEvent,
  DevModule,
  InventoryUnit,
  Lead,
  MessageTemplate,
  ServerSettings,
  TaskItem,
  TimelineEntry,
  UserAccount,
  NoteItem,
  ChecklistItem,
} from '../types/crm';
import type { LeadSourceActions } from '../../server/core/leadSourceTypes';
import type { SheetActions, SheetAuth } from '../../server/core/sheetTypes';
import type { MetaActions } from '../../server/core/metaTypes';
import type { Insight, Measure, OrgPerson, Scorecard, ConstructionStage, DemandLetter, EngagementData, PaymentPlan, PaymentStatement, Person, Quote, SalesReport, TeamData, TodayData } from './journeyTypes';

/** Request / response types of a lead-source RPC action (contract: server/core/leadSourceTypes.ts). */
type LsReq<K extends keyof LeadSourceActions> = LeadSourceActions[K]['req'];
type LsRes<K extends keyof LeadSourceActions> = LeadSourceActions[K]['res'];
/** Request / response types of a Google Sheets RPC action (contract: server/core/sheetTypes.ts). */
type ShReq<K extends keyof SheetActions> = SheetActions[K]['req'];
type ShRes<K extends keyof SheetActions> = SheetActions[K]['res'];
/** Request / response types of a Meta Lead Ads RPC action (contract: server/core/metaTypes.ts). */
type MtReq<K extends keyof MetaActions> = MetaActions[K]['req'];
type MtRes<K extends keyof MetaActions> = MetaActions[K]['res'];

export interface BootstrapPayload {
  version: string;
  serverTime: string;
  unchanged?: boolean;
  leads?: { headers: string[]; leads: Lead[] };
  config?: { fields: string[]; options: Record<string, string[]> };
  tasks?: TaskItem[];
  inventory?: InventoryUnit[];
  users?: UserAccount[];
  settings?: ServerSettings;
  events?: CrmEvent[];
  documents?: CrmDocument[];
  templates?: MessageTemplate[];
  notes?: NoteItem[];
  checklist?: ChecklistItem[];
  lastEventId?: string;
}

type Envelope<T> = { status: 'success'; data: T } | { status: 'error'; code?: string; message?: string; details?: any; isAuthError?: boolean };

/** Called when the server ends the session; receives the server's explanation (e.g. a suspended company). */
let onAuthExpired: ((message?: string) => void) | null = null;

/**
 * Only `onAuthExpired` is used. `url` / `token` are still accepted for compatibility and ignored:
 * the backend is always same-origin and the session travels in an httpOnly cookie.
 */
/** A daily lead backup kept by the server (Settings › Backups). */
export interface BackupInfo {
  id: string;
  createdAt: string;
  createdBy: string;
  count: number;
  sizeKB: number;
  /** Restore test: 'ok', 'failed' or '' (not tested yet). */
  verified?: '' | 'ok' | 'failed';
  verifyNote?: string;
}

/** A device someone is signed in on (server: auth.listUserSessions). */
export interface DeviceSession { id: string; device: string; ip: string; signedInAt: string; lastActiveAt: string; current: boolean }

/* ---- AI Caller (server/modules/aiCaller.ts) ---- */
/** The company's own calling bot: its brain, trained in the CRM. */
export interface AiCallerConfig { enabled: boolean; persona: string; opening: string; goal: string; languages: string; knowledge: string }
export interface AiCallJobView { _id: string; leadId: string; phone: string; name: string; status: 'queued' | 'calling' | 'done' | 'failed' | 'cancelled'; note: string; createdBy: string; createdAt: string; claimedAt: string; finishedAt: string; outcome?: string; durationSec?: number; callId?: string }

/* ---- Team Chat (server/modules/teamChat.ts) ---- */
/** A teammate in Team Chat: presence, my unread count from them and our conversation's last line. */
export interface TeamChatPerson {
  id: string; name: string; role: string; avatar: string;
  online: boolean;
  lastSeenAt: string;
  unread: number;
  lastText: string;
  lastAt: string;
  lastFromMe: boolean;
}
/** One Team Chat message; `readAt` is set once the other person has opened the thread ("Seen"). */
export interface TeamChatMessage { id: string; from: string; text: string; leadId: string; at: string; readAt: string; mine: boolean }
export interface JcAgent { id: string; name: string; role: string; extension: string; email: string; loginId: string; status: string; canCallOut: boolean }
export interface JcAgentsRes { agents: JcAgent[]; users: Array<{ id: string; name: string; email: string; role: string; link: string; agent: JcAgent | null; auto: boolean; mobile: string }> }
/** jcMyCall: the call this user's phone is ringing for / on / just finished (server/modules/jcCalls.ts MyCall). */
export interface MyCall {
  id: string;
  phase: 'ringing' | 'live' | 'ended';
  direction: 'Inbound' | 'Outbound';
  status: string;
  phone: string;
  leadId: string;
  customerName: string;
  startTime: string;
  answeredAt: string;
  durationSec: number;
  outcome: string;
  notes: string;
  aiSummary: string;
  aiTemperature: string;
  aiTemperatureReason: string;
  aiPending: boolean;
  muted: boolean;
}
export interface JcPhoneLogin {
  websocketUrl: string;
  uri: string;
  username: string;
  password: string;
  domain: string;
  displayName: string;
  extension: string;
  callerIds: Array<{ number: string; label: string }>;
}
export interface JcReport {
  timezone: string;
  totals: { calls: number; inbound: number; outbound: number; answered: number; missed: number; notAnswered: number; talkSeconds: number; avgTalkSeconds: number | null; avgSpeedOfAnswerSeconds: number | null; answerRate: number | null; inboundAnswerRate: number | null; abandonRate: number | null; serviceLevel: number | null };
  byDay: Array<{ date: string; calls: number; answered: number; missed: number; notAnswered: number; talkSeconds: number }>;
  byAgent: Array<{ name: string; calls: number; answered: number; missed: number; notAnswered: number; talkSeconds: number; avgTalkSeconds: number | null }>;
}
export type BulkOp = 'assign' | 'stage' | 'followup' | 'remark' | 'trash';
export interface EnquiryHistoryRow { id: string; enquiryDate: string; source: string; stage: string; rm: string; canOpen: boolean; current: boolean }
export interface LeaderRow { rm: string; followups: number; calls: number; visits: number; bookings: number }
/** `source`: filled daily from Meta or Google Ads (read-only in Sales MIS). */
export interface SpendRow { campaign: string; month: string; amount: number; source?: 'meta' | 'google' }

/** Where requests go: the CRM's /api/rpc, or the Super Admin console's company proxy (company settings in the console). */
let rpcPath: string = API.rpcPath;

/**
 * `url` / `token` are legacy (Apps Script) and ignored. `rpcPath` switches to another endpoint of THIS site only
 * (a path under /api/, e.g. the console's company proxy); '' goes back to /api/rpc.
 */
export function configureApi(opts: { url?: string; token?: string | null; rpcPath?: string; onAuthExpired?: (message?: string) => void }) {
  if (opts.onAuthExpired) onAuthExpired = opts.onAuthExpired;
  if (opts.rpcPath !== undefined) rpcPath = /^\/api\/[A-Za-z0-9/_-]+(\?[A-Za-z0-9=&%._-]*)?$/.test(opts.rpcPath) ? opts.rpcPath : API.rpcPath;
}

function mapCode(code?: string, isAuth?: boolean): ErrorCode {
  if (isAuth) return 'AUTH_REQUIRED';
  switch (code) {
    case 'AUTH_REQUIRED':
    case 'INVALID_TOKEN':
    case 'SESSION_EXPIRED':
      return 'AUTH_REQUIRED';
    case 'FORBIDDEN':
      return 'FORBIDDEN';
    case 'NOT_FOUND':
      return 'NOT_FOUND';
    case 'VALIDATION':
      return 'VALIDATION';
    case 'CONFLICT':
      return 'CONFLICT';
    case 'NOT_CONFIGURED':
      return 'NOT_CONFIGURED';
    case 'RATE_LIMIT':
      return 'RATE_LIMIT';
    default:
      return 'SERVER';
  }
}

/** A response without a JSON envelope (proxy error page, crashed function…): classify it by HTTP status. */
function codeFromStatus(status: number): ErrorCode {
  if (status === 401) return 'AUTH_REQUIRED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 400 || status === 413 || status === 422) return 'VALIDATION';
  if (status === 409) return 'CONFLICT';
  if (status === 429) return 'RATE_LIMIT';
  return 'SERVER';
}

async function request<T>(action: string, data: Record<string, any> = {}, opts: { timeoutMs?: number } = {}): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || SYNC.requestTimeoutMs);

  try {
    const res = await fetch(rpcPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, data }),
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctrl.signal,
    });

    // Errors arrive with real HTTP statuses (401/403/…) but still carry the JSON envelope.
    const text = await res.text();
    let json: Envelope<T> | null = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!json || typeof json !== 'object' || !('status' in json)) {
      const code = res.ok ? 'SERVER' : codeFromStatus(res.status);
      if (code === 'AUTH_REQUIRED' && onAuthExpired) onAuthExpired();
      throw new AppError(code, `Unexpected response from the backend (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    if (json.status === 'success') return json.data;
    const code = mapCode(json.code, json.isAuthError);
    if (code === 'AUTH_REQUIRED' && onAuthExpired) onAuthExpired(json.message);
    throw new AppError(code, json.message || 'Backend error', json.details, code === 'SERVER' ? json.message : undefined);
  } catch (e) {
    throw toAppError(e);
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------------ */
/* Typed API surface                                                         */
/* ------------------------------------------------------------------------ */

/** Settings › Ad conversions (server: modules/adConversions.ts). */
export interface AdConversionRule { event: string; when: 'stage' | 'siteVisit'; value: string }
export type AdConversionStatus = 'pending' | 'sent' | 'failed' | 'skipped' | 'expired';
export interface AdConversionsView {
  enabled: boolean;
  datasetId: string;
  tokenSet: boolean;
  testCode: string;
  rules: AdConversionRule[];
  updatedAt: string;
  updatedBy: string;
  connectedVia: 'facebook' | 'manual' | '';
  datasetName: string;
  /** '' when the token does not expire. */
  tokenExpiresAt: string;
  connectAvailable: boolean;
  /** GET this URL (a full page load) to start "Connect with Facebook". */
  connectUrl: string;
  /** Datasets this admin's Facebook login found, waiting for a choice. */
  pending: Array<{ id: string; name: string; account: string }> | null;
  /** Ad spend from Meta (plan feature adSpend). */
  spend: {
    accounts: Array<{ id: string; name: string; currency: string; included: boolean }>;
    syncedAt: string;
    error: string;
    months: Array<{ month: string; total: number }>;
    currencies: string[];
  };
  last30: Record<AdConversionStatus, number>;
  recent: Array<{ id: string; platform: 'meta' | 'google_ads' | 'ga4'; leadId: string; leadName: string; event: string; status: AdConversionStatus; at: string; matchedBy: string; error: string }>;
}

/** Social inbox (server: modules/socialInbox.ts). */
export type InboxPlatform = 'facebook' | 'instagram' | 'google';
export interface InboxMedia { type: 'image' | 'video' | 'file' | 'link'; url: string; preview: string; name: string }
export interface InboxPost { id: string; text: string; imageUrl: string; url: string; at: string }
export interface InboxThread { username: string; picture: string; personStale: boolean; parent: string; postText: string; postImage: string; thread: string; platform: InboxPlatform; kind: 'comment' | 'message' | 'review'; authorName: string; text: string; rating?: number; at: string; unread: number; count: number; leadId: string; answered: boolean }
export interface InboxMessage { media?: InboxMedia[]; id: string; platform: InboxPlatform; kind: 'comment' | 'message' | 'review'; thread: string; authorName: string; text: string; rating?: number; direction: 'in' | 'out'; at: string; read: boolean; leadId?: string; by?: string }
/** Settings › Social accounts (server: modules/socialAccounts.ts and linkedin / pinterest). */
export interface SocialAccountsView { connectUrl: string; available: boolean; pages: Array<{ id: string; name: string; igId: string; igUsername: string }>; note: string }
/** Post scheduler (server: modules/socialPosts.ts). */
export type PostTargetKind = 'facebook' | 'instagram' | 'google' | 'linkedin' | 'pinterest';
export type PostType = 'post' | 'video' | 'reel' | 'story';
export interface InsightValue { id: string; label: string; value: number | null; format: 'number' | 'duration' }
export interface InsightsAccount { key: string; kind: 'facebook' | 'instagram'; name: string; followers: number | null; metrics: InsightValue[]; chartLabel: string; daily: Array<{ day: string; value: number }>; refused: string[] }
export interface InsightsOverview { days: number; accounts: InsightsAccount[]; topPosts: Array<{ id: string; text: string; imageUrl: string; url: string; kind: string; account: string; postType: string; at: string; likes: number | null; comments: number | null; shares: number | null }>; fetchedAt: string }
export interface FollowerPoint { month: string; followers: number }
export interface FollowerAccount { key: string; kind: 'facebook' | 'instagram'; name: string; points: FollowerPoint[] }
export interface FollowerHistory { accounts: FollowerAccount[] }
export interface ClientReportShareView { enabled: boolean; emailMonthly: boolean; recipients: string[]; url: string; slug: string }
export interface PostTargetOption { key: string; kind: PostTargetKind; name: string; needsImage: boolean }
export interface SocialPost {
  id: string; text: string; texts: Partial<Record<PostTargetKind, string>>; firstComment: string; link: string; imageFileId: string; imageFileIds: string[]; imageUrls: string[]; imageUrl: string; scheduledAt: string; status: 'draft' | 'scheduled' | 'publishing' | 'published' | 'partial' | 'failed' | 'deleted'; createdBy: string; publishedAt: string; metrics: { likes: number | null; comments: number | null; shares: number | null } | null; postType: PostType; videoFileId: string; videoUrl: string; imported: boolean;
  targets: Array<{ key: string; kind: PostTargetKind; name: string; status: 'pending' | 'posted' | 'failed' | 'deleted'; postId?: string; url?: string; error?: string; commentError?: string; text?: string; deletedAt?: string; deletedBy?: string }>;
}
/** Settings › Connected accounts (server: modules/connectedAccounts.ts). */
/** Pipeline dashboard (server: modules/pipelineShare.ts). */
export interface PipelineRow { label: string; count: number }
export interface PipelinePeriod { label: string; leads: number; bookings: number }
export interface PipelineData { company: string; generatedAt: string; kpis: { leads: number; qualified: number; siteVisits: number; bookings: number; bookingValue: number }; mtd: PipelinePeriod; prevMonth: PipelinePeriod; ytd: PipelinePeriod; weeks: Array<{ label: string; count: number }>; byStage: PipelineRow[]; bySource: PipelineRow[]; byOwner: PipelineRow[]; byDisqualReason: PipelineRow[] }
export interface PipelineShare { enabled: boolean; url: string; slug: string }

/** Settings › Integrations › Read-only API (server: modules/dataApi.ts). The key is shown once, on creation. */
export interface ReadKeyRow { id: string; label: string; prefix: string; createdAt: string; lastUsedAt: string; disabled: boolean }

export interface ConnectedAccount { key: 'meta' | 'facebook' | 'google' | 'searchConsole' | 'linkedin' | 'pinterest'; platform: string; account: string; connectedBy: string; at: string; usedFor: string[]; status: 'connected' | 'error'; note: string; section: string; revokeAt: string }

/** Settings › Integration health (server: modules/connectorHealth.ts). One shape per connector, newest states live. */
export type ConnectorState = 'connected' | 'needs_reconnect' | 'degraded' | 'not_configured' | 'disconnected';
export interface ConnectorHealth { id: 'metaLeads' | 'whatsappDirect' | 'chat360' | 'telephony' | 'justconnect' | 'metaCapi' | 'googleConversions'; name: string; state: ConnectorState; identity: string; detail: string; action: string; lastEventAt: string; failing: number; deadLetters: number }
/** Competitor ads (server: modules/competitors.ts). */
export interface CompetitorCheck { status: 'running' | 'not_running'; at: string; by: string }
export interface CompetitorAd { id: string; platform: 'meta' | 'google'; link: string; imageUrl: string; offer: string; project: string; price: string; format: string; note: string; seenOn: string; active: boolean; startedOn: string; libraryId: string; placements: string[]; createdBy: string }
export interface CompetitorView { id: string; name: string; pageName: string; website: string; area: string; assignedToId: string; assignedToName: string; metaUrl: string; googleUrl: string; meta: CompetitorCheck | null; google: CompetitorCheck | null; due: boolean; ads: CompetitorAd[] }
/** Website analytics (server: modules/websiteAnalytics.ts). */
export interface WebsiteAnalytics {
  days: number; from: string; to: string; property: { id: string; name: string } | null; error: string;
  web: { visitors: number; newVisitors: number; sessions: number; daily: Array<{ day: string; visitors: number; sessions: number }>; channels: Array<{ name: string; sessions: number; visitors: number }>; sources: Array<{ name: string; sessions: number }>; pages: Array<{ path: string; sessions: number }> } | null;
  crm: { enquiries: number; siteVisits: number; bookings: number; daily: Array<{ day: string; enquiries: number }>; bySource: Array<{ name: string; enquiries: number; siteVisits: number; bookings: number }> };
}
/** Business Profile (server: modules/businessProfile.ts). */
export interface ProfileView {
  name: string; title: string; phone: string; otherPhones: string[]; category: string; otherCategories: string[]; address: string; website: string; description: string; status: string;
  hours: Array<{ day: string; text: string }>; specialHours: Array<{ day: string; text: string }>; serviceAreas: string[];
}
export interface BusinessProfileData {
  error: string; locations: Array<{ name: string; title: string }>; location: string; profile: ProfileView | null; live: ProfileView | null; liveError: string;
  fields: Array<{ id: string; label: string; value: string; live: string; state: 'live' | 'pending' | 'changed' }>;
  mapsUri: string; reviewUri: string; managed: boolean; duplicate: boolean; rating: { average: number; total: number } | null; fetchedAt: string;
  edit: ProfileEdit | null; version: string;
}
export interface ProfileEdit {
  title: string; phone: string; otherPhones: string[]; website: string; description: string; status: string; regionCode: string;
  category: { name: string; displayName: string } | null; otherCategories: Array<{ name: string; displayName: string }>;
  address: { lines: string[]; sublocality: string; locality: string; administrativeArea: string; postalCode: string };
  hours: Array<{ day: string; open: string; close: string }>;
  specialHours: Array<{ date: string; closed: boolean; open: string; close: string }>;
}
export interface BusinessPerformance {
  error: string; location: string; from: string; to: string; prevFrom: string; prevTo: string; totals: Record<string, number>; prevTotals: Record<string, number> | null;
  daily: Array<{ day: string; prevDay: string; values: Record<string, number>; prev: Record<string, number> | null }>;
  keywords: Array<{ keyword: string; value: number; below: boolean }>; keywordsFrom: string; keywordsTo: string; keywordsError: string; fetchedAt: string;
}
export interface BusinessPhoto { name: string; format: string; category: string; url: string; thumbnail: string; createdAt: string; author: string; authorUrl: string; removalUrl: string }
export interface BusinessReview { id: string; author: string; anonymous: boolean; photo: string; stars: number; comment: string; createdAt: string; updatedAt: string; reply: string; repliedAt: string }
export interface BusinessReviews { error: string; location: string; reviews: BusinessReview[]; average: number; total: number; nextPage: string }
export interface BusinessLocationRow { name: string; title: string; storeCode: string; address: string; status: 'verified' | 'duplicate' | 'unverified' | 'unknown'; rating: number; reviews: number }
export interface BusinessLocationsView { error: string; connected: boolean; locations: BusinessLocationRow[]; total: number; verified: number; needsAction: number; default: string }
export interface GbpSelectionView { locations: Array<{ name: string; title: string; storeCode: string; address: string }>; selected: string[]; all: boolean }
export interface AllLocationReview extends BusinessReview { location: string; locationTitle: string; storeCode: string }
export interface AllLocationReviews { error: string; reviews: AllLocationReview[]; scanned: number; locations: number; unansweredTotal: number }
export interface BusinessPhotos { error: string; location: string; photos: BusinessPhoto[]; total: number; customerPhotos: BusinessPhoto[]; customerTotal: number; customersError: string }
/** Post scheduler › Instagram view (server: modules/instagramProfile.ts). */
export interface InstagramProfile { account: string; username: string; name: string; bio: string; website: string; picture: string; followers: number | null; following: number | null; posts: number | null; error: string }
export interface FacebookProfile { account: string; name: string; about: string; category: string; website: string; link: string; picture: string; followers: number | null; likes: number | null; error: string }

export interface CommissionSlab { minValue: number; rate: number }
export interface ChannelPartner {
  id: string; name: string; firm: string; phone: string; email: string; pan: string; gst: string; reraId: string;
  defaultRate: number; slabs: CommissionSlab[]; status: 'Active' | 'Suspended'; notes: string; createdAt: string;
  leads: number; bookings: number; commissionAccrued: number | null;
}
export interface PartnerLeadRow { id: string; name: string; phone: string; stage: string; registeredAt: string; booked: boolean }
export interface CommissionRow { _id: string; cpId: string; leadId: string; unitId: string; unitLabel: string; dealValue: number; rate: number; amount: number; status: 'accrued' | 'void'; computedAt: string; computedBy: string; voidedAt: string; voidReason?: string }
export interface CpRegistration { registered: boolean; partnerId: string; partnerName: string; until: string; leadId: string }
/** Drip campaigns (server: modules/dripCampaigns.ts). */
export interface DripStepInput { id: string; channel: 'whatsapp' | 'email' | 'task'; waitMinutes: number; template: string; params: string[]; subject: string; body: string; taskName: string; attachments: string[] }
export interface DripCampaignView { id: string; name: string; status: 'draft' | 'active' | 'paused' | 'archived'; sources: string[]; stages: string[]; onCall: boolean; steps: DripStepInput[]; hoursFrom: number; hoursTo: number; dailyLimit: number; stopOnVisit: boolean; tested: boolean; createdBy: string; stats: { running: number; finished: number; stopped: number; sent: number; skipped: number; failed: number; entered: number; replied: number; visits: number; bookings: number } }
export interface WaCampaignView {
  id: string; name: string; status: 'draft' | 'scheduled' | 'running' | 'paused' | 'completed' | 'stopped'; template: string; language: string; category: string; params: string[]; headerFileId: string; perDay: number; audience: string; skippedAtStart: Record<string, number>; tested: boolean;
  scheduledAt: string; startedAt: string; finishedAt: string; pauseReason: string; createdBy: string; createdAt: string;
  stats: { total: number; waiting: number; sent: number; delivered: number; read: number; failed: number; skipped: number; replied: number; credits: number };
}
export interface WaCampaignsOverview { connected: boolean; creditsOn: boolean; prices: Record<string, number>; campaigns: WaCampaignView[] }
export interface WaCampaignDetail { visits: number; bookings: number; failures: Array<{ name: string; phone: string; error: string }> }
export interface BotStepView { pos?: { x: number; y: number }; id: string; type: 'message' | 'question' | 'choice' | 'visit' | 'ai' | 'handoff' | 'end'; text: string; next: string; saveTo: '' | 'name' | 'email' | 'phone' | 'unit' | 'city' | 'budget' | 'purpose' | 'notes'; validate: 'text' | 'email' | 'number'; options: Array<{ id: string; label: string; next: string }>; days: number; times: string[] }
export type BotChannel = 'whatsapp' | 'website' | 'instagram' | 'facebook';
export interface BotView { id: string; name: string; status: 'draft' | 'active' | 'paused'; trigger: 'new' | 'keyword' | 'any'; keywords: string[]; channels: BotChannel[]; steps: BotStepView[]; knowledge: string; tested: boolean; rev: number; createdBy: string; createdAt: string; updatedAt: string; problems: string[]; stats: { started: number; inProgress: number; finished: number; handedOff: number; stopped: number; visits: number; withAnswers: number; waitingAt: Array<{ step: number; text: string; n: number }> } }
export interface BotsOverview { connected: boolean; aiAvailable: boolean; bots: BotView[] }
export interface OfficeHours { enabled: boolean; days: number[]; from: number; to: number; away: string }
export type BotChannelKey = 'website' | 'whatsapp' | 'instagram' | 'facebook';
export interface BotAnalyticsChannel { channel: BotChannelKey; sessions: number; uniqueUsers: number; repeatUsers: number; handoffs: number; leads: number; avgSessionSec: number; botMessages: number; userMessages: number; agentMessages: number; prevSessions: number }
export interface BotAnalyticsData {
  range: { from: string; to: string; days: number };
  kpis: { totalSessions: number; activeNow: number; uniqueUsers: number; repeatUsers: number; handoffs: number; handoffRate: number; avgSessionSec: number; botMessages: number; userMessages: number; agentMessages: number; leads: number; leadRate: number };
  prev: { totalSessions: number; uniqueUsers: number; handoffs: number; avgSessionSec: number; leads: number };
  funnel: { started: number; answered: number; finished: number; handedOff: number; stopped: number };
  channels: BotAnalyticsChannel[];
  daily: Array<{ date: string; website: number; whatsapp: number; instagram: number; facebook: number }>;
  heatmap: number[][];
  waLive: { inbound: number; outbound: number };
}
export interface BotChatLine { role: 'bot' | 'user' | 'agent'; text: string; at: string; seq: number }
export interface BotChatRow { id: string; channel: 'website' | 'instagram' | 'facebook'; botName: string; who: string; status: 'active' | 'done' | 'handoff' | 'stopped'; mode: 'bot' | 'agent'; assignedAgent: string; leadId: string; messages: number; answers: number; visits: number; startedAt: string; lastAt: string; origin: string; transcript: BotChatLine[]; captured: Record<string, string> }
export interface ChatPresence { available: boolean; agents: Array<{ id: string; name: string }> }
export type BotOutgoing = { kind: 'text'; text: string } | { kind: 'buttons'; text: string; options: Array<{ id: string; label: string }> } | { kind: 'list'; text: string; button: string; options: Array<{ id: string; label: string }> };
export interface BotSimResult { out: BotOutgoing[]; state: unknown; status: 'active' | 'done' | 'handoff' | 'stopped'; reason: string; effects: Array<{ type: 'save'; field: string; value: string } | { type: 'visit'; day: string; time: string; label: string }> }
export interface WaCreditsOverview {
  month: string; months: string[]; balance: number; held: number; available: number; low: boolean; finished: boolean; usedToday: number; usedMonth: number; addedMonth: number;
  byType: Array<{ key: string; messages: number; free: number; amount: number }>; byDay: Array<{ key: string; messages: number; free: number; amount: number }>; byTemplate: Array<{ key: string; messages: number; free: number; amount: number }>;
  prices: Record<'marketing' | 'utility' | 'authentication' | 'service', number>;
  statement: Array<{ date: string; details: string; credit: number; used: number; balance: number }>;
}
export interface WaDirectTemplate { name: string; language: string; status: string; category: string; body: string; paramNames: string[]; sendable: boolean; notSendable: string; reason: string; headerMedia?: string; headerText?: string; footer?: string; buttons?: Array<{ type: string; text: string }> }
export interface WaSignupConfig { ready: boolean; appId: string; configId: string; version: string; solutionId: string }
export interface WaProfileView { profile: { about: string; address: string; description: string; email: string; websites: string[]; vertical: string; picture: string }; name: { current: string; status: string; pending: string; pendingStatus: string; finish: boolean; canChange: boolean; pinSaved: boolean }; displayPhone: string }
export type WaDirectView =
  | { connected: false; webhookUrl: string; signup: WaSignupConfig }
  | { connected: true; webhookUrl: string; signup: WaSignupConfig; mode: 'manual' | 'cloud' | 'coexistence'; syncOpen: boolean; sync: { contactsAsked: boolean; historyAsked: boolean; progress: number; declined: boolean; error: string }; phoneNumberId: string; wabaId: string; displayPhone: string; verifiedName: string; access: { permanent: boolean; expiresAt: string; canSwitch: boolean }; connectedAt: string; connectedBy: string; lastInboundAt: string; quality: string; platform: string; problem: string; templates: WaDirectTemplate[] };
export interface DripTemplate { name: string; body: string; header: 'none' | 'image' | 'document' | 'video'; sampleUrl: string }
export interface DripOverview { campaigns: DripCampaignView[]; whatsapp: { ready: boolean; reason: string }; whatsappBalance: { credit: number; currency: string } | null; email: { ready: boolean; reason: string }; stageOptions: string[]; stageCounts: Record<string, number>; templates: DripTemplate[]; mail: { host: string; port: number; user: string; fromName: string; fromEmail: string; passSet: boolean } | null }
export interface DripActivityRow { id: string; leadId: string; channel: string; status: string; detail: string; delivery: string; at: string }
export interface DripFunnelStep { step: number; channel: string; label: string; sent: number; failed: number; skipped: number }
export interface DripEnrolledLead { leadId: string; name: string; step: number; totalSteps: number; nextAt: string; enrolledAt: string }
export interface DripActivity { rows: DripActivityRow[]; funnel: DripFunnelStep[]; failReasons: Array<{ reason: string; n: number }>; enrolled: DripEnrolledLead[]; delivery: { sent: number; delivered: number; read: number; failed: number; undelivered: number }; failedCount: number }
/** Search Console (server: modules/searchConsole.ts). */
export interface SearchConsoleView { connected: boolean; email: string; sites: string[]; siteUrl: string; setupError: string; connectUrl: string }
export interface SearchRow { name: string; clicks: number; impressions: number; ctr: number; position: number }
export interface SearchPerformance {
  error: string; siteUrl: string; from: string; to: string; prevFrom: string; prevTo: string; totals: SearchRow | null; prevTotals: SearchRow | null;
  daily: Array<{ day: string; prevDay: string; values: Record<string, number>; prev: Record<string, number> | null }>;
  queries: SearchRow[]; pages: SearchRow[]; countries: SearchRow[]; devices: SearchRow[]; appearance: SearchRow[];
  prevTables: { queries: SearchRow[]; pages: SearchRow[]; countries: SearchRow[]; devices: SearchRow[]; appearance: SearchRow[] } | null;
  sitemaps: SearchSitemap[]; sitemapsError: string; fetchedAt: string;
}
export interface SearchSitemap { path: string; type: string; lastSubmitted: string; lastDownloaded: string; errors: number; warnings: number; submitted: number; pending: boolean }
export interface SearchFilter { dimension: string; operator: string; expression: string }
export interface SearchQuery { preset?: string; from?: string; to?: string; compare?: '' | 'previous' | 'year'; type?: string; filters?: SearchFilter[]; refresh?: boolean }
export interface UrlInspection {
  url: string; verdict: string; coverage: string; robots: string; indexing: string; lastCrawl: string; pageFetch: string; crawledAs: string;
  googleCanonical: string; userCanonical: string; sitemaps: string[]; referrers: string[]; link: string;
}
export interface IndexingSummary {
  total: number; checked: number; indexed: number; notIndexed: number; unchecked: number; failed: number; lastChecked: string; reasons: Array<{ reason: string; pages: number }>;
  rows: Array<{ url: string; verdict: string; coverage: string; lastCrawl: string; checkedAt: string; error: string }>; usedToday: number; dailyLimit: number;
}
/** Website analytics reports (server: modules/analyticsReports.ts). */
export interface AnalyticsMetric { id: string; label: string; format: 'number' | 'percent' | 'duration' | 'decimal' | 'money' }
export interface AnalyticsRow { name: string; values: Record<string, number> }
export interface AnalyticsCard { title: string; dimension: string; metric: AnalyticsMetric; rows: AnalyticsRow[]; error: string }
export interface AnalyticsDay { day: string; prevDay: string; values: Record<string, number>; prev: Record<string, number> | null }
export interface AnalyticsReport {
  report: string; title: string; property: { id: string; name: string } | null; error: string; from: string; to: string; prevFrom: string; prevTo: string;
  dimension: string; dimensions: Array<{ id: string; label: string }>; metrics: AnalyticsMetric[]; totals: Record<string, number>; prevTotals: Record<string, number> | null;
  daily: AnalyticsDay[]; rows: AnalyticsRow[]; rowCount: number; cards: AnalyticsCard[]; realtime: { activeUsers: number; perMinute: Array<{ minutesAgo: number; users: number }> } | null;
  currency: string; timeZone: string; notes: string[]; fetchedAt: string;
}
/** Ads manager (server: modules/adsControl.ts). */
export interface AdCampaign { platform: 'meta' | 'google'; id: string; name: string; account: string; status: 'ACTIVE' | 'PAUSED' | 'OTHER'; dailyBudget: number | null; budgetRef: string; spend7: number; leads7: number }
export type MetaAdsLevel = 'campaign' | 'adset' | 'ad';
export interface MetaAdsRow {
  id: string; level: MetaAdsLevel; name: string; accountId: string; currency: string; campaignId: string; campaignName: string; adsetId: string; adsetName: string;
  status: string; delivery: string; objective: string; optimizationGoal: string; bidStrategy: string; dailyBudget: number | null; lifetimeBudget: number | null; start: string; end: string; thumbnail: string;
  resultLabel: string; results: number | null; costPerResult: number | null; spend: number | null; reach: number | null; impressions: number | null; frequency: number | null;
  clicks: number | null; ctr: number | null; cpc: number | null; cpm: number | null; linkClicks: number | null; linkCtr: number | null; linkCpc: number | null; leads: number | null; landingPageViews: number | null;
  qualityRanking: string; engagementRanking: string; conversionRanking: string;
}
export interface MetaAdsResult { connected: boolean; accounts: Array<{ id: string; name: string; currency: string }>; rows: MetaAdsRow[]; previous?: MetaAdsRow[]; errors: Array<{ account: string; message: string }> }
export interface LinkedInView { available: boolean; connected: boolean; leadAccess: boolean; orgs: Array<{ urn: string; name: string }>; orgUrn: string; adAccounts: Array<{ urn: string; name: string }>; leadAccount: string; leadsSince: string; leadsError: string; expiresAt: string; connectUrl: string }
export interface PinterestView { available: boolean; connected: boolean; username: string; boards: Array<{ id: string; name: string }>; boardId: string; connectUrl: string }

/** Settings › Google (server: modules/googleMarketing.ts). */
export interface GoogleMarketingView {
  available: boolean;
  developerTokenSet: boolean;
  connectUrl: string;
  connected: boolean;
  email: string;
  adsAccess: boolean;
  businessAccess: boolean;
  setupError: string;
  adsCustomers: Array<{ id: string; name: string; currency: string; manager: boolean }>;
  adsCustomerId: string;
  adsConversions: { enabled: boolean; actions: Record<string, string> };
  ga4: { enabled: boolean; measurementId: string; secretSet: boolean };
  gbpLocations: Array<{ name: string; title: string; account: string }>;
  gbpLocation: { name: string; title: string; account: string } | null;
  analyticsAccess: boolean;
  ga4Properties: Array<{ id: string; name: string }>;
  ga4PropertyId: string;
  spend: { syncedAt: string; error: string; months: Array<{ month: string; total: number }>; currency: string };
}

export const api = {
  raw: request,

  system: {
    ping: () => request<{ message: string; serverTime: string; version: string; setupRequired?: boolean }>('ping', {}, { timeoutMs: 15000 }),
    setupStatus: () => request<{ hasUsers: boolean; version: string; sheetsReady: boolean }>('setupStatus', {}, { timeoutMs: 15000 }),
    createFirstAdmin: (data: { name: string; email: string; password: string }) => request<AuthSession>('createFirstAdmin', data),
    logError: (rec: any) => request<void>('logError', rec, { timeoutMs: 10000 }),
  },

  auth: {
    login: (email: string, password: string) => request<AuthSession>('login', { email, password }),
    me: () => request<{ user: UserAccount; expiresAt: string }>('me'),
    logout: () => request<void>('logout'),
    changePassword: (currentPassword: string, newPassword: string) => request<void>('changePassword', { currentPassword, newPassword }),
    /** Two-step sign-in (authenticator app): start, confirm with a code, turn off with the password. */
    totpSetup: () => request<{ secret: string; uri: string }>('totpSetup', {}),
    totpEnable: (code: string) => request<UserAccount>('totpEnable', { code }),
    totpDisable: (password: string) => request<UserAccount>('totpDisable', { password }),
    /** Own display name / profile photo (photo = data URL ≤ 48 000 chars; null clears it). */
    updateProfile: (data: { name?: string; avatar?: string | null; phone?: string; callVia?: 'justconnect' | 'direct' }) => request<UserAccount>('updateProfile', { data }),
    /** The person is using the CRM here: starts the 1-hour idle clock again. */
    touch: () => request<{ ok: boolean; idleMinutes: number }>('touchSession', {}),
    /** Where I am signed in (up to 10 devices by default), and signing one or all others out. */
    sessions: () => request<DeviceSession[]>('mySessions', {}),
    endSession: (id: string) => request<DeviceSession[]>('endMySession', { id }),
    endOtherSessions: () => request<DeviceSession[]>('endMyOtherSessions', {}),
  },

  bootstrap: (since?: string, include?: string[]) =>
    request<BootstrapPayload>('getBootstrap', { since: since || '', include: include?.join(',') || '' }),

  events: {
    since: (sinceId: string) => request<{ events: CrmEvent[]; lastEventId: string }>('getEvents', { sinceId }),
  },

  leads: {
    add: (lead: Lead) => request<{ id: string; lead: Lead; version: string }>('addLead', { data: lead }),
    update: (id: string, patch: Partial<Lead>, expectedUpdatedAt?: string) =>
      request<{ lead: Lead; version: string }>('updateLead', { id, data: patch, expectedUpdatedAt }),
    appendRemark: (id: string, remark: string, nextFollowup?: string) =>
      request<{ index: number; timestamp: string; value: string; lead: Lead; version: string }>('appendRemark', { id, remark, nextFollowup }),
    setStage: (id: string, stage: string) => request<{ lead: Lead; version: string }>('setLeadStage', { id, stage }),
    slow: () => request<{ minutes: number; rows: Array<{ id: string; name: string; rm: string; minutes: number }> }>('getSlowLeads', {}),
    logExport: (count: number, what: string) => request<{ logged: boolean }>('logLeadExport', { count, what }),
    trash: (id: string) => request<{ version: string }>('trashLead', { id }),
    restore: (id: string) => request<{ version: string }>('restoreLead', { id }),
    remove: (id: string) => request<{ version: string }>('deleteLead', { id }),
    timeline: (id: string) => request<TimelineEntry[]>('getLeadTimeline', { id }),
    /** Every enquiry from this lead's phone number, oldest first (empty when it is the only one). */
    enquiryHistory: (id: string) => request<EnquiryHistoryRow[]>('getEnquiryHistory', { id }),
    /** One change to many leads: assign (RM name, '' = unassigned) · stage · followup (ISO, '' = clear) · remark · trash. */
    bulk: (ids: string[], op: BulkOp, value = '') => request<{ done: number; skipped: number; failed: Array<{ id: string; message: string }>; version: string }>('bulkLeads', { ids, op, value }),
    assignAll: (ids: string[], to: string) => request<{ updated: number; skipped: number; version: string }>('assignAllLeads', { ids, to }, { timeoutMs: 120000 }),
    merge: (keepId: string, mergeIds: string[]) => request<{ id: string; merged: string[]; version: string }>('mergeLeads', { keepId, mergeIds }),
    importBulk: (leads: Lead[], strategy: string) => request<{ created: number; updated: number; skipped?: number; version: string }>('importLeads', { leads, strategy }),
  },

  backups: {
    list: () => request<BackupInfo[]>('listLeadBackups', {}),
    get: (id: string) => request<{ id: string; createdAt: string; leads: Lead[] }>('getLeadBackup', { id }),
    create: () => request<BackupInfo | null>('createLeadBackup', {}),
    verify: () => request<{ id: string; ok: boolean; note: string } | null>('verifyLeadBackup', {}),
  },

  /** JustConnect calling: test, CRM user ↔ agent links (Settings), click-to-call and its progress. */
  justconnect: {
    test: () => request<{ ok: boolean; message: string; business: string; scopes: string[]; missing: string[] }>('jcTest', {}, { timeoutMs: 30000 }),
    agents: () => request<JcAgentsRes>('jcAgents', {}, { timeoutMs: 30000 }),
    setAgent: (userId: string, agent: string) => request<JcAgentsRes>('jcSetAgent', { userId, agent }, { timeoutMs: 30000 }),
    call: (d: { leadId?: string; phone?: string }) => request<{ mode: 'app' | 'mobile'; requestId: string; status: string }>('jcClickToCall', d, { timeoutMs: 30000 }),
    outcomes: () => request<Array<{ code: string; label: string; parent: string | null; positive: boolean; needsNote: boolean }>>('jcOutcomes', {}, { timeoutMs: 30000 }),
    fileOutcome: (callId: string, outcome: string, notes: string) => request<CallRecord>('jcFileOutcome', { callId, outcome, notes }, { timeoutMs: 30000 }),
    report: (since: string, until: string) => request<JcReport>('jcCallReport', { since, until }, { timeoutMs: 45000 }),
    contactStatus: () => request<{ on: boolean; synced: number; waiting: number; failed: number }>('jcContactStatus', {}),
    syncContacts: () => request<{ sent: number; failed: number; left: number; skipped?: string }>('jcSyncContacts', {}, { timeoutMs: 60000 }),
    syncCalls: () => request<{ saved: number; created: number; finished: number; skipped?: string }>('jcSyncCalls', {}, { timeoutMs: 60000 }),
    callStatus: (id: string, mode: 'app' | 'mobile') => request<{ status: string; callStatus: string; talkSeconds: number; connected?: boolean; ended?: boolean }>('jcCallStatus', { id, mode }),
    /** The call window: what this user's phone is doing right now (or one call, to wait for its AI summary). */
    myCall: (id?: string) => request<MyCall | null>('jcMyCall', id ? { id } : {}, { timeoutMs: 10000 }),
    /** Live call buttons (calls:control): end, transfer (colleague or number), mute, unmute — on the CRM call id. */
    control: (callId: string, action: 'end' | 'transfer' | 'mute' | 'unmute', to?: string) => request<{ ok: true; muted?: boolean; to?: string }>('jcCallControl', { callId, action, to }, { timeoutMs: 20000 }),
    transferTargets: () => request<Array<{ id: string; name: string; extension: string; status: string }>>('jcTransferTargets', {}, { timeoutMs: 20000 }),
    myStatus: () => request<{ agent: { name: string; extension: string; status: string; canCallOut: boolean } | null }>('jcMyStatus', {}, { timeoutMs: 20000 }),
    setMyStatus: (status: string) => request<{ status: string }>('jcSetMyStatus', { status }, { timeoutMs: 20000 }),
    /** This user's own phone login, for the phone inside the CRM (phones:connect). Kept in memory only. */
    myPhone: () => request<JcPhoneLogin>('jcMyPhone', {}, { timeoutMs: 20000 }),
  },

  /** Phone notifications (Web Push) for the signed-in user's devices. */
  push: {
    status: () => request<{ configured: boolean; publicKey: string; devices: Array<{ id: string; device: string; createdAt: string }> }>('pushStatus', {}),
    subscribe: (subscription: unknown) => request<{ configured: boolean; publicKey: string; devices: Array<{ id: string; device: string; createdAt: string }> }>('pushSubscribe', { subscription }),
    unsubscribe: (by: { endpoint?: string; id?: string }) => request<{ configured: boolean; publicKey: string; devices: Array<{ id: string; device: string; createdAt: string }> }>('pushUnsubscribe', by),
    test: () => request<{ sent: number }>('pushTest', {}),
  },

  team: {
    leaderboard: (days = 7) => request<{ from: string; to: string; rows: LeaderRow[] }>('leaderboard', { days }),
    spend: () => request<{ rows: SpendRow[] }>('getCampaignSpend', {}),
    saveSpend: (month: string, rows: Array<{ campaign: string; amount: number }>) => request<{ rows: SpendRow[] }>('saveCampaignSpend', { month, rows }),
  },

  tasks: {
    add: (task: Omit<TaskItem, 'id'> & { id?: string }) => request<{ id: string; task: TaskItem; version: string }>('addTask', { data: task }),
    update: (id: string, patch: Partial<TaskItem>) => request<{ task: TaskItem; version: string }>('updateTask', { id, data: patch }),
    toggle: (id: string, completed: boolean) => request<{ task: TaskItem; version: string }>('toggleTask', { id, completed }),
    remove: (id: string) => request<{ version: string }>('deleteTask', { id }),
    snooze: (id: string, untilIso: string) => request<{ task: TaskItem; version: string }>('snoozeTask', { id, until: untilIso }),
  },

  inventory: {
    list: () => request<{ units: InventoryUnit[]; version: string }>('getInventory'),
    update: (inventoryId: string, patch: Partial<InventoryUnit>, expectedLastModified?: string, expectedRev?: number, idempotencyKey?: string) =>
      request<{ unit: InventoryUnit; version: string; conflict?: InventoryUnit; reason?: string }>('updateInventoryUnit', { id: inventoryId, data: patch, expectedLastModified, expectedRev, idempotencyKey }),
    add: (unit: Partial<InventoryUnit>) => request<{ unit: InventoryUnit; version: string }>('addInventoryUnit', { data: unit }),
    importUnits: (units: Partial<InventoryUnit>[]) => request<{ created: number; skipped: number; version: string }>('importInventory', { units }),
  },

  /** Release B: people, next action, quotations, booking approval (server/modules/journey.ts). */
  journey: {
    people: (leadId: string) => request<Person[]>('getLeadPeople', { leadId }),
    savePerson: (leadId: string, person: Partial<Person>) => request<Person[]>('saveLeadPerson', { leadId, person }),
    removePerson: (leadId: string, personId: string) => request<Person[]>('removeLeadPerson', { leadId, personId }),
    disposition: (d: { leadId: string; outcome: string; note?: string; personId?: string; next?: { type: string; at: string; note?: string } }) => request<{ ok: true; nextAt: string }>('logDisposition', d),
    quotes: (leadId: string) => request<Quote[]>('listQuotes', { leadId }),
    saveQuote: (d: { leadId: string; unitId: string; basePrice?: number; charges?: Array<{ label: string; amount: number }>; discount?: number }) => request<Quote>('saveQuote', d),
    decideQuote: (id: string, approve: boolean, note = '') => request<Quote>('decideQuote', { id, approve, note }),
    gate: (leadId: string, unitId: string) => request<{ missing: string[]; quote: Quote | null; pending: { id: string; requestedBy: string; at: string } | null }>('getBookingGate', { leadId, unitId }),
    requestBooking: (leadId: string, unitId: string, note = '') => request<{ _id: string; status: string }>('requestBooking', { leadId, unitId, note }),
    decideBooking: (id: string, approve: boolean, note = '') => request<{ _id: string; status: string }>('decideBooking', { id, approve, note }),
  },

  /** Customer engagement and the RERA payment schedule (server/modules/engagement.ts, rera.ts). */
  customer: {
    engagement: (leadId: string) => request<EngagementData>('getEngagement', { leadId }),
    log: (d: { leadId: string; channel: string; kind: string; note?: string; personId?: string; responded?: boolean; at?: string }) => request<{ _id: string }>('logEngagement', d),
    markStep: (leadId: string, step: string) => request<{ ok: true }>('markCustomerStep', { leadId, step }),
    assignOwner: (leadId: string, userId: string) => request<{ ok: true; owner: string }>('assignCxOwner', { leadId, userId }),
    statement: (unitId: string) => request<PaymentStatement>('getPaymentStatement', { unitId }),
    plans: () => request<{ plans: PaymentPlan[]; stages: ConstructionStage[] }>('listPaymentPlans'),
    savePlan: (plan: Partial<PaymentPlan>) => request<PaymentPlan>('savePaymentPlan', plan as any),
    saveStages: (stages: Array<{ key: string; label: string }>) => request<ConstructionStage[]>('saveConstructionStages', { stages }),
    certify: (key: string, certificateRef: string, certifiedOn?: string) => request<{ demands: number; alreadyCertified: boolean }>('certifyConstructionStage', { key, certificateRef, certifiedOn }),
    applyPlan: (unitId: string, planId: string) => request<unknown>('applyPaymentPlan', { unitId, planId }),
    recordAgreement: (unitId: string, documentNo: string, registeredOn?: string) => request<{ ok: true }>('recordAgreementRegistration', { unitId, documentNo, registeredOn }),
    raiseDemand: (unitId: string, milestoneId: string) => request<{ ok: true }>('raisePaymentDemand', { unitId, milestoneId }),
    recordReceipt: (d: { unitId: string; amount: number; reference: string; mode?: string; receivedOn?: string }) => request<{ _id: string }>('recordReceipt', d),
    demandLetter: (unitId: string, milestoneId: string) => request<DemandLetter>('getDemandLetter', { unitId, milestoneId }),
    reraSettings: () => request<{ interestRatePct: string; interestRateSource: string; projectNumber: string }>('getReraSettings'),
    saveReraSettings: (d: { interestRatePct: string; interestRateSource: string; projectNumber: string }) => request<{ interestRatePct: string; interestRateSource: string; projectNumber: string }>('saveReraSettings', d),
  },

  /** Organisation levels and scorecards (server/modules/org.ts, scorecard.ts). */
  org: {
    get: () => request<{ levels: string[]; people: OrgPerson[] }>('getOrg'),
    saveLevels: (levels: string[]) => request<{ levels: string[]; people: OrgPerson[] }>('saveOrgLevels', { levels }),
    place: (d: { userId: string; level: number | null; reportsTo: string; leadScope: 'team' | 'all' }) => request<{ levels: string[]; people: OrgPerson[] }>('placeOrgPerson', d),
    scorecard: (month?: string) => request<Scorecard>('getScorecard', { month }),
    setTargets: (userId: string, month: string, values: Partial<Record<Measure, number | string>>) => request<{ ok: true }>('setTargets', { userId, month, values }),
  },

  /** Customer insights: readiness, signals and the suggested next step (server/modules/insights.ts). */
  insights: {
    lead: (leadId: string) => request<Insight>('getLeadInsight', { leadId }),
    nextSteps: () => request<Insight[]>('getNextSteps'),
  },

  /** Release B: work queues (server/modules/workspace.ts) and the founder report (salesReport.ts). */
  workspace: {
    today: () => request<TodayData>('getToday'),
    team: () => request<TeamData>('getTeamExceptions'),
    reassign: (leadIds: string[], to: string, reason: string) => request<{ moved: number; to: string }>('reassignLeads', { leadIds, to, reason }),
    salesReport: (from?: string, to?: string) => request<SalesReport>('getSalesReport', { from, to }),
  },

  records: {
    list: <T>(kind: 'documents' | 'templates' | 'notes' | 'checklist') => request<T[]>('listRecords', { kind }),
    save: <T>(kind: 'documents' | 'templates' | 'notes' | 'checklist', record: T) => request<T>('saveRecord', { kind, data: record }),
    remove: (kind: 'documents' | 'templates' | 'notes' | 'checklist', id: string) => request<void>('deleteRecord', { kind, id }),
  },

  storage: {
    uploadLeadFile: (leadId: string, category: string, name: string, mime: string, base64: string, description?: string) =>
      request<CrmDocument>('uploadLeadFile', { leadId, category, name, mime, base64, description }, { timeoutMs: 120000 }),
    listLeadFiles: (leadId: string) => request<CrmDocument[]>('listLeadFiles', { leadId }),
    structure: () => request<{ rootUrl: string; rootId?: string; folders: Array<{ name: string; url: string }> }>('getDriveStructure'),
  },

  chat360: {
    contacts: () => request<Chat360Contact[]>('chat360GetContacts'),
    balance: () => request<{ credit: number; currency: string } | null>('chat360Balance'),
    createTemplate: (d: { name: string; category: string; language: string; text: string; footer?: string; customCategory?: string }) => request<{ title: string; status: 'draft'; templateHash: string }>('chat360CreateTemplate', d, { timeoutMs: 30000 }),
    messages: (phone: string) => request<Chat360Message[]>('chat360GetMessages', { phone }),
    send: (payload: { leadId?: string; phone: string; text?: string; templateName?: string; templateLanguage?: string; params?: string[]; fileId?: string }) =>
      request<{ message: Chat360Message }>('chat360Send', payload, payload.fileId ? { timeoutMs: 60000 } : undefined),
    uploadFile: (d: { name: string; mime: string; base64: string }) => request<{ fileId: string; name: string; mime: string; kind: string }>('chat360UploadFile', d, { timeoutMs: 90000 }),
    test: () => request<{ ok: boolean; message: string }>('chat360Test'),
    /** Which webhook events Chat360 has sent (count, first / last time, payload shape). */
    webhookStats: () => request<Array<{ event: string; count: number; firstAt: string; lastAt: string; shape: string; payload: string }>>('chat360WebhookStats'),
    /** One batch of bringing in old chats from Chat360 (call again with the returned phase / offset until done). */
    backfill: (d: { phase?: 'rooms' | 'messages'; offset?: number }) =>
      request<{ done: boolean; phase: 'rooms' | 'messages'; offset: number; rooms: number; named: number; synced: number; added: number; left: number }>('chat360Backfill', d, { timeoutMs: 120000 }),
    mapContact: (phone: string, leadId: string) => request<void>('chat360MapContact', { phone, leadId }),
    markRead: (phone: string) => request<void>('chat360MarkRead', { phone }),
  },

  campaigns: {
    list: () => request<WaCampaignsOverview>('waCampaignList', {}),
    templates: () => request<WaDirectTemplate[]>('waDirectAllTemplates', {}),
    detail: (id: string) => request<WaCampaignDetail>('waCampaignDetail', { id }),
    save: (d: { id?: string; name: string; template: string; language: string; params: string[]; headerFileId: string; perDay: number }) => request<{ id: string }>('waCampaignSave', d),
    setAudience: (d: { id: string; label: string; leadIds?: string[]; list?: Array<{ phone: string; name: string }> }) => request<{ added: number; skipped: Record<string, number> }>('waCampaignAudience', d, { timeoutMs: 90000 }),
    test: (id: string, phone: string) => request<{ ok: true }>('waCampaignTest', { id, phone }, { timeoutMs: 45000 }),
    start: (d: { id: string; consent: boolean; at?: string }) => request<{ status: string }>('waCampaignStart', d, { timeoutMs: 45000 }),
    change: (id: string, action: 'pause' | 'resume' | 'stop' | 'delete') => request<{ ok: true }>('waCampaignChange', { id, action }, { timeoutMs: 30000 }),
    tick: () => request<{ sent: number; more: boolean }>('waCampaignTick', {}, { timeoutMs: 60000 }),
  },

  bots: {
    list: () => request<BotsOverview>('waBotsList', {}),
    save: (d: { id?: string; name: string; trigger: string; keywords: string; channels: BotChannel[]; steps: BotStepView[]; knowledge: string }) => request<{ id: string; problems: string[] }>('waBotSave', d),
    setStatus: (id: string, status: 'active' | 'paused') => request<{ ok: true }>('waBotStatus', { id, status }),
    remove: (id: string) => request<{ ok: true }>('waBotDelete', { id }),
    simulate: (d: { id: string; rev: number; state?: unknown; text?: string; replyId?: string }) => request<BotSimResult>('waBotSimulate', d, { timeoutMs: 45000 }),
  },

  aiCaller: {
    get: () => request<{ config: AiCallerConfig; queue: AiCallJobView[] }>('aiCallerGet'),
    save: (config: AiCallerConfig) => request<AiCallerConfig>('aiCallerSave', config),
    simulate: (d: { history: Array<{ role: 'customer' | 'bot'; text: string }>; text: string; leadId?: string }) => request<{ reply: string }>('aiCallSimulate', d, { timeoutMs: 45000 }),
    queue: (d: { leadId: string; note?: string }) => request<{ id: string }>('aiCallQueue', d),
    cancel: (id: string) => request<{ ok: true }>('aiCallCancel', { id }),
  },

  teamChat: {
    people: () => request<TeamChatPerson[]>('teamChatPeople', {}),
    thread: (withId: string, since?: string) => request<{ messages: TeamChatMessage[] }>('teamChatThread', { withId, ...(since ? { since } : {}) }),
    send: (d: { to: string; text?: string; leadId?: string }) => request<{ message: TeamChatMessage }>('teamChatSend', d),
    unread: () => request<{ unread: number }>('teamChatUnread', {}),
  },

  botChats: {
    list: (limit?: number) => request<BotChatRow[]>('botChatsList', limit ? { limit } : {}),
    thread: (sessionId: string, since?: number) => request<{ status: string; mode: 'bot' | 'agent'; seq: number; messages: BotChatLine[] }>('botChatThread', { sessionId, since: since || 0 }),
    reply: (sessionId: string, text: string) => request<{ ok: true; seq: number }>('botChatReply', { sessionId, text }),
    replySocial: (sessionId: string, text: string) => request<{ ok: true }>('socialChatReply', { sessionId, text }, { timeoutMs: 30000 }),
    embed: () => request<{ base: string; slug: string }>('webchatEmbed', {}),
    presence: () => request<ChatPresence>('chatPresence', {}),
    setPresence: (available: boolean) => request<{ available: boolean }>('chatPresenceSet', { available }),
    officeHours: () => request<OfficeHours>('getWebchatOfficeHours', {}),
    saveOfficeHours: (d: OfficeHours) => request<OfficeHours>('setWebchatOfficeHours', d),
  },

  botAnalytics: {
    get: (range: { from: string; to: string; botId?: string }) => request<BotAnalyticsData>('botAnalytics', range),
  },

  whatsappCredits: {
    overview: (month?: string) => request<WaCreditsOverview>('waCreditsOverview', month ? { month } : {}),
    balance: () => request<{ available: number; low: boolean; finished: boolean }>('waCreditsBalance', {}),
  },

  whatsappDirect: {
    get: () => request<WaDirectView>('waDirectGet', {}, { timeoutMs: 30000 }),
    profile: () => request<WaProfileView>('waDirectProfileGet', {}, { timeoutMs: 45000 }),
    saveProfile: (d: { about: string; address: string; description: string; email: string; websites: string[]; vertical: string; base: WaProfileView['profile']; photo?: { name: string; mime: string; base64: string } }) => request<WaProfileView>('waDirectProfileSave', d, { timeoutMs: 90000 }),
    requestName: (name: string) => request<WaProfileView>('waDirectNameRequest', { name }, { timeoutMs: 45000 }),
    finishName: (pin: string) => request<WaProfileView>('waDirectNameFinish', { pin }, { timeoutMs: 45000 }),
    connect: (d: { phoneNumberId: string; wabaId: string; token: string; pin: string }) => request<{ displayPhone: string; verifiedName: string; webhookSubscribed: boolean }>('waDirectConnect', d, { timeoutMs: 90000 }),
    finishSignup: (d: { code: string; wabaId: string; phoneNumberId: string; keepApp: boolean }) => request<{ displayPhone: string; verifiedName: string; webhookSubscribed: boolean }>('waDirectFinishSignup', d, { timeoutMs: 90000 }),
    pastChats: () => request<unknown>('waDirectPastChats', {}, { timeoutMs: 45000 }),
    permanentAccess: () => request<{ ok: true }>('waDirectPermanentAccess', {}, { timeoutMs: 45000 }),
    disconnect: () => request<{ ok: true }>('waDirectDisconnect', {}),
    syncTemplates: () => request<{ templates: number }>('waDirectSyncTemplates', {}, { timeoutMs: 60000 }),
    createTemplate: (d: { name: string; category: string; language: string; body: string; footer: string; examples: string[]; headerMedia?: string; sample?: { name: string; mime: string; base64: string } }) => request<{ status: string }>('waDirectCreateTemplate', d, { timeoutMs: 30000 }),
    deleteTemplate: (name: string) => request<{ ok: true }>('waDirectDeleteTemplate', { name }, { timeoutMs: 30000 }),
    approvedTemplates: () => request<WaDirectTemplate[]>('waDirectApprovedTemplates', {}),
  },

  calls: {
    list: (leadId?: string) => request<CallRecord[]>('getCalls', { leadId: leadId || '' }),
    log: (call: Partial<CallRecord>) => request<CallRecord>('logCall', { data: call }),
    update: (id: string, patch: Partial<CallRecord>) => request<CallRecord>('updateCall', { id, data: patch }),
    uploadRecording: (callId: string, name: string, mime: string, base64: string) =>
      request<CallRecord>('uploadCallRecording', { callId, name, mime, base64 }, { timeoutMs: 180000 }),
    transcribe: (callId: string) => request<CallRecord>('transcribeCall', { callId }, { timeoutMs: 180000 }),
    summarize: (callId: string) => request<CallRecord>('summarizeCall', { callId }, { timeoutMs: 120000 }),
    /** An older one-paragraph transcript, split into Sales Executive / Customer turns. */
    splitTranscript: (callId: string) => request<CallRecord>('splitCallTranscript', { callId }, { timeoutMs: 120000 }),
  },

  ai: {
    chat: (payload: { contents: any[]; systemInstruction?: string; tools?: any[]; model?: string; toolConfig?: any }) =>
      request<{ candidates: any[]; model: string }>('aiChat', payload, { timeoutMs: 90000 }),
    reframe: (text: string) => request<{ result: string }>('aiReframe', { text }, { timeoutMs: 45000 }),
    transcribe: (audioBase64: string, mimeType: string) => request<{ transcription: string }>('aiTranscribe', { audioBase64, mimeType }, { timeoutMs: 120000 }),
    summarizeLead: (leadId: string) => request<{ summary: string }>('aiSummarizeLead', { leadId }, { timeoutMs: 60000 }),
    test: () => request<{ ok: boolean; message: string; model: string }>('aiTest', {}, { timeoutMs: 45000 }),
  },

  settings: {
    get: () => request<ServerSettings>('getSettings'),
    update: (patch: Partial<ServerSettings>) => request<ServerSettings>('updateSettings', { data: patch }),
    setSecret: (key: 'GEMINI_API_KEY' | 'CHAT360_API_KEY' | 'CHAT360_LOGIN_PASSWORD' | 'CHAT360_WEBHOOK_SECRET' | 'TELEPHONY_WEBHOOK_SECRET' | 'JUSTCONNECT_API_KEY' | 'JUSTCONNECT_WEBHOOK_SECRET', value: string) =>
      request<ServerSettings>('setSecret', { key, value }),
    users: {
      list: () => request<UserAccount[]>('listUsers'),
      save: (user: Partial<UserAccount> & { password?: string }) => request<UserAccount & { temporaryPassword?: string }>('saveUser', { data: user }),
      remove: (id: string) => request<void>('deleteUser', { id }),
      resetPassword: (id: string, newPassword: string) => request<void>('resetPassword', { id, newPassword }),
      /** Devices each person is signed in on; an admin signs one (or all) out. */
      sessionCounts: () => request<Record<string, number>>('sessionCounts', {}),
      sessions: (userId: string) => request<DeviceSession[]>('userSessions', { userId }),
      endSessions: (userId: string, id?: string) => request<DeviceSession[]>('endUserSessions', { userId, id }),
    },
    saveReportSnapshot: (payload: { title: string; range: string; rows: Array<Record<string, any>> }) =>
      request<{ url: string }>('saveReportSnapshot', payload, { timeoutMs: 60000 }),
    audit: (limit = 200) => request<any[]>('getAuditLog', { limit }),
    errors: (limit = 100) => request<any[]>('getErrorLog', { limit }),
  },

  /** Lead sources (website forms / webhooks → leads). Viewing needs `settings.view`, managing `settings.edit`; plan feature `websiteApi`. */
  leadSources: {
    list: () => request<LsRes<'listLeadSources'>>('listLeadSources', {}),
    create: (data: LsReq<'createLeadSource'>) => request<LsRes<'createLeadSource'>>('createLeadSource', data),
    update: (id: string, patch: LsReq<'updateLeadSource'>['patch']) => request<LsRes<'updateLeadSource'>>('updateLeadSource', { id, patch }),
    rotateKey: (id: string) => request<LsRes<'rotateLeadSourceKey'>>('rotateLeadSourceKey', { id }),
    remove: (id: string) => request<LsRes<'deleteLeadSource'>>('deleteLeadSource', { id }),
    log: (opts: LsReq<'listInboundLog'> = {}) => request<LsRes<'listInboundLog'>>('listInboundLog', opts),
    retry: (id: string) => request<LsRes<'retryInbound'>>('retryInbound', { id }),
    /** Map a sample payload with the source's settings without saving anything. */
    preview: (id: string, payload: Record<string, unknown>) => request<LsRes<'previewLeadSource'>>('previewLeadSource', { id, payload }),
  },

  /** Google Sheets (plan feature `googleSheets`; view settings.view, manage settings.edit). Imports are lead sources of type 'google_sheet'. */
  sheets: {
    googleStatus: () => request<ShRes<'googleStatus'>>('googleStatus', {}),
    /** Title, tabs and header row of a sheet (claims nothing). Google can be slow — generous timeout. */
    checkSheet: (data: ShReq<'checkSheet'>) => request<ShRes<'checkSheet'>>('checkSheet', data, { timeoutMs: 60000 }),
    /** Google accounts connected with "Connect with Google" (OAuth). */
    connections: () => request<ShRes<'listGoogleConnections'>>('listGoogleConnections', {}),
    /** Revokes the token at Google; CONFLICT while imports/exports use it unless `force` (which pauses them). */
    disconnectConnection: (id: string, force?: boolean) => request<ShRes<'disconnectGoogleConnection'>>('disconnectGoogleConnection', { id, ...(force ? { force: true } : {}) }, { timeoutMs: 60000 }),
    syncImport: (sourceId: string) => request<ShRes<'syncSheetImport'>>('syncSheetImport', { sourceId }, { timeoutMs: 120000 }),
    listExports: () => request<ShRes<'listSheetExports'>>('listSheetExports', {}),
    createExport: (data: ShReq<'createSheetExport'>) => request<ShRes<'createSheetExport'>>('createSheetExport', data, { timeoutMs: 60000 }),
    updateExport: (id: string, patch: ShReq<'updateSheetExport'>['patch'] & { auth?: SheetAuth }) => request<ShRes<'updateSheetExport'>>('updateSheetExport', { id, patch }),
    removeExport: (id: string) => request<ShRes<'deleteSheetExport'>>('deleteSheetExport', { id }),
    runExport: (id: string) => request<ShRes<'runSheetExport'>>('runSheetExport', { id }, { timeoutMs: 120000 }),
  },

  /** Meta (Facebook / Instagram) Lead Ads (plan feature `metaLeads`; view settings.view, manage settings.edit). Each Page is a lead source of type 'meta'. */
  meta: {
    status: () => request<MtRes<'metaStatus'>>('metaStatus', {}),
    /** Pages from a finished Facebook login (the `metaConnect` id of the redirect). */
    pending: (pendingId: string) => request<MtRes<'getMetaPendingConnection'>>('getMetaPendingConnection', { pendingId }, { timeoutMs: 60000 }),
    /** One lead source per chosen Page (subscribes the app to each Page — Facebook can be slow). */
    connect: (data: MtReq<'connectMetaPages'>) => request<MtRes<'connectMetaPages'>>('connectMetaPages', data, { timeoutMs: 120000 }),
    check: (sourceId: string) => request<MtRes<'checkMetaSource'>>('checkMetaSource', { sourceId }, { timeoutMs: 60000 }),
    backfill: (sourceId: string, days?: number) => request<MtRes<'backfillMetaSource'>>('backfillMetaSource', { sourceId, ...(days ? { days } : {}) }, { timeoutMs: 180000 }),
    disconnect: (sourceId: string) => request<MtRes<'disconnectMetaSource'>>('disconnectMetaSource', { sourceId }, { timeoutMs: 60000 }),
    /** Facebook sync page; compare = read the forms from Facebook (slower). */
    syncReport: (compare = false) => request<MtRes<'metaSyncReport'>>('metaSyncReport', { compare }, { timeoutMs: compare ? 120000 : 30000 }),
    retryLeads: () => request<MtRes<'retryMetaLeads'>>('retryMetaLeads', {}, { timeoutMs: 90000 }),
  },

  /** Retired Developer Mode actions — kept for API compatibility; the server answers with an explanatory error. */
  /** The company's Project Library (null content = the library built into the app). Saving is for admins and the chosen editors. */
  /** Social inbox: Facebook / Instagram comments and messages, Google reviews (plan feature socialInbox). */
  inbox: {
    list: (filter: { platform?: InboxPlatform | ''; kind?: string; limit?: number; parent?: string } = {}) => request<{ threads: InboxThread[]; unread: number; hasMore: boolean; peopleNote: string }>('listInbox', filter),
    syncOld: () => request<{ added: number; conversations: number; posts: number; partial: boolean; postsImported: number; errors: Array<{ account: string; message: string }> }>('syncOldInbox', {}, { timeoutMs: 290000 }),
    thread: (thread: string) => request<{ thread: string; post: InboxPost | null; items: InboxMessage[] }>('getInboxThread', { thread }),
    reply: (thread: string, text: string) => request<{ ok: true }>('replyInbox', { thread, text }, { timeoutMs: 30000 }),
    aiReply: (thread: string) => request<{ draft: string }>('inboxAiReply', { thread }, { timeoutMs: 45000 }),
    people: (threads: string[], force = false) => request<{ people: Array<{ thread: string; name: string; username: string; picture: string; reason: string }> }>('refreshInboxPeople', { threads, force }, { timeoutMs: 30000 }),
    markRead: (thread: string, read = true) => request<{ ok: true }>('markInboxRead', { thread, read }),
    createLead: (d: { thread: string; name: string; phone: string; email?: string }) => request<{ leadId: string }>('inboxCreateLead', d),
    refresh: () => request<{ reviews: number }>('refreshInbox', {}, { timeoutMs: 60000 }),
  },
  socialAccounts: {
    get: () => request<SocialAccountsView>('getSocialAccounts'),
    disconnectPage: (pageId: string) => request<SocialAccountsView>('disconnectSocialPage', { pageId }),
  },
  posts: {
    reschedule: (id: string, scheduledAt: string) => request<SocialPost>('reschedulePost', { id, scheduledAt }),
    list: (range: { from?: string; to?: string; statuses?: string[]; skip?: number; limit?: number; q?: string; account?: string } = {}) => request<{ posts: SocialPost[]; targets: PostTargetOption[]; hasMore: boolean }>('listPosts', range),
    instagramProfile: (account: string, refresh = false) => request<InstagramProfile>('getInstagramProfile', { account, refresh }, { timeoutMs: 60000 }),
    facebookProfile: (account: string, refresh = false) => request<FacebookProfile>('getFacebookProfile', { account, refresh }, { timeoutMs: 60000 }),
    editPublished: (id: string, text: string, target?: string) => request<SocialPost>('editPublishedPost', { id, text, target }, { timeoutMs: 60000 }),
    deletePublished: (id: string, targets: string[]) => request<{ post: SocialPost; deleted: string[]; failed: Array<{ key: string; name: string; error: string; url: string }>; alreadyGone: string[] }>('deletePublishedPost', { id, targets, confirm: true }, { timeoutMs: 120000 }),
    create: (d: { text: string; link?: string; imageFileIds?: string[]; targets: string[]; scheduledAt?: string; draft?: boolean; texts?: Record<string, string>; firstComment?: string; postType?: PostType; videoFileId?: string }) => request<SocialPost>('createPost', d, { timeoutMs: 120000 }),
    update: (d: { id: string; text: string; link?: string; imageFileIds?: string[]; targets: string[]; scheduledAt?: string; draft?: boolean; texts?: Record<string, string>; firstComment?: string; postType?: PostType; videoFileId?: string }) => request<SocialPost>('updatePost', d, { timeoutMs: 120000 }),
    retry: (id: string) => request<SocialPost>('retryPost', { id }, { timeoutMs: 120000 }),
    syncOld: () => request<{ imported: number; updated: number; skipped: number; errors: Array<{ account: string; message: string }>; warnings: string[]; removed?: number }>('syncOldPosts', {}, { timeoutMs: 280000 }),
    comments: (id: string) => request<{ comments: Array<{ id: string; author: string; text: string; at: string }> }>('getPostComments', { id }, { timeoutMs: 60000 }),
    remove: (id: string) => request<{ ok: true }>('deletePost', { id }),
    uploadVideoPart: (uploadId: string, index: number, base64: string) => request<{ ok: true }>('uploadPostVideoPart', { uploadId, index, base64 }, { timeoutMs: 120000 }),
    finishVideo: (d: { uploadId: string; parts: number; name: string; mime: string }) => request<{ fileId: string; previewUrl: string }>('finishPostVideo', d, { timeoutMs: 180000 }),
    discardVideo: (fileId: string) => request<{ ok: true }>('discardPostVideo', { fileId }),
    insights: (d: { days: number; account?: string; refresh?: boolean }) => request<InsightsOverview>('getSocialInsights', d, { timeoutMs: 60000 }),
    followerHistory: () => request<FollowerHistory>('followerHistory', {}),
    snapshotFollowersNow: () => request<FollowerHistory & { written: number }>('snapshotFollowersNow', {}, { timeoutMs: 60000 }),
    postInsights: (id: string) => request<{ targets: Array<{ key: string; kind: string; name: string; metrics: InsightValue[]; refused: string[] }> }>('getPostInsights', { id }, { timeoutMs: 60000 }),
    get: (id: string) => request<{ post: SocialPost }>('getPost', { id }),
    uploadImage: (d: { name: string; mime: string; base64: string }) => request<{ fileId: string; previewUrl: string }>('uploadPostImage', d, { timeoutMs: 60000 }),
  },
  pipeline: {
    share: () => request<PipelineShare>('getPipelineShare'),
    setShare: (enabled: boolean) => request<PipelineShare>('setPipelineShare', { enabled }),
    rotate: () => request<PipelineShare>('rotatePipelineShareToken'),
  },
  dataApi: {
    keys: () => request<ReadKeyRow[]>('listReadKeys'),
    createKey: (label: string) => request<{ key: string; row: ReadKeyRow }>('createReadKey', { label }),
    revokeKey: (id: string) => request<ReadKeyRow[]>('revokeReadKey', { id }),
  },
  connectedAccounts: {
    list: () => request<ConnectedAccount[]>('getConnectedAccounts'),
    health: () => request<ConnectorHealth[]>('getConnectorHealth'),
  },
  clientReport: {
    share: () => request<ClientReportShareView>('getClientReportShare', {}),
    setShare: (d: { enabled: boolean; emailMonthly: boolean; recipients: string[] }) => request<ClientReportShareView>('setClientReportShare', d),
    rotateToken: () => request<ClientReportShareView>('rotateClientReportShareToken', {}),
  },
  competitors: {
    list: () => request<{ competitors: CompetitorView[]; checkers: Array<{ id: string; name: string }>; checkEveryDays: number }>('listCompetitors'),
    save: (d: { id?: string; name: string; pageName: string; website: string; area: string; assignedToId: string }) => request<{ id: string }>('saveCompetitor', d),
    remove: (id: string) => request<{ ok: true }>('deleteCompetitor', { id }),
    recordCheck: (id: string, platform: 'meta' | 'google', status: 'running' | 'not_running') => request<{ ok: true }>('recordCompetitorCheck', { id, platform, status }),
    saveAd: (d: { competitorId: string; platform: string; link: string; offer: string; project: string; price: string; format: string; note: string; seenOn: string; active: boolean; startedOn: string; placements: string[]; image?: { name: string; mime: string; base64: string } }) => request<{ id: string }>('saveCompetitorAd', d, { timeoutMs: 60000 }),
    removeAd: (id: string) => request<{ ok: true }>('deleteCompetitorAd', { id }),
    setAdActive: (id: string, active: boolean) => request<{ ok: true }>('setCompetitorAdActive', { id, active }),
  },
  partners: {
    list: () => request<{ partners: ChannelPartner[] }>('listPartners'),
    get: (id: string) => request<ChannelPartner>('getPartner', { id }),
    save: (d: { id?: string; name: string; firm?: string; phone?: string; email?: string; pan?: string; gst?: string; reraId?: string; defaultRate?: number; slabs?: CommissionSlab[]; status?: 'Active' | 'Suspended'; notes?: string }) => request<ChannelPartner>('savePartner', d),
    setStatus: (id: string, status: 'Active' | 'Suspended') => request<ChannelPartner>('setPartnerStatus', { id, status }),
    remove: (id: string) => request<{ ok: true }>('deletePartner', { id }),
    leads: (cpId: string) => request<{ leads: PartnerLeadRow[] }>('partnerLeads', { cpId }),
    commissions: (cpId: string) => request<{ commissions: CommissionRow[]; totalAccrued: number }>('partnerCommissions', { cpId }),
    summary: () => request<{ rows: Array<{ cpId: string; name: string; bookings: number; accrued: number }>; totalAccrued: number }>('commissionSummary'),
    checkRegistration: (phone: string) => request<CpRegistration>('checkCpRegistration', { phone }),
    findLeads: (query: string) => request<{ leads: Array<{ id: string; name: string; phone: string; stage: string; partnerId: string }> }>('findLeadsForPartner', { query }),
    attributeLead: (leadId: string, cpId: string) => request<{ ok: true; leadId: string; partnerId: string }>('attributeLeadToPartner', { leadId, cpId }),
    unattributeLead: (leadId: string) => request<{ ok: true }>('unattributeLead', { leadId }),
    recompute: (cpId: string) => request<{ updated: number }>('recomputePartnerCommissions', { cpId }),
  },
  roles: {
    get: () => request<{ config: RoleAccessConfig }>('getRoleAccess'),
    save: (config: RoleAccessConfig) => request<{ config: RoleAccessConfig }>('saveRoleAccess', { config }),
  },
  drip: {
    get: () => request<DripOverview>('getDrip'),
    save: (d: { id?: string; name: string; sources: string[]; stages: string[]; onCall: boolean; hoursFrom: number; hoursTo: number; dailyLimit: number; stopOnVisit: boolean; steps: DripStepInput[] }) => request<{ id: string }>('saveDripCampaign', d),
    test: (d: { id: string; phone: string; email: string }) => request<{ results: Array<{ step: number; channel: string; ok: boolean; message: string }>; passed: boolean }>('testDripCampaign', d, { timeoutMs: 120000 }),
    setStatus: (id: string, status: 'active' | 'paused' | 'archived') => request<{ ok: true; enrolled?: number }>('setDripStatus', { id, status }),
    activity: (id: string) => request<DripActivity>('getDripActivity', { id }),
    stopLead: (id: string, leadId: string) => request<{ ok: true }>('stopDripLead', { id, leadId }),
    retryFailed: (id: string) => request<{ resent: number; failed: number; skipped: number }>('retryDripFailed', { id }, { timeoutMs: 120000 }),
    saveEmail: (d: { host: string; port: number; user: string; pass: string; fromName: string; fromEmail: string }) => request<{ ok: true }>('saveDripEmail', d, { timeoutMs: 30000 }),
  },
  businessProfile: {
    get: (d: { location?: string; refresh?: boolean }) => request<BusinessProfileData>('getBusinessProfile', d, { timeoutMs: 60000 }),
    performance: (d: { preset?: string; location?: string; refresh?: boolean }) => request<BusinessPerformance>('getBusinessPerformance', d, { timeoutMs: 60000 }),
    update: (d: { location: string; version: string; changes: Partial<ProfileEdit>; validateOnly: boolean; confirm: boolean }) => request<{ validated: boolean; changed: string[]; profile: BusinessProfileData | null }>('updateBusinessProfile', d, { timeoutMs: 60000 }),
    categories: (q: string, regionCode: string) => request<Array<{ name: string; displayName: string }>>('searchBusinessCategories', { q, regionCode }),
    photos: (location: string) => request<BusinessPhotos>('getBusinessPhotos', { location }, { timeoutMs: 60000 }),
    reviews: (d: { location: string; order?: string; page?: string }) => request<BusinessReviews>('getBusinessReviews', d, { timeoutMs: 60000 }),
    locations: (refresh = false) => request<BusinessLocationsView>('getBusinessLocations', { refresh }, { timeoutMs: 120000 }),
    selection: () => request<GbpSelectionView>('getGbpSelection'),
    setSelection: (names: string[]) => request<GbpSelectionView>('setGbpSelection', { names }),
    allReviews: (d: { unansweredOnly?: boolean; limit?: number } = {}) => request<AllLocationReviews>('allLocationReviews', d, { timeoutMs: 180000 }),
    replyReview: (location: string, reviewId: string, comment: string) => request<{ ok: true }>('replyBusinessReview', { location, reviewId, comment }, { timeoutMs: 60000 }),
    aiDraftReply: (d: { stars: number; comment?: string; author?: string }) => request<{ reply: string }>('aiDraftReviewReply', d, { timeoutMs: 45000 }),
    reviewAutoReply: () => request<{ enabled: boolean; minStars: number }>('getReviewAutoReply', {}),
    setReviewAutoReply: (d: { enabled: boolean; minStars: number }) => request<{ enabled: boolean; minStars: number }>('setReviewAutoReply', d),
    deleteReply: (location: string, reviewId: string) => request<{ ok: true }>('deleteBusinessReply', { location, reviewId, confirm: true }, { timeoutMs: 60000 }),
    addPhoto: (d: { location: string; category: string; name: string; mime: string; base64: string }) => request<BusinessPhoto>('addBusinessPhoto', d, { timeoutMs: 120000 }),
    deletePhoto: (location: string, name: string) => request<{ ok: true }>('deleteBusinessPhoto', { location, name, confirm: true }, { timeoutMs: 60000 }),
  },
  searchConsole: {
    get: () => request<SearchConsoleView>('getSearchConsole'),
    save: (siteUrl: string) => request<SearchConsoleView>('saveSearchConsole', { siteUrl }),
    refresh: () => request<SearchConsoleView>('refreshSearchConsole', {}, { timeoutMs: 60000 }),
    disconnect: () => request<SearchConsoleView>('disconnectSearchConsole'),
    performance: (d: SearchQuery) => request<SearchPerformance>('getSearchPerformance', d, { timeoutMs: 60000 }),
    sitemaps: () => request<{ sitemaps: SearchSitemap[]; sitemapsError: string; siteUrl: string; error: string }>('getSearchSitemaps'),
    inspect: (url: string) => request<UrlInspection>('inspectSearchUrl', { url }, { timeoutMs: 60000 }),
    indexing: () => request<IndexingSummary>('getSearchIndexing'),
    checkIndexing: () => request<IndexingSummary & { justChecked: number; note: string; more: boolean }>('checkSearchIndexing', {}, { timeoutMs: 280000 }),
  },
  analytics: {
    report: (d: { report: string; dimension?: string; preset?: string; from?: string; to?: string; compare?: boolean; refresh?: boolean }) => request<AnalyticsReport>('getAnalyticsReport', d, { timeoutMs: 60000 }),
    get: (days: 7 | 30 | 90, refresh = false) => request<WebsiteAnalytics>('getWebsiteAnalytics', { days, refresh }, { timeoutMs: 60000 }),
  },
  ads: {
    meta: (d: { level: MetaAdsLevel; preset?: string; since?: string; until?: string; compareSince?: string; compareUntil?: string }) => request<MetaAdsResult>('listMetaAds', d, { timeoutMs: 60000 }),
    setMetaStatus: (id: string, name: string, status: 'ACTIVE' | 'PAUSED') => request<{ ok: true }>('setCampaignStatus', { platform: 'meta', id, name, status }),
    setMetaBudget: (id: string, name: string, daily: number) => request<{ ok: true }>('setCampaignBudget', { platform: 'meta', id, name, daily }),
    list: () => request<{ campaigns: AdCampaign[]; errors: Partial<Record<'meta' | 'google', string>>; alerts: { enabled: boolean; minSpend: number } }>('listAdCampaigns', {}, { timeoutMs: 60000 }),
    setStatus: (c: AdCampaign, status: 'ACTIVE' | 'PAUSED') => request<{ ok: true }>('setCampaignStatus', { platform: c.platform, id: c.id, name: c.name, status }),
    setBudget: (c: AdCampaign, daily: number) => request<{ ok: true }>('setCampaignBudget', { platform: c.platform, id: c.id, name: c.name, budgetRef: c.budgetRef, daily }),
    saveAlerts: (d: { enabled: boolean; minSpend: number }) => request<{ enabled: boolean; minSpend: number }>('saveAdAlerts', d),
  },
  linkedin: {
    get: () => request<LinkedInView>('getLinkedIn'),
    save: (d: { orgUrn?: string; leadAccount?: string }) => request<LinkedInView>('saveLinkedIn', d),
    disconnect: () => request<LinkedInView>('disconnectLinkedIn'),
    syncLeads: () => request<{ received: number; created: number }>('syncLinkedInLeads', {}, { timeoutMs: 120000 }),
  },
  pinterest: {
    get: () => request<PinterestView>('getPinterest'),
    save: (d: { boardId: string }) => request<PinterestView>('savePinterest', d),
    disconnect: () => request<PinterestView>('disconnectPinterest'),
  },
  /** Google Ads, GA4 and Business Profile (plan features googleConversions, googleAdsSpend, socialInbox, socialPosts, adsControl). */
  googleMarketing: {
    get: () => request<GoogleMarketingView>('getGoogleMarketing'),
    save: (d: { adsCustomerId?: string; adsConversions?: { enabled: boolean; actions: Record<string, string> }; ga4?: { enabled: boolean; measurementId: string; apiSecret?: string }; gbpLocation?: string; ga4PropertyId?: string }) => request<GoogleMarketingView>('saveGoogleMarketing', d),
    refresh: () => request<GoogleMarketingView>('refreshGoogleMarketing', {}, { timeoutMs: 60000 }),
    conversionActions: () => request<Array<{ resourceName: string; name: string; type: string }>>('listGoogleConversionActions', {}, { timeoutMs: 60000 }),
    disconnect: () => request<GoogleMarketingView>('disconnectGoogleMarketing'),
    testGa4: () => request<{ ok: boolean; message: string }>('testGa4', {}, { timeoutMs: 30000 }),
    syncSpend: () => request<GoogleMarketingView>('syncGoogleSpend', {}, { timeoutMs: 120000 }),
  },
  /** The events sent to ad platforms and the steps that send them (shared by Meta and Google). */
  conversionRules: {
    get: () => request<{ rules: AdConversionRule[] }>('getConversionRules'),
    save: (rules: AdConversionRule[]) => request<{ rules: AdConversionRule[] }>('saveConversionRules', { rules }),
  },
  /** Lead results to the company's Meta dataset (plan feature adConversions). The token is write-only. */
  adConversions: {
    get: () => request<AdConversionsView>('getAdConversions'),
    save: (d: { enabled?: boolean; datasetId?: string; token?: string; clearToken?: boolean; testCode?: string; rules?: AdConversionRule[] }) => request<AdConversionsView>('saveAdConversions', d),
    test: (testCode?: string) => request<{ ok: boolean; message: string }>('testAdConversion', { testCode }, { timeoutMs: 30000 }),
    sendRecent: (preview: boolean) => request<{ found: number; byEvent: Record<string, number>; sent: number; left: number; results: Record<string, number> }>('sendRecentAdConversions', { preview }, { timeoutMs: 280000 }),
    chooseDataset: (datasetId: string) => request<AdConversionsView>('chooseAdConversionDataset', { datasetId }),
    disconnect: () => request<AdConversionsView>('disconnectAdConversions'),
    /** Read Meta ad spend now (also runs every morning). */
    syncSpend: () => request<AdConversionsView>('syncAdSpend', {}, { timeoutMs: 120000 }),
    saveSpendAccounts: (accounts: string[]) => request<AdConversionsView>('saveAdSpendAccounts', { accounts }),
  },
  library: {
    get: () => request<LibraryResponse>('libraryGet'),
    /** `baseUpdatedAt`: when the library being edited was saved; the server refuses if someone saved since. */
    save: (content: LibraryContent | null, baseUpdatedAt?: string) => request<LibraryResponse>('librarySave', { content, baseUpdatedAt }),
    /** Admins: who else may edit the library (e-mails of active users). */
    setEditors: (emails: string[]) => request<LibraryResponse>('librarySetEditors', { emails }),
    /** One ~3 MB piece of a file being added (pieces keep each request under the host's size limit). */
    uploadPart: (uploadId: string, index: number, base64: string) => request<{ ok: boolean }>('libraryUploadPart', { uploadId, index, base64 }, { timeoutMs: 120000 }),
    /** Read the uploaded file into a new library document. */
    importFile: (d: { uploadId: string; parts: number; name: string; mime: string; title?: string; category?: string }) =>
      request<LibraryResponse & { added: { id: string; title: string; chapters: number; passages: number } }>('libraryImport', d, { timeoutMs: 300000 }),
  },

  dev: {
    status: () => request<{ apiEnabled: boolean; scriptId: string; deploymentId?: string; message?: string; canDeploy: boolean; protectedFiles?: string[]; autoDeploy?: boolean }>('devStatus'),
    listModules: () => request<DevModule[]>('devListModules'),
    getModule: (name: string) => request<DevModule>('devGetModule', { name }),
    validate: (name: string, source: string) => request<{ ok: boolean; errors: Array<{ line?: number; message: string }> }>('devValidate', { name, source }),
    save: (name: string, source: string, note?: string) => request<{ version: CodeVersion; deployed?: boolean; message?: string }>('devSaveModule', { name, source, note }, { timeoutMs: 90000 }),
    deploy: (description?: string) => request<{ versionNumber: number; deploymentId: string; message: string }>('devDeploy', { description }, { timeoutMs: 90000 }),
    versions: (file?: string) => request<CodeVersion[]>('devListVersions', { file: file || '' }),
    rollback: (versionId: string) => request<{ message: string; version: CodeVersion }>('devRollback', { versionId }, { timeoutMs: 90000 }),
  },
};

export type Api = typeof api;
