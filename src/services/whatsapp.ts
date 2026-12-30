import { prisma } from '../lib/prisma.js';
import { eventService } from './events.js';

export type WhatsAppEventType =
  | 'new_enquiry'
  | 'missed_call'
  | 'appointment_booked'
  | 'collateral_share';

const DEFAULT_PHONE_NUMBER_ID =
  process.env.META_WA_PHONE_NUMBER_ID || '1314579088403220';
const DEFAULT_WA_TOKEN =
  process.env.META_WA_ACCESS_TOKEN ||
  process.env.TALKAR_META_WA_TOKEN ||
  '';
const GRAPH_API_VERSION = process.env.META_WA_API_VERSION || 'v23.0';
const N8N_SALES_WHATSAPP_WEBHOOK_URL =
  process.env.N8N_SALES_WHATSAPP_WEBHOOK_URL === undefined
    ? 'https://n8n.talkar.in/webhook/universal-sales-whatsapp'
    : process.env.N8N_SALES_WHATSAPP_WEBHOOK_URL.trim();
const N8N_SALES_AI_REPLY_WEBHOOK_URL =
  process.env.N8N_SALES_AI_REPLY_WEBHOOK_URL === undefined
    ? 'https://n8n.talkar.in/webhook/universal-sales-ai-reply'
    : process.env.N8N_SALES_AI_REPLY_WEBHOOK_URL.trim();

const OPT_OUT_REGEX = /^(stop|unsubscribe|opt\s*out|do not message|don't message|not interested|cancel)$/i;
const MISSED_DISPOSITIONS = new Set([
  'no_answer',
  'no-answer',
  'busy',
  'voicemail',
  'voicemail_detected',
  'not_connected',
  'failed',
  'unanswered',
  'ring_no_answer',
  'no_speech',
]);

// In-memory per-recipient spacing to avoid Meta pair rate limits (131056)
const lastSentByPhone = new Map<string, number>();
const PAIR_SPACING_MS = 5000;

export function normalizeWhatsAppPhone(raw: string | null | undefined): string | null {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return null;
  const normalized = digits.length === 10 ? `91${digits}` : digits;
  if (normalized.length < 10 || normalized.length > 15) return null;
  return normalized;
}

export function sanitizeTemplateParam(value: unknown, fallback: string): string {
  const cleaned = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const finalVal = cleaned || fallback;
  return finalVal.slice(0, 120);
}

export function isWithin24hSession(lastInboundAt: Date | null | undefined, now = new Date()): boolean {
  if (!lastInboundAt) return false;
  const diffMs = now.getTime() - new Date(lastInboundAt).getTime();
  return diffMs >= 0 && diffMs < (23 * 60 + 50) * 60 * 1000;
}

export function isMissedCallDisposition(disposition: string | null | undefined, callOutcome?: string | null): boolean {
  const d = String(disposition || '').toLowerCase().trim();
  const o = String(callOutcome || '').toLowerCase().trim();
  if (MISSED_DISPOSITIONS.has(d) || MISSED_DISPOSITIONS.has(o)) return true;
  return /voicemail|no_answer|no-answer|busy|unanswered|not_connected|no_speech/.test(`${d} ${o}`);
}

export function isOptOutMessage(text: string | null | undefined): boolean {
  return OPT_OUT_REGEX.test(String(text || '').trim());
}

async function waitForPairSpacing(phone: string): Promise<void> {
  const prev = lastSentByPhone.get(phone);
  if (prev) {
    const elapsed = Date.now() - prev;
    if (elapsed < PAIR_SPACING_MS) {
      await new Promise((r) => setTimeout(r, PAIR_SPACING_MS - elapsed));
    }
  }
  lastSentByPhone.set(phone, Date.now());
}

async function sendViaN8nWebhook(body: Record<string, unknown>): Promise<{
  ok: boolean;
  metaMessageId?: string;
  templateUsed?: string;
  fallbackUsed?: boolean;
  error?: string;
  statusCode?: number;
}> {
  if (!N8N_SALES_WHATSAPP_WEBHOOK_URL) {
    return { ok: false, error: 'N8N_SALES_WHATSAPP_WEBHOOK_URL disabled' };
  }
  const backoffs = [0, 2000, 6000];
  let lastError = 'n8n webhook error';
  let lastStatus = 0;

  for (let attempt = 0; attempt < backoffs.length; attempt++) {
    if (backoffs[attempt] > 0) {
      await new Promise((r) => setTimeout(r, backoffs[attempt]));
    }
    try {
      const resp = await fetch(N8N_SALES_WHATSAPP_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      lastStatus = resp.status;
      const data: any = await resp.json().catch(() => ({}));
      if (resp.ok && (data?.ok !== false && data?.success !== false)) {
        return {
          ok: true,
          metaMessageId: data?.meta_message_id || data?.messages?.[0]?.id,
          templateUsed: data?.template_name,
          fallbackUsed: Boolean(data?.fallback_used),
          statusCode: resp.status,
        };
      }
      lastError = data?.error || data?.message || `n8n HTTP ${resp.status}`;
      if (resp.status !== 429 && resp.status < 500) {
        return { ok: false, error: lastError, statusCode: resp.status };
      }
    } catch (err: any) {
      lastError = err?.message || 'n8n network error';
    }
  }
  return { ok: false, error: lastError, statusCode: lastStatus };
}

async function sendMetaTemplateWithRetry(params: {
  phoneNumberId: string;
  to: string;
  templateName: string;
  languageCode: string;
  bodyParams: string[];
  headerParams?: string[];
  fallbackTemplate?: string | null;
  fallbackBodyParams?: string[];
}): Promise<{ ok: boolean; metaMessageId?: string; templateUsed?: string; error?: string; statusCode?: number }> {
  await waitForPairSpacing(params.to);

  if (N8N_SALES_WHATSAPP_WEBHOOK_URL) {
    const n8nRes = await sendViaN8nWebhook({
      phone: params.to,
      phone_number_id: params.phoneNumberId,
      template_name: params.templateName,
      language_code: params.languageCode,
      body_params: params.bodyParams,
      ...(params.headerParams?.length ? { header_params: params.headerParams } : {}),
      ...(params.fallbackTemplate ? {
        fallback_template: params.fallbackTemplate,
        fallback_body_params: params.fallbackBodyParams || [],
      } : {}),
    });
    if (n8nRes.ok || !DEFAULT_WA_TOKEN) {
      return n8nRes;
    }
  }

  if (!DEFAULT_WA_TOKEN) {
    return { ok: false, error: 'Neither N8N_SALES_WHATSAPP_WEBHOOK_URL nor META_WA_ACCESS_TOKEN succeeded' };
  }

  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${params.phoneNumberId}/messages`;
  const components: any[] = [];
  if (params.headerParams?.length) {
    components.push({
      type: 'header',
      parameters: params.headerParams.map((text) => ({ type: 'text', text })),
    });
  }
  components.push({
    type: 'body',
    parameters: params.bodyParams.map((text) => ({ type: 'text', text })),
  });
  const payload = {
    messaging_product: 'whatsapp',
    to: params.to,
    type: 'template',
    template: {
      name: params.templateName,
      language: { code: params.languageCode },
      components,
    },
  };

  const backoffs = [0, 2000, 6000, 15000];
  let lastError = 'Unknown Meta error';
  let lastStatus = 0;

  for (let attempt = 0; attempt < backoffs.length; attempt++) {
    if (backoffs[attempt] > 0) {
      await new Promise((r) => setTimeout(r, backoffs[attempt]));
    }
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${DEFAULT_WA_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      lastStatus = resp.status;
      const data: any = await resp.json().catch(() => ({}));
      if (resp.ok) {
        return {
          ok: true,
          metaMessageId: data?.messages?.[0]?.id,
          statusCode: resp.status,
        };
      }
      const errCode = data?.error?.code;
      lastError = data?.error?.message || `HTTP ${resp.status}`;
      const retryable = resp.status === 429 || resp.status >= 500 || errCode === 130429 || errCode === 131056;
      if (!retryable) {
        return { ok: false, error: lastError, statusCode: resp.status };
      }
    } catch (err: any) {
      lastError = err?.message || 'Network error';
    }
  }
  return { ok: false, error: lastError, statusCode: lastStatus };
}

async function sendMetaFreeformText(params: {
  phoneNumberId: string;
  to: string;
  text: string;
}): Promise<{ ok: boolean; metaMessageId?: string; error?: string }> {
  await waitForPairSpacing(params.to);

  if (N8N_SALES_WHATSAPP_WEBHOOK_URL) {
    const n8nRes = await sendViaN8nWebhook({
      phone: params.to,
      phone_number_id: params.phoneNumberId,
      text: params.text.slice(0, 4096),
    });
    if (n8nRes.ok || !DEFAULT_WA_TOKEN) {
      return n8nRes;
    }
  }

  if (!DEFAULT_WA_TOKEN) {
    return { ok: false, error: 'Neither N8N_SALES_WHATSAPP_WEBHOOK_URL nor META_WA_ACCESS_TOKEN succeeded' };
  }
  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${params.phoneNumberId}/messages`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${DEFAULT_WA_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: params.to,
      type: 'text',
      text: { body: params.text.slice(0, 4096) },
    }),
  });
  const data: any = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    return { ok: false, error: data?.error?.message || `HTTP ${resp.status}` };
  }
  return { ok: true, metaMessageId: data?.messages?.[0]?.id };
}

export class WhatsAppService {
  buildIdempotencyKey(params: {
    companyId: string;
    leadId: string;
    eventType: WhatsAppEventType;
    appointmentId?: string;
    offeringId?: string;
    now?: Date;
  }): string {
    const now = params.now || new Date();
    if (params.eventType === 'new_enquiry') {
      return `${params.companyId}:${params.leadId}:new_enquiry`;
    }
    if (params.eventType === 'missed_call') {
      const fourHourBucket = Math.floor(now.getTime() / (4 * 60 * 60 * 1000));
      return `${params.companyId}:${params.leadId}:missed_call:${fourHourBucket}`;
    }
    if (params.eventType === 'appointment_booked') {
      return `${params.companyId}:${params.appointmentId || params.leadId}:booked`;
    }
    const tenMinBucket = Math.floor(now.getTime() / (10 * 60 * 1000));
    return `${params.companyId}:${params.leadId}:brochure:${params.offeringId || 'default'}:${tenMinBucket}`;
  }

  async dispatchEvent(params: {
    companyId: string;
    leadId: string;
    eventType: WhatsAppEventType;
    appointment?: {
      id: string;
      reference: string;
      type: string;
      date: string;
      timeSlot: string;
      notes?: string | null;
    };
    offering?: {
      id: string;
      title: string;
      brochureUrl?: string | null;
    };
  }) {
    const company = await prisma.company.findUnique({ where: { id: params.companyId } });
    const lead = await prisma.lead.findUnique({ where: { id: params.leadId } });
    if (!company || !lead) return { ok: false, status: 'SKIPPED', reason: 'Company or lead not found' };

    if (!company.whatsappEnabled) {
      return { ok: false, status: 'SKIPPED', reason: 'WhatsApp automation disabled for company' };
    }
    if (params.eventType === 'new_enquiry' && !company.whatsappOnNewLead) {
      return { ok: false, status: 'SKIPPED', reason: 'whatsappOnNewLead disabled' };
    }
    if (params.eventType === 'missed_call' && !company.whatsappOnMissedCall) {
      return { ok: false, status: 'SKIPPED', reason: 'whatsappOnMissedCall disabled' };
    }
    if (params.eventType === 'appointment_booked' && !company.whatsappOnBooking) {
      return { ok: false, status: 'SKIPPED', reason: 'whatsappOnBooking disabled' };
    }

    const idempotencyKey = this.buildIdempotencyKey({
      companyId: company.id,
      leadId: lead.id,
      eventType: params.eventType,
      appointmentId: params.appointment?.id,
      offeringId: params.offering?.id,
    });

    // Claim idempotency slot atomically
    let logRow;
    try {
      logRow = await prisma.whatsAppMessageLog.create({
        data: {
          companyId: company.id,
          leadId: lead.id,
          direction: 'OUTBOUND',
          eventType: params.eventType,
          messageBody: '',
          status: 'PENDING',
          idempotencyKey,
        },
      });
    } catch {
      return { ok: true, status: 'DEDUPED', reason: 'Duplicate event skipped' };
    }

    const phone = normalizeWhatsAppPhone(lead.phone);
    if (!phone) {
      await prisma.whatsAppMessageLog.update({
        where: { id: logRow.id },
        data: { status: 'SKIPPED', errorMessage: 'Invalid phone number' },
      });
      return { ok: false, status: 'SKIPPED', reason: 'Invalid phone number' };
    }

    if (lead.whatsappOptOut || lead.stage === 'LOST') {
      await prisma.whatsAppMessageLog.update({
        where: { id: logRow.id },
        data: { status: 'SKIPPED', errorMessage: 'Lead opted out or marked LOST' },
      });
      return { ok: false, status: 'SKIPPED', reason: 'Opted out or LOST' };
    }

    const leadName = sanitizeTemplateParam(lead.name, 'there');
    const companyName = sanitizeTemplateParam(company.brand || company.name, 'Our Team');
    const interest = sanitizeTemplateParam(lead.need || company.offeringNoun, 'our services');
    const lang = company.whatsappLanguage || 'en';
    const phoneNumberId = company.whatsappPhoneNumberId || DEFAULT_PHONE_NUMBER_ID;

    let templateName = 'sales_new_enquiry_received';
    let fallbackTemplate: string | null = null;
    let bodyParams: string[] = [];
    let headerParams: string[] = [];
    let fallbackBodyParams: string[] = [];
    let summaryText = '';

    if (params.eventType === 'new_enquiry') {
      templateName = 'sales_new_enquiry_v2';
      fallbackTemplate = 'sales_new_enquiry_received';
      bodyParams = [leadName, interest, companyName];
      fallbackBodyParams = [leadName, interest, companyName];
      summaryText = `Template ${templateName}: Enquiry welcome for ${interest} (${companyName})`;
    } else if (params.eventType === 'missed_call') {
      templateName = 'sales_missed_call_v3';
      fallbackTemplate = 'sales_missed_call_followup';
      bodyParams = [leadName, companyName, interest];
      fallbackBodyParams = [leadName, companyName, interest];
      summaryText = `Template ${templateName}: Missed call follow-up (${companyName})`;
    } else if (params.eventType === 'appointment_booked' && params.appointment) {
      templateName = 'sales_appointment_confirmed';
      headerParams = [companyName];
      bodyParams = [
        leadName,
        sanitizeTemplateParam(params.appointment.type || company.appointmentNoun, 'Appointment'),
        companyName,
        sanitizeTemplateParam(params.appointment.reference, 'CONFIRMED'),
        sanitizeTemplateParam(params.appointment.date, 'Upcoming'),
        sanitizeTemplateParam(params.appointment.timeSlot, 'Scheduled'),
        sanitizeTemplateParam(params.appointment.notes, 'Scheduled via Talkar Sales CRM'),
      ];
      summaryText = `Template ${templateName}: ${params.appointment.type} on ${params.appointment.date} at ${params.appointment.timeSlot} (${params.appointment.reference})`;
    } else if (params.eventType === 'collateral_share') {
      let matchedOffering = params.offering;
      if (!matchedOffering) {
        const offeringsWithBrochure = await prisma.offering.findMany({
          where: { companyId: company.id, isActive: true, brochureUrl: { not: null } },
          orderBy: { createdAt: 'asc' },
          take: 20,
        });
        const needLower = String(lead.need || '').toLowerCase();
        matchedOffering =
          offeringsWithBrochure.find(
            (o) => needLower && (needLower.includes(o.title.toLowerCase()) || o.title.toLowerCase().includes(needLower))
          ) || offeringsWithBrochure[0];
      }
      const fallbackUrl = company.website || `https://${company.slug}.com`;
      const brochure = matchedOffering?.brochureUrl || company.whatsappDefaultBrochureUrl || fallbackUrl;
      const offeringTitle = matchedOffering?.title || interest;
      templateName = 'sales_collateral_share';
      headerParams = [companyName];
      bodyParams = [
        leadName,
        companyName,
        sanitizeTemplateParam(offeringTitle, 'our offerings'),
        sanitizeTemplateParam(brochure, fallbackUrl),
      ];
      summaryText = `Template ${templateName}: Shared ${offeringTitle} (${brochure})`;
    }

    let sendRes = await sendMetaTemplateWithRetry({
      phoneNumberId,
      to: phone,
      templateName,
      languageCode: lang,
      bodyParams,
      headerParams,
      fallbackTemplate,
      fallbackBodyParams,
    });

    if (sendRes.ok && sendRes.templateUsed) {
      templateName = sendRes.templateUsed;
    }

    // If newly submitted template is still PENDING approval and direct Graph API fallback is used
    if (!sendRes.ok && fallbackTemplate && !N8N_SALES_WHATSAPP_WEBHOOK_URL) {
      sendRes = await sendMetaTemplateWithRetry({
        phoneNumberId,
        to: phone,
        templateName: fallbackTemplate,
        languageCode: lang,
        bodyParams: fallbackBodyParams,
      });
      if (sendRes.ok) {
        templateName = fallbackTemplate;
      }
    }

    const updated = await prisma.whatsAppMessageLog.update({
      where: { id: logRow.id },
      data: {
        templateName,
        messageBody: summaryText,
        metaMessageId: sendRes.metaMessageId || null,
        status: sendRes.ok ? 'SENT' : 'FAILED',
        errorMessage: sendRes.ok ? null : (sendRes.error || 'Failed to send'),
      },
    });

    eventService.broadcast('whatsapp_message', { companySlug: company.slug, leadId: lead.id, log: updated }, company.slug);
    return { ok: sendRes.ok, status: updated.status, log: updated };
  }

  async sendManualReply(companySlug: string, leadId: string, text: string) {
    const company = await prisma.company.findUnique({ where: { slug: companySlug } });
    const lead = await prisma.lead.findUnique({ where: { id: leadId } });
    if (!company || !lead || lead.companyId !== company.id) {
      throw new Error('Lead or company not found');
    }
    const phone = normalizeWhatsAppPhone(lead.phone);
    if (!phone) throw new Error('Lead has invalid phone number');
    if (lead.whatsappOptOut) throw new Error('Lead has opted out of WhatsApp');
    if (!isWithin24hSession(lead.whatsappLastInboundAt)) {
      throw new Error('Outside 24-hour WhatsApp customer session window; use an approved UTILITY template instead.');
    }

    const cleanText = String(text || '').trim();
    if (!cleanText) throw new Error('Message text is required');

    const phoneNumberId = company.whatsappPhoneNumberId || DEFAULT_PHONE_NUMBER_ID;
    const sendRes = await sendMetaFreeformText({ phoneNumberId, to: phone, text: cleanText });

    const log = await prisma.whatsAppMessageLog.create({
      data: {
        companyId: company.id,
        leadId: lead.id,
        direction: 'OUTBOUND',
        eventType: 'manual_reply',
        messageBody: cleanText,
        metaMessageId: sendRes.metaMessageId || null,
        status: sendRes.ok ? 'SENT' : 'FAILED',
        errorMessage: sendRes.ok ? null : sendRes.error || 'Send failed',
        idempotencyKey: `${company.id}:${lead.id}:manual:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
      },
    });

    eventService.broadcast('whatsapp_message', { companySlug: company.slug, leadId: lead.id, log }, company.slug);
    return { success: sendRes.ok, log, error: sendRes.error };
  }

  async sendQuote(companySlug: string, leadId: string, offeringId?: string) {
    const company = await prisma.company.findUnique({ where: { slug: companySlug } });
    const lead = await prisma.lead.findUnique({ where: { id: leadId } });
    if (!company || !lead || lead.companyId !== company.id) {
      throw new Error('Company or lead not found');
    }
    const phone = normalizeWhatsAppPhone(lead.phone);
    if (!phone) throw new Error('Invalid lead phone number');
    if (lead.whatsappOptOut) throw new Error('Lead has opted out of WhatsApp');

    const offerings = await prisma.offering.findMany({
      where: { companyId: company.id, isActive: true },
      orderBy: { createdAt: 'asc' },
      take: 12,
    });
    const needLower = String(lead.need || '').toLowerCase();
    const chosen =
      (offeringId ? offerings.find((o) => o.id === offeringId) : undefined) ||
      offerings.find((o) => needLower && (needLower.includes(o.title.toLowerCase()) || o.title.toLowerCase().includes(needLower))) ||
      offerings[0];

    const domain = process.env.DOMAIN || 'salescrm.talkar.in';
    const quoteUrl = `https://${domain}/quote/${company.slug}/${lead.id}`;
    const brandName = company.brand || company.name;

    if (isWithin24hSession(lead.whatsappLastInboundAt)) {
      const lines = (chosen ? [chosen] : offerings.slice(0, 3)).map((o) =>
        `• ${o.title}: ${o.currency || company.currency} ${o.price > 0 ? o.price : 'On Request'}`
      );
      const quoteText = [
        `Hi ${lead.name || 'there'}, here is your quick estimate from ${brandName}:`,
        ...(lines.length ? lines : [`• ${lead.need || company.offeringNoun}: Custom Quote`]),
        `View full quote & details: ${quoteUrl}`,
      ].join('\n');

      const phoneNumberId = company.whatsappPhoneNumberId || DEFAULT_PHONE_NUMBER_ID;
      const sendRes = await sendMetaFreeformText({ phoneNumberId, to: phone, text: quoteText });
      const log = await prisma.whatsAppMessageLog.create({
        data: {
          companyId: company.id,
          leadId: lead.id,
          direction: 'OUTBOUND',
          eventType: 'quote_share',
          messageBody: quoteText,
          metaMessageId: sendRes.metaMessageId || null,
          status: sendRes.ok ? 'SENT' : 'FAILED',
          errorMessage: sendRes.ok ? null : sendRes.error || 'Send failed',
          idempotencyKey: `${company.id}:${lead.id}:quote:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
        },
      });
      eventService.broadcast('whatsapp_message', { companySlug: company.slug, leadId: lead.id, log }, company.slug);
      return { success: sendRes.ok, mode: '24h_freeform', quoteUrl, log, error: sendRes.error };
    }

    // Outside 24h window: send approved UTILITY template pointing to the live quote page
    const res = await this.dispatchEvent({
      companyId: company.id,
      leadId: lead.id,
      eventType: 'collateral_share',
      offering: {
        id: chosen?.id || 'quote',
        title: `${chosen?.title || lead.need || company.offeringNoun} Quote`,
        brochureUrl: quoteUrl,
      },
    });
    return { success: res.ok, mode: 'utility_template', quoteUrl, ...res };
  }

  async processInboundWebhook(payload: any) {
    const entries = Array.isArray(payload?.entry) ? payload.entry : [];
    const processed: any[] = [];

    for (const entry of entries) {
      for (const change of entry?.changes || []) {
        const value = change?.value || {};
        for (const msg of value?.messages || []) {
          const fromPhone = normalizeWhatsAppPhone(msg?.from);
          const msgId = String(msg?.id || `${Date.now()}`);
          const textBody =
            msg?.text?.body ||
            msg?.button?.text ||
            msg?.interactive?.button_reply?.title ||
            msg?.interactive?.list_reply?.title ||
            `[${msg?.type || 'message'}]`;

          if (!fromPhone) continue;

          // Match most recently active leads for this phone across companies
          const suffix = fromPhone.slice(-10);
          const leads = await prisma.lead.findMany({
            where: { phone: { endsWith: suffix } },
            include: { company: true },
            orderBy: { updatedAt: 'desc' },
            take: 1,
          });
          const lead = leads[0];
          if (!lead) continue;

          const optOut = isOptOutMessage(textBody);
          if (lead.company.whatsappReplyMode === 'off' && !optOut) {
            continue;
          }

          await prisma.lead.update({
            where: { id: lead.id },
            data: {
              whatsappLastInboundAt: new Date(),
              ...(optOut ? { whatsappOptOut: true } : {}),
            },
          });

          const idempotencyKey = `inbound:${msgId}`;
          const existing = await prisma.whatsAppMessageLog.findUnique({ where: { idempotencyKey } });
          if (existing) continue;

          const log = await prisma.whatsAppMessageLog.create({
            data: {
              companyId: lead.companyId,
              leadId: lead.id,
              direction: 'INBOUND',
              eventType: 'inbound_reply',
              messageBody: String(textBody).slice(0, 2000),
              metaMessageId: msgId,
              status: 'DELIVERED',
              idempotencyKey,
            },
          });

          let aiCallbackTriggered = false;
          let buttonAction: string | null = null;
          const btnNorm = String(textBody).trim().toLowerCase();

          if (!optOut && lead.company.whatsappEnabled) {
            const phoneNumId = lead.company.whatsappPhoneNumberId || DEFAULT_PHONE_NUMBER_ID;
            const replyToPhone = normalizeWhatsAppPhone(lead.phone);
            const brandName = lead.company.brand || lead.company.name;

            if (btnNorm === 'call me now') {
              buttonAction = 'call_now';
              aiCallbackTriggered = true;
              import('./sales.js')
                .then(({ salesService }) => salesService.triggerAiCall(lead.company.slug, lead.id))
                .catch((err) => console.error('[WhatsApp] button call_now failed:', err?.message || err));
              if (replyToPhone) {
                sendMetaFreeformText({
                  phoneNumberId: phoneNumId,
                  to: replyToPhone,
                  text: `Calling you right now from ${brandName}! Please keep your phone handy.`,
                }).catch(() => {});
              }
            } else if (btnNorm === 'send catalogue' || btnNorm === 'send catalog') {
              buttonAction = 'send_catalogue';
              this.dispatchEvent({
                companyId: lead.companyId,
                leadId: lead.id,
                eventType: 'collateral_share',
              }).catch((err) => console.error('[WhatsApp] button send_catalogue failed:', err?.message || err));
            } else if (btnNorm === 'call in 1 hour' || btnNorm === 'tomorrow 11 am') {
              buttonAction = btnNorm === 'call in 1 hour' ? 'schedule_1h' : 'schedule_tomorrow_11am';
              let targetDate: Date;
              let humanSlot: string;
              if (btnNorm === 'call in 1 hour') {
                targetDate = new Date(Date.now() + 60 * 60 * 1000);
                humanSlot = 'in 1 hour';
              } else {
                // Next day 11:00 AM IST (05:30 UTC)
                const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
                const tmrwUtc = new Date(Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate() + 1, 5, 30, 0));
                targetDate = tmrwUtc;
                humanSlot = 'tomorrow at 11:00 AM';
              }
              import('./sales.js')
                .then(({ salesService }) =>
                  salesService.scheduleCallback(lead.company.slug, {
                    leadPhone: lead.phone,
                    leadName: lead.name,
                    callbackTime: targetDate.toISOString(),
                    reason: `WhatsApp quick reply: ${textBody}`,
                  })
                )
                .catch((err) => console.error('[WhatsApp] button scheduleCallback failed:', err?.message || err));
              if (replyToPhone) {
                sendMetaFreeformText({
                  phoneNumberId: phoneNumId,
                  to: replyToPhone,
                  text: `Scheduled! Our ${brandName} advisor will call you ${humanSlot}.`,
                }).catch(() => {});
              }
            } else if (lead.company.whatsappReplyMode === 'auto_ai_callback') {
              aiCallbackTriggered = true;
              import('./sales.js')
                .then(({ salesService }) => salesService.triggerAiCall(lead.company.slug, lead.id))
                .catch((err) => console.error('[WhatsApp] auto_ai_callback failed:', err?.message || err));
            } else if (lead.company.whatsappReplyMode === 'ai_whatsapp_reply') {
              const openaiKey = process.env.OPENAI_API_KEY || process.env.TALKAR_OPENAI_KEY || '';
              if ((N8N_SALES_AI_REPLY_WEBHOOK_URL || openaiKey) && replyToPhone) {
                prisma.offering
                  .findMany({ where: { companyId: lead.companyId, isActive: true }, orderBy: { createdAt: 'asc' }, take: 10 })
                  .then(async (offs) => {
                    const catalogText = offs
                      .map((o) => `- ${o.title} (${o.category}): ${o.currency} ${o.price > 0 ? o.price : 'Custom'}`)
                      .join('\n');
                    const sysPrompt = `You are the WhatsApp Q&A assistant for ${brandName} (${lead.company.city || 'India'}). ${lead.company.tagline || ''}\nCatalog:\n${catalogText || lead.company.offeringNoun}\nRULES:\n1. ONLY answer product, pricing, and company questions using the Catalog above (1-3 short, friendly sentences). Never invent prices not in the catalog.\n2. NEVER book appointments, schedule calls, ask for a preferred time, or say "I will set it up" / "I have scheduled it".\n3. If the customer asks for a call, callback, quote call, demo, or visit, politely tell them to tap the "Call Me Now" or "Call in 1 Hour" button in the message above (or say our team will reach out).`;
                    const userMsg = `Customer ${lead.name} asked: ${textBody}`;

                    let replyMsg = '';
                    if (N8N_SALES_AI_REPLY_WEBHOOK_URL) {
                      const n8nAi = await fetch(N8N_SALES_AI_REPLY_WEBHOOK_URL, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ system_prompt: sysPrompt, user_message: userMsg }),
                      });
                      const n8nData: any = await n8nAi.json().catch(() => ({}));
                      if (n8nAi.ok && n8nData?.reply) {
                        replyMsg = String(n8nData.reply).trim();
                      }
                    }

                    if (!replyMsg && openaiKey) {
                      const aiResp = await fetch('https://api.openai.com/v1/chat/completions', {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${openaiKey}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          model: 'gpt-4o-mini',
                          temperature: 0.4,
                          max_tokens: 180,
                          messages: [
                            { role: 'system', content: sysPrompt },
                            { role: 'user', content: userMsg },
                          ],
                        }),
                      });
                      const aiData: any = await aiResp.json().catch(() => ({}));
                      replyMsg = aiData?.choices?.[0]?.message?.content?.trim() || '';
                    }
                    if (!replyMsg) return;
                    const sendRes = await sendMetaFreeformText({ phoneNumberId: phoneNumId, to: replyToPhone, text: replyMsg });
                    const outLog = await prisma.whatsAppMessageLog.create({
                      data: {
                        companyId: lead.companyId,
                        leadId: lead.id,
                        direction: 'OUTBOUND',
                        eventType: 'ai_reply',
                        messageBody: replyMsg,
                        metaMessageId: sendRes.metaMessageId || null,
                        status: sendRes.ok ? 'SENT' : 'FAILED',
                        errorMessage: sendRes.ok ? null : sendRes.error || null,
                        idempotencyKey: `${lead.companyId}:${lead.id}:aireply:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
                      },
                    });
                    eventService.broadcast('whatsapp_message', { companySlug: lead.company.slug, leadId: lead.id, log: outLog }, lead.company.slug);
                  })
                  .catch((err) => console.error('[WhatsApp] ai_whatsapp_reply failed:', err?.message || err));
              }
            }
          }

          eventService.broadcast(
            'whatsapp_message',
            { companySlug: lead.company.slug, leadId: lead.id, log, optOut, aiCallbackTriggered, buttonAction },
            lead.company.slug
          );
          processed.push({ leadId: lead.id, companySlug: lead.company.slug, replyMode: lead.company.whatsappReplyMode, optOut, aiCallbackTriggered, buttonAction, msgId });
        }
      }
    }

    return { success: true, matchedLead: processed.length > 0, processedCount: processed.length, processed };
  }
}

export const whatsappService = new WhatsAppService();
