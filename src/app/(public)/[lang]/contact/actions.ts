"use server";

import { z } from "zod";
import { db } from "@/server/db";
import { requestMeta } from "@/server/auth";
import { AppError, runAction, type ActionResult } from "@/server/errors";
import { assertGuestActionsOpen } from "@/server/guest-lockdown";
import { rateLimit } from "@/server/rate-limit";
import { parseInput } from "@/server/validation";
import { CONTACT_SUBJECTS } from "@/components/public/site-config";
import { msg } from "@/i18n/msg";

const subjects = CONTACT_SUBJECTS.map((s) => s.label) as [string, ...string[]];

const contactSchema = z
  .object({
    name: z.string().trim().min(2, msg("Please enter your name.")).max(120, msg("Name is too long.")),
    email: z.union([z.literal(""), z.email(msg("Enter a valid email address.")).max(160)]).optional(),
    phone: z.union([z.literal(""), z.string().trim().max(30).regex(/^\+?[\d\s().-]{7,}$/, msg("Enter a valid phone number."))]).optional(),
    subject: z.enum(subjects, msg("Choose a subject.")),
    message: z.string().trim().min(10, msg("Please write a little more (at least 10 characters).")).max(3000, msg("Please keep your message under 3,000 characters.")),
    hp_field: z.string().optional(), // honeypot (checked below: a filled one is dropped quietly)
  })
  .refine((v) => Boolean(v.email || v.phone), { message: msg("Give us an email or phone number so we can reply."), path: ["email"] });

export async function sendContactMessage(_prev: ActionResult<null> | undefined, formData: FormData): Promise<ActionResult<null>> {
  return runAction(async () => {
    assertGuestActionsOpen();
    const { ipAddress } = await requestMeta();
    // Bots that fill the hidden field get a normal-looking response and nothing is stored.
    if (String(formData.get("hp_field") ?? "")) return null;
    await rateLimit(`web-contact:${ipAddress ?? "unknown"}`, 5, 600);
    const v = parseInput(contactSchema, formData);
    if (!v) throw new AppError("Please check the form.");
    await db.contactMessage.create({
      data: {
        name: v.name,
        email: v.email?.toLowerCase() || null,
        phone: v.phone || null,
        subject: v.subject,
        message: v.message,
        ipAddress,
      },
    });
    return null;
  }, msg("Thank you — your message has been sent. We’ll reply as soon as possible."));
}
