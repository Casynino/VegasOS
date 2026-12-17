import { randomInt } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GUEST LOCKDOWN (owner, 2026-12-17): while the switch is on, customers can still see the public website, but no guest
 * action goes through — no booking, no food order, no payment, no request. The whole rest of the suite runs with the
 * switch OFF (vitest.config.mts: GUEST_LOCKDOWN="false"); here we turn it on with vi.stubEnv and prove that guest write
 * actions are refused with a clean "temporarily unavailable" message and that nothing is written, then that turning it
 * off again lets a guest order through exactly as before. See src/server/guest-lockdown.ts.
 */
const { IP } = vi.hoisted(() => ({ IP: `41.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}` }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": IP, "user-agent": "vitest" }),
  cookies: async () => ({ get: () => undefined, set: () => {} }),
}));

import { db } from "@/server/db";
import { placeOnlineOrderAction } from "@/app/order/actions";
import { confirmBookingAction } from "@/app/(public)/[lang]/book/actions";
import { resetBusinessData } from "../support/helpers";

const CLOSED = "This is temporarily unavailable right now. Please contact the hotel.";
const BEER = "mi_beers_safari";
const key = () => Array.from({ length: 32 }, () => "0123456789abcdef"[randomInt(16)]).join("");
const phone = () => `07${randomInt(10_000_000, 99_999_999)}`;

describe("guest lockdown: booking, ordering and payment closed to the public", () => {
  beforeEach(async () => {
    await resetBusinessData();
    await db.menuItem.updateMany({ where: { id: BEER }, data: { isAvailable: true, isActive: true } });
    await db.hotelSettings.updateMany({ data: { publicOrderingEnabled: true } });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("refuses a guest food order and writes nothing while the lockdown is on", async () => {
    vi.stubEnv("GUEST_LOCKDOWN", "true");
    const k = key();
    const r = await placeOnlineOrderAction({ clientKey: k, items: [{ menuItemId: BEER, quantity: 1 }], name: "Mary Walker", phone: phone(), kind: "DINE_IN" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe(CLOSED);
      expect(r.code).toBe("UNAVAILABLE");
    }
    expect(await db.restaurantOrder.count({ where: { clientKey: k } })).toBe(0);
  });

  it("refuses a website booking while the lockdown is on, before any input is processed", async () => {
    vi.stubEnv("GUEST_LOCKDOWN", "true");
    const before = await db.reservation.count();
    const r = await confirmBookingAction(undefined, new FormData());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe(CLOSED);
    expect(await db.reservation.count()).toBe(before);
  });

  it("lets a guest order through again once the lockdown is off", async () => {
    vi.stubEnv("GUEST_LOCKDOWN", "false");
    const k = key();
    const r = await placeOnlineOrderAction({ clientKey: k, items: [{ menuItemId: BEER, quantity: 1 }], name: "Mary Walker", phone: phone(), kind: "DINE_IN" });
    expect(r.ok, r.ok ? "" : r.error).toBe(true);
    expect(await db.restaurantOrder.count({ where: { clientKey: k } })).toBe(1);
  });
});
