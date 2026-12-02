/**
 * Users, sessions, permissions and the audit log — successor of apps-script/03_Auth.gs.
 *
 * Changes from the Apps Script version (security audit, Oct 2026):
 * - Passwords: bcrypt (cost 12). Legacy salted SHA-256 hashes (hex or base64) are still accepted
 *   and transparently upgraded to bcrypt on the next successful sign-in.
 * - Sessions: random 256-bit token, stored only as a SHA-256 hash; sent to the browser in an
 *   httpOnly, SameSite=Lax cookie (never in localStorage or URLs). Sliding 12 h expiry.
 * - Login throttling: 8 failures per email+IP in 15 minutes locks that pair for 15 minutes; 25 failures for one
 *   account from any addresses within 30 minutes lock that account for 30 minutes.
 * - Same error for unknown, disabled and wrong-password accounts (no account enumeration).
 * - Audit entries record before/after values for changed fields when the caller provides them.
 */
import { accessSays, type UserAccess } from '../../src/core/roleAccess';
import { accessOfRole } from './roleAccess';
import bcrypt from 'bcryptjs';
import { ObjectId } from 'mongodb';
import { CFG, Role } from './config';
import { bumpVersion, col, nextSeq } from './db';
import { fail } from './errors';
import { currentTenant } from './tenant';
import { claimEmail, releaseEmail } from '../platform/registry';
import { deviceName, e164, randomPassword, randomToken, sha256Base64, sha256Hex, str, truncate, shortId } from './utils';
import { generateTotpSecret, groupSecret, openTotpSecret, otpauthUri, sealTotpSecret, totpStepOf, verifyTotp } from './totp';

export interface PublicUser {
  /** What the company changed for this user's role; absent when nothing. */
  access?: UserAccess | null;
  id: string;
  name: string;
  email: string;
  role: Role;
  status: 'Active' | 'Disabled';
  createdAt: string;
  lastLoginAt: string;
  mustChangePassword: boolean;
  avatar: string;
  /** Two-step sign-in (authenticator app) is on. */
  twoFactor: boolean;
  /** WhatsApp number for lead alerts ('' when not set). */
  phone: string;
  /** How Call works for this user: through JustConnect (business number, recorded) or the phone's own dialer. */
  callVia: 'justconnect' | 'direct';
  /** Devices this account may be signed in on at once (default CFG.SESSION_MAX_DEVICES; an admin can allow up to 10). */
  maxDevices: number;
  /** Organisation (server/modules/org.ts): level 1–5 (0 = not placed), manager's user id, and what a manager sees. */
  orgLevel?: number;
  reportsTo?: string;
  leadScope?: 'team' | 'all';
}

export interface UserDoc {
  _id: string; // USR-0001
  name: string;
  email: string;
  emailLower: string;
  passwordHash: string; // bcrypt, or legacy sha256 (hex/base64) when legacySalt is set
  legacySalt?: string;
  role: Role;
  status: 'Active' | 'Disabled';
  createdAt: Date;
  lastLoginAt?: Date | null;
  mustChangePassword: boolean;
  avatar?: string;
  /** WhatsApp number (digits, with country code) for lead alerts. */
  phone?: string;
  /** 'direct' = Call opens the phone's dialer; unset = JustConnect when the company has connected it. */
  callVia?: 'direct';
  /** More devices at once than the default (a shared login); unset = CFG.SESSION_MAX_DEVICES. */
  maxDevices?: number;
  /** The hidden Platform support account (opened by a super admin); never listed or counted. */
  support?: boolean;
  /** Organisation (server/modules/org.ts): level 1 (most senior) … 5, who they report to, and for managers
   *  whether they see every lead ('all', default) or their team's ('team'). */
  orgLevel?: number;
  reportsTo?: string;
  leadScope?: 'team' | 'all';
  /** Two-step sign-in: encrypted TOTP secret (on), or the one being set up (pending). */
  totpSecret?: string;
  /** The 30-second step of the last authenticator code used to sign in (that code and older ones are refused). */
  totpLastStep?: number;
  totpPending?: string;
}

interface SessionDoc {
  _id?: any;
  tokenHash: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
  lastSeen: Date;
  /** Last time the person used the CRM on this device (clicks, typing — not background refreshes). */
  lastActive?: Date;
  userAgent: string;
  ip: string;
  /** Ended by the CRM but kept a day so that device can be told why (e.g. 'device_limit'). */
  endedReason?: string;
  endedAt?: Date;
}

/** What a device that was signed out by the CRM is told on its next request. */
export const SESSION_END_MESSAGES: Record<string, string> = {
  device_limit: 'You were signed out because your account was signed in on another device (more devices than this account is allowed at a time).',
  ended_by_user: 'You were signed out from another device.',
  ended_by_admin: 'An administrator signed you out.',
  idle: `You were signed out after ${CFG.SESSION_IDLE_MINUTES} minutes without activity.`,
};

export interface Ctx {
  user: PublicUser | null;
  session: { expiresAt: string } | null;
  /** Raw session token of this request (cookie). Never returned to the browser after login. */
  token: string;
  userAgent: string;
  ip: string;
  action: string;
}

export const SYSTEM_CTX: Ctx = {
  user: { id: 'SYSTEM', name: 'System', email: '', role: 'Developer', status: 'Active', createdAt: '', lastLoginAt: '', mustChangePassword: false, avatar: '', twoFactor: false, phone: '', callVia: 'justconnect', maxDevices: 2 },
  session: null,
  token: '',
  userAgent: '',
  ip: '',
  action: 'system',
};

const MIN_PASSWORD = 10;
const LEGACY_MIN_PASSWORD = 6;

export function normalizeRole(role: unknown): Role {
  const r = String(role || '').trim().toLowerCase();
  if (r === 'admin' || r === 'administrator') return 'Admin';
  if (r === 'developer' || r === 'dev') return 'Developer';
  if (r === 'manager' || r === 'sales manager') return 'Manager';
  if (r === 'viewer' || r === 'view only' || r === 'read only') return 'Viewer';
  return 'RM';
}

export function photoValue(v: unknown) {
  const s = String(v || '').trim();
  return /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s) && s.length <= 48000 ? s : '';
}

function validatePhoto(v: unknown) {
  if (v === null || v === undefined || v === '') return '';
  const s = String(v).trim();
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) throw fail('VALIDATION', 'Photo must be a JPEG, PNG or WebP image');
  if (s.length > 48000) throw fail('VALIDATION', 'Photo is too large — the app resizes it to 128 px before upload; please try again');
  return s;
}

export function publicUser(u: UserDoc): PublicUser {
  return {
    id: u._id,
    name: u.name,
    email: u.emailLower,
    role: normalizeRole(u.role),
    status: u.status === 'Disabled' ? 'Disabled' : 'Active',
    createdAt: u.createdAt ? new Date(u.createdAt).toISOString() : '',
    lastLoginAt: u.lastLoginAt ? new Date(u.lastLoginAt).toISOString() : '',
    mustChangePassword: !!u.mustChangePassword,
    avatar: photoValue(u.avatar),
    twoFactor: !!u.totpSecret,
    phone: u.phone || '',
    callVia: u.callVia === 'direct' ? 'direct' : 'justconnect',
    maxDevices: deviceLimit(u),
    orgLevel: Number(u.orgLevel) || 0,
    reportsTo: u.reportsTo || '',
    leadScope: u.leadScope === 'team' ? 'team' : 'all',
  };
}

/** How many devices this account may be signed in on at once. */
export function deviceLimit(u: Pick<UserDoc, 'maxDevices'> | null | undefined): number {
  const n = Math.round(Number(u?.maxDevices) || 0);
  return n >= 1 ? Math.min(n, CFG.SESSION_MAX_DEVICES_LIMIT) : CFG.SESSION_MAX_DEVICES;
}

const users = () => col<UserDoc>(CFG.COLL.USERS);

/** A user's WhatsApp number: '' clears it; otherwise 10 digits (India) or a full number with country code. */
export function validateUserPhone(v: unknown): string {
  const raw = String(v ?? '').trim();
  if (!raw) return '';
  const d = e164(raw);
  if (d.length < 11 || d.length > 15) throw fail('VALIDATION', 'Enter a valid WhatsApp number, e.g. 98765 43210 or +971 50 123 4567');
  return d;
}
const sessions = () => col<SessionDoc>(CFG.COLL.SESSIONS);

/** The company's team (the hidden Platform support account is never listed). */
export async function listUsers(): Promise<PublicUser[]> {
  const all = await (await users()).find({ support: { $ne: true } } as any).sort({ createdAt: 1 }).toArray();
  return all.map(publicUser);
}

export async function findUserByEmail(email: string) {
  return (await users()).findOne({ emailLower: String(email || '').trim().toLowerCase() });
}
export async function findUserById(id: string) {
  return (await users()).findOne({ _id: String(id) });
}
export async function hasUsers() {
  return (await (await users()).countDocuments({}, { limit: 1 })) > 0;
}

/* ------------------------------ passwords -------------------------------- */

export async function hashPassword(pw: string) {
  return bcrypt.hash(pw, 12);
}

let dummy: Promise<string> | null = null;
/** A bcrypt hash to compare against when there is no such user (made once, on first need). */
const dummyHash = () => (dummy ??= bcrypt.hash('no-such-user-' + Math.random(), 12));

async function verifyPassword(u: UserDoc, pw: string): Promise<boolean> {
  const stored = String(u.passwordHash || '');
  if (!stored) return false;
  if (u.legacySalt !== undefined && u.legacySalt !== null && !stored.startsWith('$2')) {
    const text = String(u.legacySalt) + '::' + String(pw);
    return stored === sha256Hex(text) || stored === sha256Base64(text);
  }
  return bcrypt.compare(String(pw), stored);
}

function checkNewPassword(pw: string) {
  if (String(pw || '').length < MIN_PASSWORD) throw fail('VALIDATION', `Password must be at least ${MIN_PASSWORD} characters`);
}

/* -------------------------------- users ---------------------------------- */

/** Names the CRM itself writes as the actor or the RM (a person must never be mistaken for these). */
const RESERVED_NAMES = ['system', 'automation', 'auto-reassign', 'auto-reply', 'rm alert', 'unassigned', 'platform support'];
const nameKey = (n: string) => n.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Leads, calls and tasks are given to RMs by name, so names must be unique (ignoring case and spaces) and may not
 * be one the CRM uses itself — otherwise renaming yourself would show you someone else's leads.
 */
async function checkUserName(name: string, exceptId?: string) {
  const key = nameKey(name);
  if (RESERVED_NAMES.includes(key)) throw fail('VALIDATION', `“${name.trim()}” is reserved by the CRM. Choose another name.`);
  const all = await (await users()).find({}, { projection: { _id: 1, name: 1 } }).toArray();
  if (all.some((x) => x._id !== exceptId && nameKey(String(x.name || '')) === key)) throw fail('CONFLICT', `Another user is already called “${name.trim()}”. Add a surname or initial.`);
}

export async function createUser(data: any, actor: Ctx | null) {
  const email = String(data.email || '').trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw fail('VALIDATION', 'A valid email address is required');
  if (!String(data.name || '').trim()) throw fail('VALIDATION', 'Name is required');
  if (await findUserByEmail(email)) throw fail('CONFLICT', 'A user with this email already exists');
  await checkUserName(String(data.name));
  const supplied = String(data.password || '').trim();
  const password = supplied || randomPassword(12);
  if (supplied) checkNewPassword(supplied);
  const tenant = currentTenant();
  if (tenant && tenant.maxUsers > 0 && data.status !== 'Disabled') {
    const active = await (await users()).countDocuments({ status: { $ne: 'Disabled' }, support: { $ne: true } } as any);
    if (active >= tenant.maxUsers) throw fail('VALIDATION', `Your plan allows ${tenant.maxUsers} active users. Disable a user or ask the platform administrator to raise the limit.`);
  }
  await claimEmail(email);
  const id = await nextSeq('USR', 4);
  const doc: UserDoc = {
    _id: id,
    name: String(data.name).trim(),
    email,
    emailLower: email,
    passwordHash: await hashPassword(password),
    role: normalizeRole(data.role),
    status: data.status === 'Disabled' ? 'Disabled' : 'Active',
    createdAt: new Date(),
    lastLoginAt: null,
    mustChangePassword: data.mustChangePassword === false ? false : true,
    ...(String(data.phone ?? '').trim() ? { phone: validateUserPhone(data.phone) } : {}),
  };
  try {
    await (await users()).insertOne(doc);
  } catch (e: any) {
    await releaseEmail(email);
    if (e?.code === 11000) throw fail('CONFLICT', 'A user with this email already exists');
    throw e;
  }
  await auditLog(actor, 'User Created', 'Settings', id, `${email} (${doc.role})`);
  await bumpVersion();
  return { user: publicUser(doc), temporaryPassword: supplied ? undefined : password };
}

export async function updateUser(data: any, ctx: Ctx) {
  const u = await findUserById(data.id);
  if (!u) throw fail('NOT_FOUND', 'User not found');
  const set: Partial<UserDoc> = {};
  const unset: Record<string, ''> = {};
  if (data.name !== undefined) {
    const n = String(data.name).trim();
    if (!n) throw fail('VALIDATION', 'Name is required');
    if (nameKey(n) !== nameKey(u.name || '')) await checkUserName(n, u._id);
    set.name = n;
  }
  if (data.email !== undefined) {
    const email = String(data.email).trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw fail('VALIDATION', 'A valid email address is required');
    const other = await findUserByEmail(email);
    if (other && other._id !== u._id) throw fail('CONFLICT', 'Another user already uses this email');
    if (email !== u.emailLower) await claimEmail(email);
    set.email = email;
    set.emailLower = email;
  }
  if (data.role !== undefined) set.role = normalizeRole(data.role);
  if (data.status !== undefined) set.status = data.status === 'Disabled' ? 'Disabled' : 'Active';
  const tenant = currentTenant();
  if (set.status === 'Active' && u.status === 'Disabled' && tenant && tenant.maxUsers > 0) {
    const active = await (await users()).countDocuments({ status: { $ne: 'Disabled' }, support: { $ne: true } } as any);
    if (active >= tenant.maxUsers) throw fail('VALIDATION', `Your plan allows ${tenant.maxUsers} active users.`);
  }
  if (data.password) {
    checkNewPassword(data.password);
    set.passwordHash = await hashPassword(String(data.password));
    unset.legacySalt = '';
    // a reset is how someone who lost their phone gets back in: two-step sign-in starts over
    unset.totpSecret = '';
    unset.totpPending = '';
    set.mustChangePassword = true;
  }
  if (data.mustChangePassword !== undefined) set.mustChangePassword = !!data.mustChangePassword;
  if (data.avatar !== undefined) set.avatar = validatePhoto(data.avatar);
  if (data.phone !== undefined) set.phone = validateUserPhone(data.phone);
  if (data.callVia !== undefined) {
    if (data.callVia === 'direct') set.callVia = 'direct';
    else unset.callVia = '';
  }
  if (data.maxDevices !== undefined && Number(data.maxDevices) !== deviceLimit(u)) {
    if (!can(ctx.user, 'users.manage')) throw fail('FORBIDDEN', 'Only administrators can change how many devices an account may use');
    const n = Math.round(Number(data.maxDevices));
    if (!(n >= 1 && n <= CFG.SESSION_MAX_DEVICES_LIMIT)) throw fail('VALIDATION', `Devices at once must be between 1 and ${CFG.SESSION_MAX_DEVICES_LIMIT}`);
    if (n === CFG.SESSION_MAX_DEVICES) unset.maxDevices = '';
    else set.maxDevices = n;
  }

  // never demote/disable the last active administrator
  const becomesNonAdmin = (set.role && !['Admin', 'Developer'].includes(set.role)) || set.status === 'Disabled';
  if (becomesNonAdmin && ['Admin', 'Developer'].includes(normalizeRole(u.role))) {
    const admins = await (await users()).countDocuments({ role: { $in: ['Admin', 'Developer'] }, status: { $ne: 'Disabled' } });
    if (admins <= 1) throw fail('VALIDATION', 'Cannot remove the last active administrator');
  }

  const update: any = { $set: set };
  if (Object.keys(unset).length) update.$unset = unset;
  // a rename re-labels what the user owns (stamping their id) BEFORE their own name changes: if it stops part-way,
  // every re-labelled lead already carries the id, so nothing is orphaned (server/core/ownership.ts)
  const renamed = set.name !== undefined && String(set.name) !== String(u.name || '');
  let renameReport: Record<string, number> | null = null;
  if (renamed) {
    const { cascadeRename } = await import('./ownership');
    renameReport = { ...(await cascadeRename(String(u._id), String(u.name || ''), String(set.name))) };
    update.$push = { previousNames: { name: String(u.name || ''), until: new Date() } };
  }
  await (await users()).updateOne({ _id: u._id }, update);
  if (renamed) await auditLog(ctx, 'User Renamed', 'Settings', u._id, `${u.name} → ${set.name}`, { before: { name: u.name }, after: { name: set.name, ...renameReport } });
  if (set.emailLower && set.emailLower !== u.emailLower) await releaseEmail(u.emailLower);
  const changed = Object.keys(set).filter((k) => k !== 'passwordHash' && k !== 'emailLower');
  await auditLog(ctx, 'User Updated', 'Settings', u._id, changed.join(', '), {
    before: Object.fromEntries(changed.filter((k) => k !== 'avatar').map((k) => [k, (u as any)[k]])),
    after: Object.fromEntries(changed.filter((k) => k !== 'avatar').map((k) => [k, (set as any)[k]])),
  });
  const roleChanged = set.role !== undefined && set.role !== normalizeRole(u.role);
  if (set.status === 'Disabled' || data.password || roleChanged) await revokeUserSessions(u._id);
  await bumpVersion();
  return publicUser((await findUserById(u._id))!);
}

/**
 * Any signed-in user may change their own profile photo and phone. The display name too — except Agents (RMs):
 * leads are given to RMs by name, so their name is changed by an admin or manager.
 */
export async function updateProfile(ctx: Ctx, data: any) {
  if (!ctx.user) throw fail('AUTH_REQUIRED', 'Please sign in');
  const patch: any = { id: ctx.user.id };
  if (data && data.name !== undefined) {
    const n = String(data.name || '').trim();
    if (!n) throw fail('VALIDATION', 'Name is required');
    if (nameKey(n) !== nameKey(ctx.user.name || '')) {
      if (!can(ctx.user, 'users.manageAgents')) throw fail('FORBIDDEN', 'Ask an admin or manager to change your name: your leads are assigned to it.');
      patch.name = n;
    }
  }
  if (data && data.avatar !== undefined) patch.avatar = data.avatar === null ? '' : data.avatar;
  if (data && data.phone !== undefined) patch.phone = data.phone === null ? '' : data.phone;
  if (data && data.callVia !== undefined) patch.callVia = data.callVia === 'direct' ? 'direct' : 'justconnect';
  if (Object.keys(patch).length === 1) {
    if (data && data.name !== undefined) return publicUser((await findUserById(ctx.user.id))!); // same name: nothing changes
    throw fail('VALIDATION', 'Nothing to update');
  }
  return updateUser(patch, ctx);
}

export async function deleteUser(id: string, ctx: Ctx) {
  const u = await findUserById(id);
  if (!u) throw fail('NOT_FOUND', 'User not found');
  if (ctx.user && ctx.user.id === String(id)) throw fail('VALIDATION', 'You cannot delete your own account');
  if (['Admin', 'Developer'].includes(normalizeRole(u.role))) {
    const admins = await (await users()).countDocuments({ role: { $in: ['Admin', 'Developer'] }, status: { $ne: 'Disabled' } });
    if (admins <= 1) throw fail('VALIDATION', 'Cannot delete the last administrator');
  }
  await (await users()).deleteOne({ _id: u._id });
  await releaseEmail(u.emailLower);
  await revokeUserSessions(u._id);
  await auditLog(ctx, 'User Deleted', 'Settings', u._id, u.emailLower);
  await bumpVersion();
}

/* ---------------------------- login throttling --------------------------- */

const MAX_FAILURES = 8;
const LOCK_MINUTES = 15;
/** Per account, from any number of addresses: guessing spread over many IPs is stopped too. */
const ACCOUNT_MAX_FAILURES = 25;
const ACCOUNT_LOCK_MINUTES = 30;

async function attempts() {
  return col<{ _id?: any; key: string; count: number; expiresAt: Date; lockedUntil?: Date }>(CFG.COLL.LOGIN_ATTEMPTS);
}

async function assertNotLocked(key: string) {
  const a = await (await attempts()).findOne({ key });
  if (a?.lockedUntil && a.lockedUntil.getTime() > Date.now()) {
    const mins = Math.ceil((a.lockedUntil.getTime() - Date.now()) / 60000);
    throw fail('RATE_LIMIT', `Too many failed sign-in attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
  }
}

async function recordFailure(key: string, max = MAX_FAILURES, minutes = LOCK_MINUTES) {
  const c = await attempts();
  const res = await c.findOneAndUpdate(
    { key },
    { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(Date.now() + minutes * 60000) } },
    { upsert: true, returnDocument: 'after' }
  );
  if (res && res.count >= max) {
    const until = new Date(Date.now() + minutes * 60000);
    await c.updateOne({ key }, { $set: { lockedUntil: until, expiresAt: until } });
  }
}

/* -------------------------------- sessions ------------------------------- */

export interface LoginResult {
  token: string; // raw token — the route handler moves it into the cookie and strips it from the JSON
  user: PublicUser;
  expiresAt: string;
}

/** Thrown when the password was right but the authenticator code is missing or wrong. */
export const TOTP_REQUIRED_MSG = 'Enter the 6-digit code from your authenticator app.';
export const TOTP_WRONG_MSG = 'That code is not right. Check the time on your phone and try the newest code.';

export async function login(email: string, password: string, ctx: Pick<Ctx, 'userAgent' | 'ip'>, code?: string): Promise<LoginResult> {
  const key = `${String(email || '').trim().toLowerCase()}|${ctx.ip || ''}`;
  const accountKey = `account|${String(email || '').trim().toLowerCase()}`;
  await assertNotLocked(key);
  await assertNotLocked(accountKey);
  const failed = async () => {
    await recordFailure(key);
    await recordFailure(accountKey, ACCOUNT_MAX_FAILURES, ACCOUNT_LOCK_MINUTES);
  };
  const u = await findUserByEmail(email);
  // an unknown email takes as long as a wrong password, so timing does not reveal who has an account
  const okPw = u ? await verifyPassword(u, password) : (await bcrypt.compare(String(password), await dummyHash()), false);
  if (!u || !okPw || u.status === 'Disabled') {
    await failed();
    throw fail('AUTH_FAILED', 'Invalid email or password');
  }
  if (u.totpSecret) {
    if (!str(code)) throw fail('AUTH_FAILED', TOTP_REQUIRED_MSG, { totpRequired: true });
    const step = totpStepOf(openTotpSecret(u.totpSecret), code);
    // a code works once: one already used (seen over a shoulder, phished) is refused
    const used = step !== null && !!u.totpLastStep && step <= u.totpLastStep;
    if (step === null || used || (await (await users()).updateOne({ _id: u._id, $or: [{ totpLastStep: { $exists: false } }, { totpLastStep: { $lt: step } }] } as any, { $set: { totpLastStep: step } })).matchedCount === 0) {
      await failed();
      throw fail('AUTH_FAILED', TOTP_WRONG_MSG, { totpRequired: true });
    }
  }
  await (await attempts()).deleteMany({ key: { $in: [key, accountKey] } });

  // upgrade legacy SHA-256 hashes to bcrypt now that we know the password
  if (u.legacySalt !== undefined) {
    const pwOk = String(password).length >= LEGACY_MIN_PASSWORD;
    if (pwOk) {
      await (await users()).updateOne({ _id: u._id }, { $set: { passwordHash: await hashPassword(String(password)) }, $unset: { legacySalt: '' } });
    }
  }

  const token = randomToken(32);
  const now = new Date();
  const expires = new Date(now.getTime() + CFG.SESSION_HOURS * 3600000);
  await (await sessions()).insertOne({
    tokenHash: sha256Hex(token),
    userId: u._id,
    createdAt: now,
    expiresAt: expires,
    lastSeen: now,
    lastActive: now,
    userAgent: truncate(ctx.userAgent || '', 160),
    ip: truncate(ctx.ip || '', 64),
  });
  await (await users()).updateOne({ _id: u._id }, { $set: { lastLoginAt: now } });
  const user = publicUser({ ...u, lastLoginAt: now });
  const signedOut = await enforceDeviceLimit(u._id, deviceLimit(u));
  await auditLog({ ...SYSTEM_CTX, user }, 'User Logged In', 'Auth', user.id, `${user.email} · ${deviceName(ctx.userAgent || '')}${signedOut ? ` · signed out ${signedOut} older device${signedOut === 1 ? '' : 's'}` : ''}`);
  // the person's other devices hear about it (if this was not them, they can change the password)
  void import('../modules/push')
    .then((p) => p.sendPush([u._id], { title: 'New sign-in to your CRM account', body: `${deviceName(ctx.userAgent || '')}${ctx.ip ? ` · ${ctx.ip}` : ''}. Not you? Change your password in My profile.`, url: '/settings?section=profile', tag: 'new-sign-in' }))
    .catch(() => undefined);
  return { token, user, expiresAt: expires.toISOString() };
}

/** Sessions that are in use (not expired, not ended by the CRM). */
const activeSessionFilter = (userId: string) => ({ userId: String(userId), endedReason: { $exists: false }, expiresAt: { $gt: new Date() } });

/** Keep the newest `max` sessions of a person (their device limit); older ones end ('device_limit'). Returns how many ended. */
async function enforceDeviceLimit(userId: string, max: number): Promise<number> {
  const c = await sessions();
  const older = await c.find(activeSessionFilter(userId) as any, { projection: { _id: 1 } }).sort({ createdAt: -1 }).skip(max).toArray();
  if (!older.length) return 0;
  await endSessions({ _id: { $in: older.map((s) => s._id) } }, 'device_limit');
  return older.length;
}

/** End sessions but keep them a day, so the device is told why on its next request. */
async function endSessions(filter: Record<string, unknown>, reason: keyof typeof SESSION_END_MESSAGES) {
  const now = new Date();
  await (await sessions()).updateMany({ ...filter, endedReason: { $exists: false } } as any, { $set: { endedReason: reason, endedAt: now, expiresAt: new Date(now.getTime() + 86_400_000) } });
}

/** Why the session behind `token` was ended by the CRM ('' when it was not, or is unknown). */
export async function sessionEndReason(token: string): Promise<string> {
  if (!token) return '';
  const s = await (await sessions()).findOne({ tokenHash: sha256Hex(token) }, { projection: { endedReason: 1 } });
  return s?.endedReason ? SESSION_END_MESSAGES[s.endedReason] || '' : '';
}

/** Resolve a raw token to {user, expiresAt} or null. Sliding expiry once half the window has elapsed. */
export async function validateSession(token: string): Promise<{ user: PublicUser; expiresAt: string } | null> {
  if (!token) return null;
  const s = await (await sessions()).findOne({ tokenHash: sha256Hex(token) });
  if (!s || s.endedReason) return null;
  if (s.expiresAt.getTime() < Date.now()) {
    await (await sessions()).deleteOne({ _id: s._id });
    return null;
  }
  const u = await findUserById(s.userId);
  if (!u || u.status === 'Disabled') {
    await (await sessions()).deleteOne({ _id: s._id });
    return null;
  }
  // Idle sign-out: only when SESSION_IDLE_MINUTES > 0. With it off (0), a person stays signed in until they log out.
  // The Platform support account has its own short session, used from the console, and is left out.
  if (!u.support && CFG.SESSION_IDLE_MINUTES > 0) {
    if (!s.lastActive) {
      await (await sessions()).updateOne({ _id: s._id }, { $set: { lastActive: new Date() } });
    } else if (Date.now() - s.lastActive.getTime() > (CFG.SESSION_IDLE_MINUTES + IDLE_GRACE_MINUTES) * 60_000) {
      await endSessions({ _id: s._id }, 'idle');
      return null;
    }
  }
  let expiresAt = s.expiresAt;
  // sliding expiry — except the Platform support account, whose short session must really end
  if (!u.support && s.expiresAt.getTime() - Date.now() < CFG.SESSION_HOURS * 1800000) {
    expiresAt = new Date(Date.now() + CFG.SESSION_HOURS * 3600000);
    await (await sessions()).updateOne({ _id: s._id }, { $set: { expiresAt, lastSeen: new Date() } });
  } else if (Date.now() - (s.lastSeen?.getTime() || 0) > 60_000) {
    // keep "last seen" fresh anyway (at most one write a minute per device) — Team Chat presence
    // and the Devices screen read it, and the sliding-expiry branch above may not run for weeks
    await (await sessions()).updateOne({ _id: s._id }, { $set: { lastSeen: new Date() } });
  }
  // what the company chose for this role (Settings › Roles & access): the Platform support account is never limited
  const access = u.support ? null : await accessOfRole(normalizeRole(u.role));
  return { user: { ...publicUser(u), ...(access ? { access } : {}) }, expiresAt: expiresAt.toISOString() };
}

/** Id and sign-in e-mail of the hidden Platform support account (not in the platform e-mail directory: no password login). */
export const SUPPORT_USER_ID = 'USR-SUPPORT';
const SUPPORT_EMAIL = 'support@platform.invalid';

/**
 * Super admin › "Open company settings": (re)activate the company's hidden Platform support account (role
 * Developer — the only role with settings, integrations and API keys) and start a short session for it.
 * Named after the super admin, so the company audit log shows who acted. Runs inside the company.
 */
export async function openSupportSession(sa: { name: string; email: string }, meta: { ip?: string; userAgent?: string }, hours = 2): Promise<{ token: string; expiresAt: string }> {
  const c = await users();
  const now = new Date();
  const name = truncate(`Support · ${sa.name || sa.email}`, 120);
  const existing = await c.findOne({ _id: SUPPORT_USER_ID });
  if (existing) {
    await c.updateOne({ _id: SUPPORT_USER_ID }, { $set: { name, role: 'Developer', status: 'Active', support: true, mustChangePassword: false } });
  } else {
    await c.insertOne({
      _id: SUPPORT_USER_ID, name, email: SUPPORT_EMAIL, emailLower: SUPPORT_EMAIL, passwordHash: await hashPassword(randomToken(24)),
      role: 'Developer', status: 'Active', createdAt: now, lastLoginAt: null, mustChangePassword: false, support: true,
    });
  }
  const token = randomToken(32);
  const expires = new Date(now.getTime() + hours * 3_600_000);
  await (await sessions()).insertOne({
    tokenHash: sha256Hex(token), userId: SUPPORT_USER_ID, createdAt: now, expiresAt: expires, lastSeen: now,
    userAgent: truncate(meta.userAgent || '', 160), ip: truncate(meta.ip || '', 64),
  });
  const user = publicUser((await c.findOne({ _id: SUPPORT_USER_ID }))!);
  await auditLog({ ...SYSTEM_CTX, user, ip: meta.ip || '' }, 'Support Session Opened', 'Auth', SUPPORT_USER_ID, sa.email);
  return { token, expiresAt: expires.toISOString() };
}

export async function logout(token: string) {
  if (!token) return;
  await (await sessions()).deleteOne({ tokenHash: sha256Hex(token) });
}

/* --------------------------- devices (sessions) --------------------------- */

/** The browser reports activity at most every few minutes; the server allows that much slack on top of the hour. */
const IDLE_GRACE_MINUTES = 3;

/** The person is using the CRM on this device (clicks, typing): the idle clock starts again. */
export async function touchSession(ctx: Ctx) {
  if (!ctx.user || !ctx.token) throw fail('AUTH_REQUIRED', 'Please sign in');
  await (await sessions()).updateOne({ tokenHash: sha256Hex(ctx.token), endedReason: { $exists: false } } as any, { $set: { lastActive: new Date() } });
  return { ok: true, idleMinutes: CFG.SESSION_IDLE_MINUTES };
}

export interface DeviceSession { id: string; device: string; ip: string; signedInAt: string; lastActiveAt: string; current: boolean }

/** A person's devices: where they are signed in now, newest first. */
export async function listUserSessions(userId: string, currentToken = ''): Promise<DeviceSession[]> {
  const mine = currentToken ? sha256Hex(currentToken) : '';
  const rows = await (await sessions()).find(activeSessionFilter(userId) as any).sort({ createdAt: -1 }).toArray();
  return rows.map((s) => ({
    id: String(s._id), device: deviceName(s.userAgent), ip: s.ip || '', signedInAt: s.createdAt.toISOString(),
    lastActiveAt: (s.lastActive || s.lastSeen || s.createdAt).toISOString(), current: !!mine && s.tokenHash === mine,
  }));
}

const sessionOid = (id: unknown) => {
  const s = String(id || '');
  if (!/^[a-f0-9]{24}$/i.test(s)) throw fail('VALIDATION', 'Unknown device');
  return new ObjectId(s);
};

/** Sign one device of a person out, or all of them (`id` empty) — optionally keeping the current one. */
export async function endUserSessions(userId: string, opts: { id?: string; keepToken?: string; by: 'user' | 'admin' }) {
  const filter: Record<string, unknown> = { userId: String(userId) };
  if (opts.id) filter._id = sessionOid(opts.id);
  if (opts.keepToken) filter.tokenHash = { $ne: sha256Hex(opts.keepToken) };
  await endSessions(filter, opts.by === 'admin' ? 'ended_by_admin' : 'ended_by_user');
}

/** How many devices each person is signed in on (Team list). */
export async function sessionCounts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const r of await (await sessions()).aggregate<{ _id: string; n: number }>([{ $match: { endedReason: { $exists: false }, expiresAt: { $gt: new Date() } } }, { $group: { _id: '$userId', n: { $sum: 1 } } }]).toArray()) out[r._id] = r.n;
  return out;
}

export async function revokeUserSessions(userId: string) {
  await (await sessions()).deleteMany({ userId: String(userId) });
}

/** Expired sessions are removed by the TTL index; this is a belt-and-braces sweep for the daily job. */
export async function cleanupSessions() {
  await (await sessions()).deleteMany({ expiresAt: { $lt: new Date() } });
}

export async function changePassword(ctx: Ctx, currentPassword: string, newPassword: string) {
  if (!ctx.user) throw fail('AUTH_REQUIRED', 'Please sign in');
  const u = await findUserById(ctx.user.id);
  if (!u) throw fail('NOT_FOUND', 'User not found');
  if (!(await verifyPassword(u, currentPassword))) throw fail('VALIDATION', 'Current password is incorrect');
  checkNewPassword(newPassword);
  await (await users()).updateOne(
    { _id: u._id },
    { $set: { passwordHash: await hashPassword(String(newPassword)), mustChangePassword: false }, $unset: { legacySalt: '' } }
  );
  // sign out every other session of this user
  await (await sessions()).deleteMany({ userId: u._id, tokenHash: { $ne: sha256Hex(ctx.token) } });
  await auditLog(ctx, 'Password Changed', 'Auth', u._id, '');
}

/* --------------------------- two-step sign-in --------------------------- */

/** Start setting up: a new secret to add to the authenticator app (saved as pending until confirmed). */
export async function totpSetup(ctx: Ctx, issuer = 'CRM'): Promise<{ secret: string; uri: string }> {
  if (!ctx.user) throw fail('AUTH_REQUIRED', 'Please sign in');
  const secret = generateTotpSecret();
  await (await users()).updateOne({ _id: ctx.user.id }, { $set: { totpPending: sealTotpSecret(secret) } });
  return { secret: groupSecret(secret), uri: otpauthUri(issuer, ctx.user.email, secret) };
}

/** Confirm with a code from the app: two-step sign-in is on from the next sign-in. */
export async function totpEnable(ctx: Ctx, code: string): Promise<PublicUser> {
  if (!ctx.user) throw fail('AUTH_REQUIRED', 'Please sign in');
  const u = await findUserById(ctx.user.id);
  const pending = openTotpSecret(u?.totpPending);
  if (!u || !pending) throw fail('VALIDATION', 'Start the setup again');
  if (!verifyTotp(pending, code)) throw fail('VALIDATION', TOTP_WRONG_MSG);
  await (await users()).updateOne({ _id: u._id }, { $set: { totpSecret: u.totpPending }, $unset: { totpPending: '' } });
  await auditLog(ctx, 'Two-step Sign-in On', 'Auth', u._id, '');
  return publicUser({ ...u, totpSecret: u.totpPending, totpPending: undefined });
}

/** Turn it off (needs the password). */
export async function totpDisable(ctx: Ctx, password: string): Promise<PublicUser> {
  if (!ctx.user) throw fail('AUTH_REQUIRED', 'Please sign in');
  const u = await findUserById(ctx.user.id);
  if (!u) throw fail('NOT_FOUND', 'User not found');
  if (!(await verifyPassword(u, password))) throw fail('VALIDATION', 'Password is incorrect');
  await (await users()).updateOne({ _id: u._id }, { $unset: { totpSecret: '', totpPending: '' } });
  await auditLog(ctx, 'Two-step Sign-in Off', 'Auth', u._id, '');
  return publicUser({ ...u, totpSecret: undefined, totpPending: undefined });
}

/* ------------------------------ permissions ------------------------------ */

export function can(user: (Pick<PublicUser, 'role'> & { access?: UserAccess | null }) | null | undefined, permission: string) {
  if (!user) return false;
  const said = accessSays(user.access, permission);
  if (said !== null) return said;
  const perms = CFG.PERMISSIONS[normalizeRole(user.role)] || [];
  for (const p of perms) {
    if (p === '*' || p === permission) return true;
    if (p.endsWith('.*') && permission.startsWith(p.slice(0, -1))) return true;
  }
  return false;
}

export function requirePerm(ctx: Ctx, permission?: string) {
  if (!ctx || !ctx.user) throw fail('AUTH_REQUIRED', 'Please sign in');
  if (permission && !can(ctx.user, permission)) throw fail('FORBIDDEN', `Your role (${ctx.user.role}) cannot perform: ${permission}`);
}

/* ------------------------------- audit log ------------------------------- */

export async function auditLog(ctx: Ctx | null, action: string, entityType: string, entityId: string, details: string, diff?: { before?: unknown; after?: unknown }) {
  try {
    const user = (ctx && ctx.user) || { name: 'System', role: 'System', email: '' };
    await (await col(CFG.COLL.AUDIT_LOG)).insertOne({
      _id: shortId('LOG') as any,
      timestamp: new Date(),
      user: user.name + ((user as any).email ? ` <${(user as any).email}>` : ''),
      role: (user as any).role || '',
      action,
      entityType: entityType || '',
      entityId: entityId || '',
      details: truncate(details || '', 500),
      ...(diff ? { before: diff.before ?? null, after: diff.after ?? null } : {}),
      ip: ctx?.ip || '',
    });
  } catch (e) {
    console.error('[audit] failed', e);
  }
}

export async function auditList(limit = 200) {
  const rows = await (await col(CFG.COLL.AUDIT_LOG)).find({}).sort({ timestamp: -1 }).limit(Math.min(Number(limit) || 200, 2000)).toArray();
  return rows.map((r: any) => ({
    id: str(r._id),
    timestamp: r.timestamp ? new Date(r.timestamp).toISOString() : '',
    user: str(r.user),
    role: str(r.role),
    action: str(r.action),
    entityType: str(r.entityType),
    entityId: str(r.entityId),
    details: str(r.details) + (r.before || r.after ? ` | before: ${JSON.stringify(r.before)} → after: ${JSON.stringify(r.after)}` : ''),
  }));
}
