import "server-only";
import { AppError } from "./errors";
import { msg } from "@/i18n/msg";

/**
 * GUEST LOCKDOWN (owner, 2026-12-17): while on, customers can still SEE the public website, but no guest action goes
 * through — no booking, no food order, no payment, no request. Each guest WRITE action calls assertGuestActionsOpen()
 * at the top, which stops it with a friendly "temporarily unavailable" message; viewing the site, menus and prices,
 * payment-status checks and cancelling a wait stay open. The Developer still does everything through the staff /
 * reception flows (those are different actions and are never gated here), which is why only the Developer can book or
 * order right now (together with the staff sign-in lockdown — see [[vegas-staff-lockdown]] / staffLockdownOn).
 *
 * ON by default: a one-line code switch, like the staff lockdown and the offline switch. To reopen booking / ordering
 * for everyone, flip GUEST_LOCKDOWN_DEFAULT to false (or set env GUEST_LOCKDOWN=false). Read through a function so a
 * request — and the tests — can turn it on or off; the test suite runs with it OFF (vitest.config.mts) and one test
 * turns it on. Nothing is deleted or changed; flipping it off reopens everything exactly as before.
 */
const GUEST_LOCKDOWN_DEFAULT = true;
export function guestLockdownOn(): boolean {
  const env = process.env.GUEST_LOCKDOWN;
  return env === "false" ? false : env === "true" ? true : GUEST_LOCKDOWN_DEFAULT;
}

/**
 * Guard at the top of every guest WRITE action (booking, ordering, payment, requests, transport, spin, contact).
 * Throws a friendly, translatable "temporarily unavailable" error while the lockdown is on; runAction() turns it into
 * the message the customer sees. A no-op when the lockdown is off.
 */
export function assertGuestActionsOpen(): void {
  if (guestLockdownOn()) {
    throw new AppError(msg("This is temporarily unavailable right now. Please contact the hotel."), "UNAVAILABLE");
  }
}
