/**
 * System actions: health, first-run setup, auth, bootstrap, events, settings, users, logs.
 * (Router_bootstrap and the settings/users entries of apps-script/04_Router.gs.)
 *
 * The eight Developer Mode actions (devStatus … devRollback) were removed with live code editing:
 * code changes now go through Git → CI → Vercel. They answer with a clear message so an old
 * browser tab cannot break.
 */
import type { ActionMap } from '../core/actions';
import {
  auditList, auditLog, can, changePassword, createUser, Ctx, deleteUser, endUserSessions, findUserById, hasUsers, listUserSessions, listUsers, login, logout, normalizeRole, sessionCounts, touchSession, totpDisable, totpEnable, totpSetup, updateProfile, updateUser,
} from '../core/auth';
import { CFG } from '../core/config';
import { currentTenant } from '../core/tenant';
import { getVersion, isTestMode } from '../core/db';
import { fail } from '../core/errors';
import { eventsSince, lastEventId, listErrors, logError } from '../core/events';
import { createFirstAdmin, getSettings, setSecret, settingsPublic, updateSettings } from '../core/settings';
import { nowIso, truncate } from '../core/utils';
import { getAllLeads, getLeadsConfig } from './leads';
import { getAllTasks } from './tasks';
import { getUnitsFor } from './inventory';
import { listRecords } from './records';
import { filterByLead } from '../core/scope';
import { filterEvents, filterTasks } from '../core/scopeGuards';

async function bootstrap(d: any, ctx: Ctx) {
  const version = await getVersion();
  if (d && d.since && String(d.since) === String(version)) {
    return { version, serverTime: nowIso(), unchanged: true };
  }
  const [leads, config, tasks, inventory, users, documents, templates, notes, checklist, settings, lastId] = await Promise.all([
    getAllLeads(ctx),
    getLeadsConfig(),
    getAllTasks().then((t) => filterTasks(ctx.user, t)),
    getUnitsFor(ctx),
    listUsers(),
    listRecords('documents', ctx).then((rows) => filterByLead(ctx.user, rows, (r: any) => r.leadId)),
    listRecords('templates', ctx),
    listRecords('notes', ctx),
    listRecords('checklist', ctx),
    settingsPublic(),
    lastEventId(),
  ]);
  return {
    version,
    serverTime: nowIso(),
    leads,
    config,
    tasks,
    inventory,
    users: users.filter((u) => u.status !== 'Disabled').map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, avatar: u.avatar || '' })),
    documents,
    templates,
    lastEventId: lastId,
    settings,
    notes,
    checklist,
  };
}

const devRemoved = () => {
  throw fail('NOT_CONFIGURED', 'Developer Mode has been retired. Code changes are now made in the Git repository and deployed through Vercel.');
};

/**
 * Who may manage whom (on top of the action permission users.manageAgents):
 *   - Admins (users.manage) manage Admins, Managers and Agents;
 *   - Managers manage Agents (role RM) only;
 *   - only platform support (Developer) may create, edit or remove Developer / support accounts.
 */
function assertTeamAccess(ctx: Ctx, nextRole: unknown, current: { role?: unknown; support?: boolean } | null) {
  const roles = [nextRole === undefined ? null : normalizeRole(nextRole), current ? normalizeRole(current.role) : null].filter(Boolean);
  if (normalizeRole(ctx.user?.role) !== 'Developer' && (roles.includes('Developer') || current?.support)) {
    throw fail('FORBIDDEN', 'Only platform support can manage support accounts');
  }
  if (!can(ctx.user, 'users.manage') && roles.some((r) => r !== 'RM')) throw fail('FORBIDDEN', 'Managers can only add and manage Agents');
}

export const actions: ActionMap = {
  /* ---- public ---- */
  // SaaS: companies and their first administrator are created by a platform super admin
  // (/superadmin), so the CRM itself never offers first-run setup.
  ping: {
    public: true,
    fn: async () => ({ message: `${CFG.APP_NAME} backend online`, serverTime: nowIso(), version: CFG.VERSION, setupRequired: isTestMode() ? !(await hasUsers()) : false }),
  },
  setupStatus: {
    public: true,
    fn: async () => ({ hasUsers: isTestMode() ? await hasUsers() : true, version: CFG.VERSION, sheetsReady: true }),
  },
  createFirstAdmin: {
    public: true,
    fn: (d, ctx) => {
      if (!isTestMode()) throw fail('FORBIDDEN', 'Accounts are created by your company administrator. Please sign in.');
      return createFirstAdmin(d, ctx);
    },
  },
  login: { public: true, fn: (d, ctx) => login(d.email, d.password, ctx, d.code) },
  logError: {
    public: true,
    fn: async (d, ctx) => {
      // Only signed-in reports (inside a company) are stored.
      if (!ctx.user) return;
      await logError(truncate(d.scope || 'frontend', 60), truncate(d.code || 'FRONTEND', 40), d.message, d.stack, ctx.user.email, d.context);
    },
  },

  /* ---- session ---- */
  me: { fn: (_d, ctx) => ({ user: ctx.user, expiresAt: ctx.session?.expiresAt }) },
  logout: { fn: (_d, ctx) => logout(ctx.token) },
  changePassword: { fn: (d, ctx) => changePassword(ctx, d.currentPassword, d.newPassword) },
  totpSetup: { fn: (_d, ctx) => totpSetup(ctx, currentTenant()?.name ? `${currentTenant()!.name} CRM` : 'CRM') },
  totpEnable: { fn: (d, ctx) => totpEnable(ctx, d?.code) },
  totpDisable: { fn: (d, ctx) => totpDisable(ctx, d?.password) },
  updateProfile: { fn: (d, ctx) => updateProfile(ctx, d.data || d) },

  /* ---- data ---- */
  getBootstrap: { fn: (d, ctx) => bootstrap(d, ctx), perm: 'leads.view' },
  getEvents: {
    fn: async (d, ctx) => {
      const res = await eventsSince(d.sinceId);
      // the browsers' regular polling doubles as the drip-campaign clock (claimed once a minute; no-op without the feature)
      try { (await import('../modules/dripCampaigns')).dripTickSoon(); } catch { /* sending is the cron's job then */ }
      return { ...res, events: await filterEvents(ctx.user, res.events) };
    },
    perm: 'leads.view',
  },

  /* ---- settings / users ---- */
  getSettings: { fn: (_d, ctx) => getSettings(ctx), perm: 'settings.view' },
  updateSettings: { fn: (d, ctx) => updateSettings(d.data, ctx), perm: 'settings.edit' },
  setSecret: { fn: (d, ctx) => setSecret(d.key, d.value, ctx), perm: 'secrets.manage' },
  listUsers: { fn: () => listUsers(), perm: 'users.manageAgents' },
  saveUser: {
    perm: 'users.manageAgents',
    fn: async (d, ctx) => {
      const data = d.data || {};
      const current = data.id ? await findUserById(String(data.id)) : null;
      if (data.id && !current) throw fail('NOT_FOUND', 'User not found');
      assertTeamAccess(ctx, data.role !== undefined ? data.role : current ? current.role : 'RM', current);
      if (data.id) return updateUser(data, ctx);
      const created = await createUser(data, ctx);
      return { ...created.user, ...(created.temporaryPassword ? { temporaryPassword: created.temporaryPassword } : {}) };
    },
  },
  deleteUser: { fn: async (d, ctx) => (assertTeamAccess(ctx, undefined, await findUserById(String(d.id))), deleteUser(d.id, ctx)), perm: 'users.manageAgents' },
  resetPassword: { fn: async (d, ctx) => (assertTeamAccess(ctx, undefined, await findUserById(String(d.id))), updateUser({ id: d.id, password: d.newPassword }, ctx)), perm: 'users.manageAgents' },

  /* ---- devices: where people are signed in (at most CFG.SESSION_MAX_DEVICES each) ---- */
  // the idle clock: the browser reports that the person is using the CRM
  touchSession: { fn: (_d, ctx) => touchSession(ctx) },
  mySessions: { fn: (_d, ctx) => listUserSessions(ctx.user!.id, ctx.token) },
  endMySession: {
    fn: async (d, ctx) => {
      await endUserSessions(ctx.user!.id, { id: String(d?.id || ''), keepToken: ctx.token, by: 'user' });
      return listUserSessions(ctx.user!.id, ctx.token);
    },
  },
  endMyOtherSessions: {
    fn: async (_d, ctx) => {
      await endUserSessions(ctx.user!.id, { keepToken: ctx.token, by: 'user' });
      await auditLog(ctx, 'Signed Out Other Devices', 'Auth', ctx.user!.id, '');
      return listUserSessions(ctx.user!.id, ctx.token);
    },
  },
  // admins (and managers, for their Agents)
  sessionCounts: { fn: () => sessionCounts(), perm: 'users.manageAgents' },
  userSessions: {
    fn: async (d, ctx) => {
      assertTeamAccess(ctx, undefined, await findUserById(String(d?.userId || '')));
      return listUserSessions(String(d.userId));
    },
    perm: 'users.manageAgents',
  },
  endUserSessions: {
    fn: async (d, ctx) => {
      const u = await findUserById(String(d?.userId || ''));
      if (!u) throw fail('NOT_FOUND', 'User not found');
      assertTeamAccess(ctx, undefined, u);
      // never your own current session from here (use Sign out)
      await endUserSessions(u._id, { id: d?.id ? String(d.id) : undefined, keepToken: u._id === ctx.user?.id ? ctx.token : undefined, by: 'admin' });
      await auditLog(ctx, 'Signed Out User Devices', 'Auth', u._id, `${u.email}${d?.id ? '' : ' (all devices)'}`);
      return listUserSessions(u._id);
    },
    perm: 'users.manageAgents',
  },
  getAuditLog: { fn: (d) => auditList(d.limit), perm: 'audit.view' },
  getErrorLog: { fn: (d) => listErrors(d.limit), perm: 'settings.view' },

  /* ---- retired Developer Mode ---- */
  devStatus: {
    perm: 'developer.view',
    fn: () => ({ apiEnabled: false, scriptId: '', canDeploy: false, autoDeploy: false, protectedFiles: [], message: 'Developer Mode has been retired: changes go through Git and Vercel.' }),
  },
  devListModules: { fn: () => [], perm: 'developer.view' },
  devGetModule: { fn: devRemoved, perm: 'developer.view' },
  devValidate: { fn: devRemoved, perm: 'developer.view' },
  devSaveModule: { fn: devRemoved, perm: 'developer.edit' },
  devDeploy: { fn: devRemoved, perm: 'developer.deploy' },
  devListVersions: { fn: () => [], perm: 'developer.view' },
  devRollback: { fn: devRemoved, perm: 'developer.deploy' },
};
