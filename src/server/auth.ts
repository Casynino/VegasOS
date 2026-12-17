import "server-only";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { db, rawDb } from "./db";
import { AppError } from "./errors";
import { msg } from "@/i18n/msg";
import { audit } from "./audit";
import { trackDeveloperView } from "./services/developer-view-log";
import { carriesWorkAs, recordWorkAsEnded, type WorkAsEnd } from "./services/work-as-expired";
import { recordWorkAsOfSessionsEnding } from "./services/session-cleanup";
import { keepEndpointRefusal } from "./services/endpoint-refusal";
import { canBeWorkedAs, markWorkingAs, SESSION_COOKIE, sha256, trueActor, withActingAs, withinWorkAsLimit } from "./work-as-session";
import { DEVELOPER_ONLY, DEVELOPER_ROLE_CODE, isDeveloperOnly, isRestaurantDevice, needsOwnShift, SHIFT_FREE_CODES, type PermissionCode } from "@/lib/permissions";

export const STAFF_HINT_COOKIE = "vlh_staff";
export { SESSION_COOKIE };

/**
 * STAFF LOCKDOWN (owner, 2026-12-17): while on, ONLY the Developer account may sign in or stay signed in. Every other
 * account — all staff AND the shared restaurant screen — is treated as signed out on its very next request (a page
 * reload signs them out) and a fresh sign-in is refused with "contact Nino" (see the sign-in action). The Developer
 * keeps full use, including "work as someone" (that session's own account is still the Developer, so it passes this
 * gate). Enforced in two places only: loadSession() below and the sign-in action. Nothing is ever deleted — turning
 * it off restores everyone, and any session still valid resumes.
 *
 * ON by default: a one-line code switch, like the offline switch. To let everyone back in, flip STAFF_LOCKDOWN_DEFAULT
 * to false (or set the env STAFF_LOCKDOWN=false). It is read through a function so a request — and the tests — can turn
 * it on or off; the test suite runs with it OFF (vitest.config.ts) and one test turns it on.
 */
const STAFF_LOCKDOWN_DEFAULT = true;
export function staffLockdownOn(): boolean {
  const env = process.env.STAFF_LOCKDOWN;
  return env === "false" ? false : env === "true" ? true : STAFF_LOCKDOWN_DEFAULT;
}

const SESSION_HOURS = 14; // covers a full reception shift
/** The Developer account is more powerful, so its session is short: 4 hours at most, and 30 minutes without use ends it. */
export const DEVELOPER_SESSION_HOURS = 4;
export const DEVELOPER_IDLE_MINUTES = 30;
const SLIDING_REFRESH_MINUTES = 15;
/** The shared restaurant screen stays signed in: 30 days from its last use, renewed while it is used. */
const DEVICE_SESSION_DAYS = 30;
/** Its cookie lives as long as a browser allows; the server's expiry above is what counts. */
const DEVICE_COOKIE_DAYS = 400;

// OWASP-recommended argon2id parameters.
const ARGON_OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON_OPTS);
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

/** What is wrong with a new password (English — translated where it is shown), or null. */
export function validatePasswordStrength(password: string): string | null {
  if (password.length < 10) return msg("Password must be at least 10 characters.");
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    return msg("Password must contain letters and numbers.");
  }
  return null;
}

export async function requestMeta(): Promise<{ ipAddress: string | null; userAgent: string | null }> {
  const h = await headers();
  const forwarded = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return { ipAddress: forwarded || h.get("x-real-ip") || null, userAgent: h.get("user-agent") };
}

export async function createSession(userId: string): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  const perms = await db.permission.findMany({ where: { roles: { some: { role: { users: { some: { id: userId } } } } } }, select: { code: true } });
  const developer = (await db.user.findUnique({ where: { id: userId }, select: { role: { select: { code: true } } } }))?.role.code === DEVELOPER_ROLE_CODE;
  const device = !developer && isRestaurantDevice(new Set(perms.map((p) => p.code)));
  const expiresAt = new Date(Date.now() + (developer ? DEVELOPER_SESSION_HOURS : device ? DEVICE_SESSION_DAYS * 24 : SESSION_HOURS) * 3600_000);
  const cookieExpires = device ? new Date(Date.now() + DEVICE_COOKIE_DAYS * 24 * 3600_000) : expiresAt;
  const meta = await requestMeta();
  // The sign-in code writes the person's OWN session through the plain client (the write fence on sessions is for work done AS someone).
  await rawDb.session.create({
    data: { tokenHash: sha256(token), userId, expiresAt, ipAddress: meta.ipAddress, userAgent: meta.userAgent },
  });
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: cookieExpires,
  });
  // A hint, not a credential: lets the public site show "Dashboard" instead of "Login".
  jar.set(STAFF_HINT_COOKIE, "1", { httpOnly: false, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", expires: cookieExpires });
}

/**
 * The restaurant screen's cookies, set again with a fresh expiry — from a route the screen calls all
 * day (route handlers can write cookies; pages cannot), so the browser never drops them either.
 */
export async function refreshDeviceCookies(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return;
  const expires = new Date(Date.now() + DEVICE_COOKIE_DAYS * 24 * 3600_000);
  const secure = process.env.NODE_ENV === "production";
  jar.set(SESSION_COOKIE, token, { httpOnly: true, secure, sameSite: "lax", path: "/", expires });
  jar.set(STAFF_HINT_COOKIE, "1", { httpOnly: false, secure, sameSite: "lax", path: "/", expires });
}

export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  // Signing out ends THIS session — also a Developer's, also while working as someone (the person's own session, not an account change).
  if (token) {
    const where = { tokenHash: sha256(token) };
    // A Developer's session that still carries a work-as (a new sign-in in the same browser; a Stop already cleared its own) gets its
    // "work as ended" entry before the row goes — no request will ever come on it to write it down.
    let ipAddress: string | null = null;
    try { ipAddress = (await requestMeta()).ipAddress; } catch { /* no address: the entry is still written */ }
    await recordWorkAsOfSessionsEnding(where, ipAddress);
    await rawDb.session.deleteMany({ where });
  }
  jar.delete(SESSION_COOKIE);
  jar.delete(STAFF_HINT_COOKIE);
}

/** Hash of this browser's session token (to tell "this device" apart from others). */
export async function currentSessionTokenHash(): Promise<string | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token ? sha256(token) : null;
}

export interface CurrentUser {
  id: string;
  email: string;
  fullName: string;
  /** Their own interface language (User.preferredLanguage) — presentation only, never used for access. */
  locale: string;
  roleCode: string;
  roleName: string;
  /** DEVELOPER only for an account whose role is the Developer role — read from the database on every request, never from the browser. */
  actorType: "DEVELOPER" | "STAFF";
  mustChangePassword: boolean;
  /** Switched the alert bell off (for them, everywhere). */
  soundOff: boolean;
  permissions: ReadonlySet<PermissionCode>;
  /**
   * The TRUE authenticated identity: the account whose password opened this session. It is the Developer's own id while working as someone
   * (then id / fullName / roleCode… are the person's being worked as), otherwise the same as id. Everything that says WHO DID IT (the audit
   * trail, a Developer's logs) uses these two; everything that says WHAT THEY MAY DO / WHOSE DATA uses id and permissions.
   */
  actorId: string;
  actorName: string;
  /** Set while a Developer works as someone else: who they really are and since when. Null for everyone else. */
  workAs: { developerId: string; developerName: string; startedAt: Date } | null;
}

/** The signed-in person for this request, as read from the database — and the session row's own facts, for the "last seen" update. */
interface Loaded {
  user: CurrentUser;
  sessionId: string;
  lastSeenAt: Date;
  /** The session's own account holds the Developer role. */
  developer: boolean;
  /** The shared restaurant screen (a long session that renews itself). */
  device: boolean;
  /** The "last seen" update was already considered for this request. */
  touched: boolean;
}

/**
 * Read the signed-in person for this request (one read, shared by getCurrentUser and getCurrentUserQuiet). It does NOT count the request as the
 * person USING the system — see touchSession: the page loads and actions do; a background poll does not, otherwise an open tab would keep a
 * Developer's 30-minute idle rule from ever ending the session.
 */
async function loadSession(): Promise<Loaded | null> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;

  const session = await db.session.findUnique({
    where: { tokenHash: sha256(token) },
    include: {
      user: { include: { role: { include: { permissions: { include: { permission: true } } } } } },
    },
  });
  if (!session) return null;
  // A Developer's work-as that stops by itself (its 4 hours, the person switched off, the session over) is written down the first time it is noticed.
  const endedByItself = async (why: WorkAsEnd) => {
    if (session.user.role.code !== DEVELOPER_ROLE_CODE || !carriesWorkAs(session)) return;
    let ipAddress: string | null = null;
    try { ipAddress = (await requestMeta()).ipAddress; } catch { /* no address: the entry is still written */ }
    await recordWorkAsEnded(session, { id: session.user.id, fullName: session.user.fullName }, why, ipAddress);
  };
  if (session.expiresAt < new Date() || !session.user.isActive) { await endedByItself("session"); return null; }

  const { user } = session;
  const permissions = new Set(user.role.permissions.map((rp) => rp.permission.code as PermissionCode));
  const developer = user.role.code === DEVELOPER_ROLE_CODE;
  // STAFF LOCKDOWN (see the switch at the top): only the Developer may be signed in. Anyone else — staff and the
  // shared restaurant screen — is treated as signed out from here, so their next request / reload drops them to the
  // sign-in page. The session row is left untouched (nothing deleted), so turning the switch off restores them.
  if (!developer && staffLockdownOn()) return null;
  const device = !developer && isRestaurantDevice(permissions);
  // The Developer's session is short and ends when unused; the restaurant screen keeps a long one; anyone else is back to 14 hours.
  if (developer && (Date.now() > session.createdAt.getTime() + DEVELOPER_SESSION_HOURS * 3600_000 || Date.now() - session.lastSeenAt.getTime() > DEVELOPER_IDLE_MINUTES * 60_000)) { await endedByItself("session"); return null; }
  if (!developer && !device && Date.now() > session.createdAt.getTime() + SESSION_HOURS * 3600_000) return null;
  const loaded = (current: CurrentUser): Loaded => ({ user: current, sessionId: session.id, lastSeenAt: session.lastSeenAt, developer, device, touched: false });
  const own: CurrentUser = {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    locale: user.preferredLanguage,
    roleCode: user.role.code,
    roleName: user.role.name,
    actorType: developer ? "DEVELOPER" : "STAFF",
    mustChangePassword: user.mustChangePassword,
    soundOff: user.alertSoundOff,
    permissions,
    actorId: user.id,
    actorName: user.fullName,
    workAs: null,
  };

  // WORK AS: honoured only for a session whose OWN user is the Developer, for 4 hours, and only for an active staff account — otherwise
  // (a staff session with a forged row, an old one, a switched-off or removed person) the Developer is simply themselves.
  if (!developer) return loaded(own);
  // Nothing to honour: either not working as anyone, or the 4 hours are over, or the person was removed (the row keeps the start time but loses the person).
  if (!session.workAsUserId || !withinWorkAsLimit(session.workAsStartedAt)) {
    await endedByItself(session.workAsUserId ? "limit" : "account");
    return loaded(own);
  }
  const target = await db.user.findUnique({ where: { id: session.workAsUserId }, include: { role: { include: { permissions: { include: { permission: true } } } } } });
  if (!target || !canBeWorkedAs(target)) { await endedByItself("account"); return loaded(own); }
  return loaded({
    id: target.id,
    email: target.email,
    fullName: target.fullName,
    locale: target.preferredLanguage,
    roleCode: target.role.code,
    roleName: target.role.name,
    actorType: "DEVELOPER", // still the Developer: money stays walled off and the decision gates keep refusing
    mustChangePassword: false, // the Developer never meets the person's "choose a new password" gate
    soundOff: target.alertSoundOff,
    permissions: permissionsWhileWorkingAs(target.role.permissions.map((rp) => rp.permission.code as PermissionCode)),
    actorId: user.id,
    actorName: user.fullName,
    workAs: { developerId: user.id, developerName: user.fullName, startedAt: session.workAsStartedAt as Date },
  });
}

/**
 * This request IS the person using the system: renew the session's "last seen" (and the restaurant screen's long expiry). Done once per request.
 * A Developer's "last seen" is kept fresh every minute, so the 30-minute idle rule means 30 minutes of real inactivity (not 15 to 30).
 */
async function touchSession(loaded: Loaded): Promise<void> {
  if (loaded.touched) return;
  loaded.touched = true;
  if (Date.now() - loaded.lastSeenAt.getTime() <= (loaded.developer ? 1 : SLIDING_REFRESH_MINUTES) * 60_000) return;
  // The shared restaurant screen never signs itself out while it is in use.
  const renew = loaded.device ? { expiresAt: new Date(Date.now() + DEVICE_SESSION_DAYS * 24 * 3600_000) } : {};
  await rawDb.session.update({ where: { id: loaded.sessionId }, data: { lastSeenAt: new Date(), ...renew } });
}

/** One read of the session per request, shared by the two readers below. */
const loadedSession = cache(loadSession);

/**
 * What a Developer holds while working as someone: FULL ACCESS (owner, 2026-10-19: "when I work as someone it should be full access — I should be
 * able to change, add, modify anything, because I am working as that person"): exactly the person's own rights — money, menu, prices, accounts,
 * passwords, shifts, everything. Only the Developer-only rights are never handed over (the person holds none anyway). The set is still marked as a
 * Developer working as them, and the audit trail keeps saying who really acted ("Nino (Developer) as Neema"). Also used to find the person's home page.
 */
export function permissionsWhileWorkingAs(theirs: Iterable<string>): Set<PermissionCode> {
  const blocked = new Set<string>(DEVELOPER_ONLY);
  return markWorkingAs(new Set([...theirs].filter((p) => !blocked.has(p)) as PermissionCode[]));
}

/**
 * For the Developer's OWN console powers that must not be used from inside a "work as" (suspend, delete or add accounts or customers, sign-outs
 * from the Access page): throws while a Developer is working as someone. It is no longer used on the person's own screens — working as someone,
 * the Developer may change anything that person can (owner, 2026-10-19).
 * `what` finishes the sentence: "While you are working as someone you cannot {what}."
 */
export function assertNotWorkAs(user: { workAs?: object | null } | null | undefined, what: string): void {
  if (user?.workAs) throw new AppError(`While you are working as someone you cannot ${what}.`, "FORBIDDEN");
}

/** The authenticated staff user for this request, or null. Cached per request. Counts as the person USING the system: a page load, an action. */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  const loaded = await loadedSession();
  if (!loaded) return null;
  await touchSession(loaded);
  return loaded.user;
});

/**
 * The same person, for background polls and for reading a language (the alert bell's and the order boards' JSON polls, the translator): a
 * Developer's session is NOT renewed by it, so a poll — or an old tab left open — can never keep the 30-minute idle rule from ending the
 * session. Staff are renewed exactly as before (the bell keeps the reception screen signed in).
 */
export const getCurrentUserQuiet = cache(async (): Promise<CurrentUser | null> => {
  const loaded = await loadedSession();
  if (!loaded) return null;
  if (!loaded.developer) await touchSession(loaded);
  return loaded.user;
});

export function can(user: CurrentUser | null, permission: PermissionCode): boolean {
  return !!user && user.permissions.has(permission);
}

/**
 * Like can(), for a right that lets someone DECIDE about money — discount a bill, give free nights, let a guest leave owing, bill another
 * guest's room, change a limit, regenerate a financial report. The Developer holds the Boss-level dashboard rights so that it can look at
 * everything, but those rights never let it decide: only the Boss, the MD and the managers make these decisions (owner, 2026-10-14).
 */
export function canDecide(user: CurrentUser | null, permission: PermissionCode): boolean {
  // The Developer on its own account never decides; working as someone it decides as that person (owner, 2026-10-19: full access).
  return !!user && (user.actorType !== "DEVELOPER" || !!user.workAs) && user.permissions.has(permission);
}

/** For pages/layouts: redirect to login when signed out. */
export async function requireUser(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) redirect("/staff/login");
  return user;
}

/** The person's own open reception shift, if any (one small query, once per request). */
export const getMyOpenShift = cache(async (userId: string) =>
  db.actualShift.findFirst({ where: { userId, endedAt: null, department: "RECEPTION" }, select: { id: true, businessDate: true, startedAt: true } }));

/**
 * A receptionist does reception work only inside their own open shift: every page and action of
 * theirs goes through here. Starting / closing the shift, its notes and their own shifts and
 * collections (any shifts.* code) stay open — so does their account (no code at all).
 */
async function withoutShift(user: CurrentUser, anyOf: PermissionCode[]) {
  // A Developer working as someone is not on that person's shift and never starts one for them.
  if (user.workAs) return false;
  if (!anyOf.length || !needsOwnShift(user.permissions) || anyOf.some((p) => SHIFT_FREE_CODES.has(p))) return false;
  return !(await getMyOpenShift(user.id));
}

/**
 * The Developer's refused attempts (a page or an action they may not use) are kept in the audit trail — they show a permission
 * problem to investigate. Best effort: it never changes what the person sees.
 */
export async function logDeveloperDenied(user: CurrentUser, anyOf: PermissionCode[], kind: "page" | "action"): Promise<void> {
  if (user.actorType !== "DEVELOPER") return;
  try {
    const { ipAddress } = await requestMeta();
    // The refusal is the DEVELOPER's (also while working as someone: then it says as whom).
    const who = trueActor(user);
    await audit(db, { userId: who.id, label: who.label, ipAddress }, {
      action: "developer.denied", entityType: "Permission", entityId: anyOf.join(","),
      after: withActingAs({ kind, needs: anyOf, path: (await headers()).get("x-pathname") }, who.actingAs),
    });
  } catch { /* the audit trail must never break a request */ }
}

/** For pages: redirect when the permission is missing — and a receptionist without an open shift to "Start shift". */
export async function requirePagePermission(...anyOf: PermissionCode[]): Promise<CurrentUser> {
  const user = await requireUser();
  if (!anyOf.some((p) => user.permissions.has(p))) {
    await logDeveloperDenied(user, anyOf, "page");
    // Someone who is NOT a Developer at the Developer's door (a page that needs the Developer-only right) leaves a trace under their own name:
    // the same bounded entry the Developer's actions keep (once per person per 10 minutes). It never changes the answer.
    if (user.actorType !== "DEVELOPER" && anyOf.some(isDeveloperOnly)) await keepEndpointRefusal(user);
    redirect("/staff/forbidden");
  }
  if (await withoutShift(user, anyOf)) {
    const path = (await headers()).get("x-pathname");
    redirect(`/staff/start-shift${path && /^\/(staff|reception)\//.test(path) ? `?next=${encodeURIComponent(path)}` : ""}`);
  }
  // A Developer's visit to a sensitive page is written to the audit trail (once per page per 10 minutes, after the page is sent; it never blocks).
  // This covers the older /finance pages too, which do not sit under the /staff layout.
  if (user.actorType === "DEVELOPER") await trackDeveloperView(user);
  return user;
}

/**
 * For server actions where a person DECIDES about money (see canDecide): the same as authorize(), but a Developer is always refused — the
 * refusal is written to the audit trail like any other refused Developer attempt.
 */
export async function authorizeDecision(...anyOf: PermissionCode[]): Promise<CurrentUser> {
  const user = await authorize(...anyOf);
  // The Developer on its own account is refused; working as someone it decides as that person (owner, 2026-10-19: full access).
  if (user.actorType === "DEVELOPER" && !user.workAs) {
    await logDeveloperDenied(user, anyOf, "action");
    throw new AppError("The Developer account cannot make this decision. Use the Boss, the MD or a manager account.", "FORBIDDEN");
  }
  return user;
}

/** For server actions and route handlers: throw when not permitted (a receptionist: also without an open shift). */
export async function authorize(...anyOf: PermissionCode[]): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) throw new AppError("Your session has expired. Please sign in again.", "UNAUTHENTICATED");
  if (anyOf.length && !anyOf.some((p) => user.permissions.has(p))) {
    await logDeveloperDenied(user, anyOf, "action");
    throw new AppError("You do not have permission to do this.", "FORBIDDEN");
  }
  if (await withoutShift(user, anyOf)) throw new AppError("You have no active shift — start your shift (or ask a manager) before doing reception work.", "FORBIDDEN");
  return user;
}
