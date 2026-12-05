/**
 * The CRM screens: one App Router route each (`app/(crm)/<view>/page.tsx`).
 *
 * `viewAllowed` is the single rule for "may this user open this screen?" — the server pages call it
 * before rendering (a typed or bookmarked URL redirects to the dashboard) and the sidebar uses it to
 * hide entries, so both always agree.
 */
import { hasFeature, sectorLabel, type FeatureName } from './features';
import type { Permission } from './rbac';

export type ViewId =
  | 'today' | 'dashboard' | 'mis' | 'performance' | 'leads' | 'segments' | 'kanban' | 'followups' | 'tasks' | 'inventory' | 'chat360' | 'calls' | 'teamchat'
  | 'documents' | 'templates' | 'reports' | 'clientreport' | 'audit' | 'settings' | 'inbox' | 'posts' | 'ads' | 'analytics' | 'searchconsole' | 'businessprofile' | 'dripcampaigns' | 'whatsappcampaigns' | 'whatsappcredits' | 'chatbots' | 'botanalytics' | 'webchat' | 'competitors' | 'partners' | 'callbot';

export const VIEW_IDS: ViewId[] = ['today', 'dashboard', 'mis', 'performance', 'leads', 'segments', 'kanban', 'followups', 'tasks', 'inventory', 'chat360', 'calls', 'teamchat', 'documents', 'templates', 'reports', 'clientreport', 'audit', 'settings', 'inbox', 'posts', 'ads', 'analytics', 'searchconsole', 'businessprofile', 'dripcampaigns', 'whatsappcampaigns', 'whatsappcredits', 'chatbots', 'botanalytics', 'webchat', 'competitors', 'partners', 'callbot'];

export const DEFAULT_VIEW: ViewId = 'dashboard';

/** Page headings (top bar) and browser-tab titles. */
export const VIEW_TITLES: Record<ViewId, string> = {
  today: 'Today', dashboard: 'Dashboard', mis: 'Sales MIS', performance: 'YTD / MTD', leads: 'All Leads', segments: 'Client Segments', kanban: 'Enquiry Status', followups: 'Follow-ups', tasks: 'Tasks & Notes',
  inventory: 'Inventory', chat360: 'WhatsApp', calls: 'Call History', teamchat: 'Team Chat', documents: 'Documents', templates: 'Templates', reports: 'Reports', audit: 'Audit Log', settings: 'Settings',
  inbox: 'Social Inbox', posts: 'Post Scheduler', ads: 'Ads Manager', analytics: 'Website Analytics', searchconsole: 'Search Console', businessprofile: 'Business Profile', dripcampaigns: 'Drip Campaigns', whatsappcampaigns: 'WhatsApp Campaigns', whatsappcredits: 'WhatsApp Credits', chatbots: 'Chatbots', botanalytics: 'Bot Analytics', webchat: 'Live Chat', competitors: 'Competitor Ads', partners: 'Channel Partners', clientreport: 'Client Report', callbot: 'AI Caller',
};

export const viewHref = (view: ViewId) => `/${view}`;

/**
 * A screen's title in the words of the company's sector (Leads → Patients/Students, Inventory → Rooms/Vehicles,
 * Channel Partners → Referrers/Agents). Falls back to VIEW_TITLES for every other screen. Used by the sidebar and
 * the top bar so navigation and the page header always agree.
 */
export function viewTitle(view: ViewId, sector: string | null | undefined, fallback?: string): string {
  if (view === 'leads') return `All ${sectorLabel(sector, 'leads')}`;
  if (view === 'inventory') return sectorLabel(sector, 'inventory');
  if (view === 'partners') return sectorLabel(sector, 'partners');
  return fallback || VIEW_TITLES[view];
}

/** Where each person starts after signing in. The Dashboard is openable by every role. */
export function homeViewFor(_role: string | undefined | null): ViewId {
  return 'dashboard';
}

/** `/leads` → 'leads'; anything else (including nested paths) → null. */
export function viewFromPath(pathname: string | null | undefined): ViewId | null {
  const parts = String(pathname || '').split('/').filter(Boolean);
  if (parts.length !== 1) return null;
  const v = decodeURIComponent(parts[0]).toLowerCase() as ViewId;
  return VIEW_IDS.includes(v) ? v : null;
}

type SettingsLike = { features?: Record<string, boolean> | null } | null | undefined;

/** Plan feature + permission a screen needs (the same rules the sidebar shows entries by). */
export function viewAllowed(view: ViewId, settings: SettingsLike, can: (p: Permission) => boolean): boolean {
  const on = (name: FeatureName) => hasFeature(settings, name);
  if (!can(`view.${view}`)) return false; // hidden from this role (Settings › Roles & access)
  switch (view) {
    case 'chat360': return (on('chat360') || on('whatsappDirect')) && can('chat.view');
    case 'calls': return on('calls') && can('calls.view');
    case 'inventory': return on('inventory') && can('inventory.view');
    case 'segments': return on('segments');
    case 'documents': return on('documents');
    case 'templates': return on('templates');
    case 'reports': return on('reports') && can('reports.view');
    case 'clientreport': return can('reports.view');
    case 'audit': return can('audit.view');
    case 'inbox': return on('socialInbox') && can('chat.view');
    case 'posts': return on('socialPosts') && can('marketing.posts');
    case 'ads': return on('adsControl') && can('leads.viewAll');
    case 'analytics': return on('websiteAnalytics') && can('reports.view');
    case 'searchconsole': return on('searchConsole') && can('reports.view');
    case 'businessprofile': return on('businessProfile') && can('reports.view');
    case 'dripcampaigns': return on('dripCampaigns') && can('marketing.drip');
    case 'whatsappcredits': return on('whatsappCredits') && can('reports.credits');
    case 'whatsappcampaigns': return on('whatsappCampaigns') && can('marketing.campaigns');
    case 'chatbots': return on('whatsappBots') && can('marketing.bots');
    case 'callbot': return on('aiCopilot') && can('marketing.bots');
    case 'botanalytics': return on('whatsappBots') && can('marketing.bots');
    case 'webchat': return (on('whatsappBots') || on('socialInbox')) && can('marketing.bots');
    case 'competitors': return on('competitorAds') && can('leads.viewAll');
    case 'partners': return on('channelPartners') && can('partners.view');
    default: return true;
  }
}
