// ============================================================================
// RENEWABLY.IE — PUBLIC CONTACT FORM API
// ============================================================================
// POST /api/contact
//
// Accepts form submissions from the public contact page,
// saves them to Supabase, and sends email notifications via Postmark.
// ============================================================================

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase";
import { sendEmail, isPostmarkConfigured, getFromEmail } from "@/lib/postmark";
import { logger } from "@/lib/logger";
import { sanitizeSearchQuery, escapeHtml } from "@/lib/crm-validation";
import { validateCsrfOrigin } from "@/lib/crm-route-helpers";

// ============================================================================
// TYPES
// ============================================================================

interface ContactFormData {
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  company?: string;
  jobsPerMonth?: string;
  message: string;
  source?: string;
  qualification?: Record<string, string>;
  painPoints?: string[];
}

// ============================================================================
// RATE LIMITING (in-memory)
// ============================================================================

const contactRateLimits = new Map<string, { count: number; expiresAt: number }>();

if (typeof globalThis !== "undefined") {
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of contactRateLimits) {
      if (entry.expiresAt <= now) contactRateLimits.delete(key);
    }
  }, 60_000).unref();
}

function checkContactRateLimit(ip: string): { allowed: boolean; retryAfterMs: number } {
  const now = Date.now();
  const entry = contactRateLimits.get(ip);
  if (!entry || now > entry.expiresAt) {
    contactRateLimits.set(ip, { count: 1, expiresAt: now + 15 * 60 * 1000 }); // 15 min window
    return { allowed: true, retryAfterMs: 0 };
  }
  entry.count++;
  if (entry.count >= 5) {
    return { allowed: false, retryAfterMs: entry.expiresAt - now };
  }
  return { allowed: true, retryAfterMs: 0 };
}

function getClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  const realIp = request.headers.get("x-real-ip");
  if (realIp) return realIp;
  return "unknown";
}

// ============================================================================
// POST HANDLER
// ============================================================================

export async function POST(request: NextRequest) {
  try {
    if (!validateCsrfOrigin(request)) {
      return NextResponse.json({ error: "Invalid request origin" }, { status: 403 });
    }

    // Rate limiting: max 5 submissions per 15 minutes per IP
    const clientIp = getClientIp(request);
    const { allowed, retryAfterMs } = checkContactRateLimit(clientIp);
    if (!allowed) {
      const retryAfterSec = Math.ceil(retryAfterMs / 1000);
      return NextResponse.json(
        { error: `Too many submissions. Please try again in ${retryAfterSec} seconds.` },
        { status: 429, headers: { "Retry-After": String(retryAfterSec) } }
      );
    }

    const body: ContactFormData = await request.json();

    // Validate required fields
    if (!body || typeof body !== "object" || [body.firstName, body.lastName, body.email, body.message].some(value => typeof value !== "string") || [body.phone, body.company, body.jobsPerMonth].some(value => value != null && typeof value !== "string")) {
      return NextResponse.json({ error: "Please check the form details and try again." }, { status: 400 });
    }
    if (body.painPoints !== undefined && (!Array.isArray(body.painPoints) || body.painPoints.length > 6 || body.painPoints.some(point => typeof point !== "string" || point.length > 200))) {
      return NextResponse.json({ error: "Please check the selected topics." }, { status: 400 });
    }
    const { firstName, lastName, email, message } = body;
    const selectedTopics = body.painPoints?.join("; ") || "";

    if (!firstName?.trim() || firstName.trim().length > 100) {
      return NextResponse.json({ error: "First name is required (max 100 characters)" }, { status: 400 });
    }
    if (!lastName?.trim() || lastName.trim().length > 100) {
      return NextResponse.json({ error: "Last name is required (max 100 characters)" }, { status: 400 });
    }
    if (!email?.trim() || !isValidEmail(email) || email.trim().length > 254) {
      return NextResponse.json({ error: "A valid email address is required" }, { status: 400 });
    }
    if (!message?.trim() || message.trim().length > 5000) {
      return NextResponse.json({ error: "Please include a message (max 5,000 characters)" }, { status: 400 });
    }

    const fullName = `${firstName.trim()} ${lastName.trim()}`;

    // Optional lead source + qualification answers (sent by the website popup).
    const source = typeof body.source === "string" ? body.source.trim().slice(0, 60) : "";
    const qualEntries: [string, string][] =
      body.qualification && typeof body.qualification === "object"
        ? Object.entries(body.qualification)
            .filter(([k, v]) => k && typeof v === "string" && v.trim())
            .slice(0, 8)
            .map(([k, v]) => [String(k).slice(0, 60), String(v).trim().slice(0, 200)])
        : [];
    const qualText = qualEntries.map(([k, v]) => `${k}: ${v}`).join("\n");

    // ── 1. Save to Supabase ───────────────────────────────────────────────
    let savedContact = false;
    let companyId: string | null = null;

    try {
      const supabase = createServiceClient();

      // Every lead gets a company so it ALWAYS lands as a pipeline deal. A lead
      // with no company name (common from the popup) previously failed the deal
      // insert (deals.company_id is required) and silently never reached the
      // pipeline. Fall back to the person's name so nothing is dropped.
      const companyName = body.company?.trim() || fullName;
      {
        const { data: existingCompany } = await supabase
          .from("companies")
          .select("id")
          .ilike("name", sanitizeSearchQuery(companyName))
          .limit(1)
          .single();

        if (existingCompany) {
          companyId = existingCompany.id;
        } else {
          // Create a new company as prospect
          const { data: newCompany } = await supabase
            .from("companies")
            .insert({
              name: companyName,
              status: "prospect",
              counties: "",
              seai_reg: "",
              team_size: 1,
              installs_per_year: 0,
              notes: `Created from website ${source || "contact form"} by ${fullName}`,
            })
            .select("id")
            .single();

          if (newCompany) {
            companyId = newCompany.id;
            // Create onboarding record
            try {
              await supabase.from("onboarding").insert({
                company_id: companyId,
                solarpilot_progress: 0,
                ai_workforce_progress: 0,
              });
            } catch {}
          }
        }
      }

      // Create contact record — Supabase returns { error } instead of throwing,
      // so we MUST inspect it; a rejected insert must never look saved.
      const { data: contact, error: contactError } = await supabase
        .from("contacts")
        .insert({
          company_id: companyId,
          name: fullName,
          email: email.trim(),
          phone: body.phone?.trim() || null,
          role: body.company?.trim() ? "Prospect" : null,
          is_decision_maker: true,
          notes: `Website enquiry: ${message.trim()}${selectedTopics ? `\nSelected topics: ${selectedTopics}` : ""}`,
        })
        .select("id")
        .single();

      if (contactError) {
        logger.error("Contact insert failed — lead not written to CRM", {
          error: contactError.message,
          name: fullName,
          email: email.trim(),
        });
      }

      // Create a deal in the pipeline (new_lead stage). This deal IS the
      // CRM-visible lead, so its success is what "captured" really means.
      const estimatedValue = estimateDealValue(body.jobsPerMonth?.trim());

      const { error: dealError } = await supabase.from("deals").insert({
        company_id: companyId,
        product: "solarpilot",
        mrr: Math.round(estimatedValue / 12),
        setup_fee: 0,
        stage: "new_lead",
        value: estimatedValue,
        notes: [
          `${source || "Website"} enquiry from ${fullName}`,
          qualText,
          message.trim() ? `Message: ${message.trim()}` : "",
          selectedTopics ? `Selected topics: ${selectedTopics}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      });

      if (dealError) {
        logger.error("Deal insert failed — lead did not reach the CRM pipeline", {
          error: dealError.message,
          name: fullName,
          email: email.trim(),
        });
      }

      // The lead is genuinely captured only if it landed in the CRM.
      savedContact = !contactError && !dealError && Boolean(contact);
      if (savedContact) {
        logger.info("Contact form saved to CRM", { name: fullName, email: email.trim(), companyId });
      }
    } catch (dbError) {
      logger.warn("Could not save contact to Supabase", {
        error: dbError instanceof Error ? dbError.message : String(dbError),
      });
    }

    // ── 2. Send notification email to cal@renewably.ie ──────────────────
    let emailSent = false;

    try {
      const subject = `New lead: ${fullName}${source ? ` (${source})` : ""}`;
      const row = (label: string, value: string) =>
        `<tr><td style="color:rgba(255,255,255,0.5);padding:8px 0;font-size:13px;width:32%;vertical-align:top;">${label}</td><td style="color:#fff;padding:8px 0;font-size:14px;">${value}</td></tr>`;
      const qualBlock = qualEntries.length
        ? `<tr><td style="padding:4px 28px 4px;">
             <p style="margin:14px 0 10px;color:rgba(255,255,255,0.45);font-size:11px;text-transform:uppercase;letter-spacing:0.06em;">What they need</p>
             <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:rgba(243,216,64,0.08);border:1px solid rgba(243,216,64,0.18);border-radius:12px;">
               <tr><td style="padding:8px 16px;">
                 <table width="100%" style="border-collapse:collapse;">
                   ${qualEntries
                     .map(
                       ([k, v]) =>
                         `<tr><td style="color:rgba(255,255,255,0.55);padding:7px 0;font-size:13px;width:44%;vertical-align:top;">${escapeHtml(k)}</td><td style="color:#fff;padding:7px 0;font-size:14px;font-weight:600;">${escapeHtml(v)}</td></tr>`
                     )
                     .join("")}
                 </table>
               </td></tr>
             </table>
           </td></tr>`
        : "";
      const htmlBody = `
<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0A0A0A;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0A0A0A;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#141414;border-radius:18px;overflow:hidden;border:1px solid rgba(255,255,255,0.06);">
        <tr><td style="background:#F3D840;padding:18px 28px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
            <td style="font-size:18px;font-weight:800;color:#0A0A0A;">Renewably</td>
            <td align="right" style="font-size:11px;font-weight:700;color:#0A0A0A;opacity:0.65;text-transform:uppercase;letter-spacing:0.06em;">New lead</td>
          </tr></table>
        </td></tr>
        <tr><td style="padding:26px 28px 6px;">
          <h1 style="margin:0;color:#fff;font-size:22px;font-weight:800;">${escapeHtml(fullName)}</h1>
          ${source ? `<p style="margin:6px 0 0;color:#F3D840;font-size:13px;font-weight:600;">via ${escapeHtml(source)}</p>` : ""}
        </td></tr>
        <tr><td style="padding:10px 28px 4px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
            ${row("Email", `<a href="mailto:${escapeHtml(email.trim())}" style="color:#F3D840;text-decoration:none;">${escapeHtml(email.trim())}</a>`)}
            ${body.phone?.trim() ? row("Phone", `<a href="tel:${escapeHtml(body.phone.trim())}" style="color:#fff;text-decoration:none;">${escapeHtml(body.phone.trim())}</a>`) : ""}
            ${body.company?.trim() ? row("Company", escapeHtml(body.company.trim())) : ""}
          </table>
        </td></tr>
        ${qualBlock}
        ${message.trim() ? `<tr><td style="padding:16px 28px 4px;">
          <p style="margin:0 0 8px;color:rgba(255,255,255,0.45);font-size:11px;text-transform:uppercase;letter-spacing:0.06em;">Message</p>
          <p style="margin:0;color:rgba(255,255,255,0.85);font-size:14px;line-height:1.6;">${escapeHtml(message.trim())}</p>
          ${selectedTopics ? `<p style="color:rgba(255,255,255,0.70);font-size:14px;">Selected topics: ${escapeHtml(selectedTopics)}</p>` : ""}
        </td></tr>` : ""}
        <tr><td style="padding:22px 28px 28px;">
          <a href="mailto:${escapeHtml(email.trim())}" style="display:inline-block;background:#F3D840;color:#0A0A0A;font-weight:700;font-size:14px;text-decoration:none;padding:12px 26px;border-radius:9999px;">Reply to ${escapeHtml(firstName.trim())}</a>
        </td></tr>
      </table>
      <p style="max-width:560px;margin:14px auto 0;color:rgba(255,255,255,0.25);font-size:11px;text-align:center;">Renewably lead notification &bull; renewably.ie</p>
    </td></tr>
  </table>
</body></html>`;

      const textBody = [
        `New lead: ${fullName}`,
        source ? `Via: ${source}` : "",
        `Email: ${email.trim()}`,
        body.phone?.trim() ? `Phone: ${body.phone.trim()}` : "",
        body.company?.trim() ? `Company: ${body.company.trim()}` : "",
        qualText ? `\nWhat they need:\n${qualText}` : "",
        message.trim() ? `\nMessage:\n${message.trim()}` : "",
        selectedTopics ? `\nSelected topics: ${selectedTopics}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      // sendEmail resolves on failure (returns { success:false }) instead of
      // throwing, so read the result — do not assume the send worked.
      const notifyResult = await sendEmail({
        to: "cal@renewably.ie",
        subject,
        htmlBody,
        textBody,
        replyTo: email.trim(),
        tag: "contact-form-notification",
        metadata: { source: "website", contactName: fullName, contactEmail: email.trim() },
      });
      emailSent = notifyResult?.success === true;
      if (!emailSent) {
        logger.warn("Contact notification email not delivered", {
          error: notifyResult?.error,
          email: email.trim(),
        });
      }
    } catch (emailError) {
      logger.warn("Could not send contact notification email", {
        error: emailError instanceof Error ? emailError.message : String(emailError),
      });
    }

    if (!savedContact && !emailSent) {
      logger.error("Both database save and email notification failed for contact form");
      return NextResponse.json({ success: false, message: "Sorry, we could not record your enquiry. Please email cal@renewably.ie directly." }, { status: 503 });
    }

    // ── 3. Send auto-reply to the submitter ───────────────────────────────
    let autoReplySent = false;

    try {
      const replySubject = "Thanks for reaching out to Renewably";
      const replyHtml = `
<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Thanks for contacting Renewably</title></head>
<body style="margin:0;padding:0;background:#f4f3ef;font-family:Arial,Helvetica,sans-serif;color:#191919;">
  <div style="display:none;max-height:0;overflow:hidden;">Thanks for getting in touch. Cal will review your enquiry and get back to you.</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f3ef;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;">
        <tr><td style="background:#0a0a0a;padding:25px 32px;border-bottom:4px solid #f3d840;">
          <a href="https://renewably.ie" style="color:#ffffff;text-decoration:none;font-size:22px;font-weight:800;letter-spacing:-0.4px;">renewably<span style="color:#f3d840;">.</span></a>
        </td></tr>
        <tr><td style="padding:38px 32px 34px;">
          <h1 style="margin:0 0 24px;font-size:26px;line-height:1.2;color:#111111;">Thanks for getting in touch.</h1>
          <p style="margin:0 0 16px;font-size:16px;line-height:1.7;">Hi ${escapeHtml(firstName.trim())},</p>
          <p style="margin:0 0 16px;font-size:16px;line-height:1.7;">Your enquiry has been received. I will review what you have shared and get back to you to discuss the next step.</p>
          <p style="margin:0 0 24px;font-size:16px;line-height:1.7;">If you would like to add anything in the meantime, just reply to this email.</p>
          <p style="margin:0;font-size:16px;line-height:1.6;">Thanks,<br><strong>Cal Chesters</strong><br><span style="color:#5d5d5d;font-size:14px;">Founder, Renewably</span></p>
        </td></tr>
        <tr><td style="padding:20px 32px;background:#faf9f6;border-top:1px solid #e8e6e1;color:#666666;font-size:13px;line-height:1.6;">
          Practical AI and better operations for solar businesses.<br>
          <a href="mailto:cal@renewably.ie" style="color:#333333;">cal@renewably.ie</a> &nbsp;|&nbsp; <a href="https://renewably.ie" style="color:#333333;">renewably.ie</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

      const replyText = `Hi ${firstName.trim()},\n\nYour enquiry has been received. I will review what you have shared and get back to you to discuss the next step.\n\nIf you would like to add anything in the meantime, just reply to this email.\n\nThanks,\nCal Chesters\nFounder, Renewably\ncal@renewably.ie\nhttps://renewably.ie`;

      const reply = await sendEmail({
        to: email.trim(),
        subject: replySubject,
        htmlBody: replyHtml,
        textBody: replyText,
        tag: "contact-form-auto-reply",
        metadata: { source: "website" },
      });
      autoReplySent = reply.success === true;
    } catch (replyError) {
      logger.warn("Could not send auto-reply email", {
        error: replyError instanceof Error ? replyError.message : String(replyError),
      });
    }

    // ── 4. Return success ─────────────────────────────────────────────────
    logger.info("Contact form submission received", {
      name: fullName,
      email: email.trim(),
      company: body.company?.trim() || "N/A",
      savedToDb: savedContact,
      notificationSent: emailSent,
      autoReplySent,
      postmarkConfigured: isPostmarkConfigured(),
    });

    return NextResponse.json({
      success: true,
      message: "Thank you! Cal will review your enquiry and get back to you.",
    });
  } catch (error) {
    logger.error("Contact form unhandled error", { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      { error: "An unexpected error occurred. Please try again or email cal@renewably.ie directly." },
      { status: 500 }
    );
  }
}

// ============================================================================
// VALIDATION HELPERS
// ============================================================================

function isValidEmail(email: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email.trim());
}

function estimateDealValue(jobsPerMonth?: string): number {
  if (!jobsPerMonth) return 15000;
  const range = jobsPerMonth.toLowerCase();
  if (range.includes("50+")) return 24000;
  if (range.includes("20-50")) return 18000;
  if (range.includes("10-20")) return 15000;
  if (range.includes("5-10")) return 12000;
  return 12000;
}
