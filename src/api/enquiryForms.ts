import { Router, Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';

export const enquiryFormsRouter = Router({ mergeParams: true });
export const enquiryPublicRouter = Router();

export interface EnquiryFieldDef {
  key: 'need' | 'budget' | 'timeline' | 'city' | 'email' | 'notes';
  label: string;
  placeholder?: string;
  type?: 'text' | 'select' | 'email';
  options?: string[];
  required?: boolean;
}

const VALID_UNIFIED_KEYS = new Set(['need', 'budget', 'timeline', 'city', 'email', 'notes']);

function esc(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function defaultFieldsForCompany(company: any): EnquiryFieldDef[] {
  return [
    {
      key: 'need',
      label: `Interested ${company.offeringNoun || 'Product / Service'}`,
      placeholder: `e.g. ${company.offeringNoun || 'Plan / Product'}`,
      type: 'text',
      required: false,
    },
    {
      key: 'budget',
      label: `Estimated Budget (${company.currency || 'INR'})`,
      placeholder: 'e.g. 5L - 10L',
      type: 'text',
      required: false,
    },
    {
      key: 'city',
      label: 'City / Location',
      placeholder: company.city || 'e.g. Bengaluru',
      type: 'text',
      required: false,
    },
    {
      key: 'timeline',
      label: 'Timeline',
      placeholder: 'e.g. Immediate / This month',
      type: 'text',
      required: false,
    },
  ];
}

// GET /api/companies/:slug/enquiry-forms - List all DB-stored enquiry forms for a company
enquiryFormsRouter.get('/', async (req: Request, res: Response) => {
  try {
    const { slug } = req.params;
    const company = await prisma.company.findUnique({ where: { slug } });
    if (!company) return res.status(404).json({ success: false, error: `Company "${slug}" not found` });

    const forms = await prisma.enquiryForm.findMany({
      where: { companyId: company.id },
      orderBy: { createdAt: 'asc' },
    });
    res.json({
      success: true,
      count: forms.length,
      forms: forms.map((f) => ({
        ...f,
        fields: (() => {
          try {
            return JSON.parse(f.fieldsJson || '[]');
          } catch {
            return [];
          }
        })(),
        embedUrl: `/enquiry/${company.slug}/${f.formKey}`,
      })),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/companies/:slug/enquiry-forms/:formKey - Upsert preset or custom HTML enquiry form
enquiryFormsRouter.put('/:formKey', async (req: Request, res: Response) => {
  try {
    const { slug, formKey } = req.params;
    const company = await prisma.company.findUnique({ where: { slug } });
    if (!company) return res.status(404).json({ success: false, error: `Company "${slug}" not found` });

    const cleanKey = String(formKey).toLowerCase().trim().replace(/[^a-z0-9_-]/g, '-');
    const {
      theme,
      sourceTag,
      title,
      subtitle,
      primaryColor,
      ctaText,
      fields,
      customHtml,
      autoAiCall,
      isActive,
    } = req.body || {};

    const safeFields = Array.isArray(fields)
      ? fields.filter((f: any) => f && VALID_UNIFIED_KEYS.has(String(f.key)))
      : undefined;

    const form = await prisma.enquiryForm.upsert({
      where: { companyId_formKey: { companyId: company.id, formKey: cleanKey } },
      create: {
        companyId: company.id,
        formKey: cleanKey,
        theme: theme || (cleanKey === 'instagram' ? 'instagram' : cleanKey === 'meta_ad' ? 'meta_ad' : 'website'),
        sourceTag: String(sourceTag || cleanKey).toUpperCase(),
        title: title || `Enquire with ${company.name}`,
        subtitle: subtitle || company.tagline || `Tell us what you're looking for — instant WhatsApp & callback.`,
        primaryColor: primaryColor || '#fe6905',
        ctaText: ctaText || 'Submit Enquiry',
        fieldsJson: JSON.stringify(safeFields || defaultFieldsForCompany(company)),
        customHtml: customHtml ?? null,
        autoAiCall: Boolean(autoAiCall),
        isActive: isActive !== undefined ? Boolean(isActive) : true,
      },
      update: {
        ...(theme !== undefined ? { theme } : {}),
        ...(sourceTag !== undefined ? { sourceTag: String(sourceTag).toUpperCase() } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(subtitle !== undefined ? { subtitle } : {}),
        ...(primaryColor !== undefined ? { primaryColor } : {}),
        ...(ctaText !== undefined ? { ctaText } : {}),
        ...(safeFields !== undefined ? { fieldsJson: JSON.stringify(safeFields) } : {}),
        ...(customHtml !== undefined ? { customHtml } : {}),
        ...(autoAiCall !== undefined ? { autoAiCall: Boolean(autoAiCall) } : {}),
        ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
      },
    });

    res.json({ success: true, form, embedUrl: `/enquiry/${company.slug}/${form.formKey}` });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Unified JS bridge injected into both preset and customHtml DB forms
function buildSubmitBridgeScript(slug: string, sourceTag: string, autoAiCall: boolean): string {
  return `<script>
window.TalkarEnquiry = {
  slug: ${JSON.stringify(slug)},
  source: ${JSON.stringify(sourceTag)},
  autoAiCall: ${JSON.stringify(autoAiCall)},
  async submit(payload) {
    const body = {
      name: String(payload.name || '').trim(),
      phone: String(payload.phone || '').trim(),
      email: payload.email ? String(payload.email).trim() : undefined,
      city: payload.city ? String(payload.city).trim() : undefined,
      need: payload.need ? String(payload.need).trim() : undefined,
      budget: payload.budget ? String(payload.budget).trim() : undefined,
      timeline: payload.timeline ? String(payload.timeline).trim() : undefined,
      notes: payload.notes ? String(payload.notes).trim() : undefined,
      source: payload.source || this.source,
      autoAiCall: payload.autoAiCall !== undefined ? Boolean(payload.autoAiCall) : this.autoAiCall
    };
    const res = await fetch('/api/companies/' + encodeURIComponent(this.slug) + '/leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Submission failed');
    return data;
  }
};
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('form[data-talkar-enquiry]').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('[type="submit"]');
      const statusEl = form.querySelector('[data-talkar-status]') || document.getElementById('talkarStatus');
      if (btn) btn.disabled = true;
      try {
        const fd = new FormData(form);
        await window.TalkarEnquiry.submit(Object.fromEntries(fd.entries()));
        if (statusEl) {
          statusEl.textContent = 'Thank you! Your enquiry is confirmed — check WhatsApp shortly.';
          statusEl.style.color = '#059669';
          statusEl.style.display = 'block';
        }
        form.reset();
      } catch (err) {
        if (statusEl) {
          statusEl.textContent = err.message || 'Could not submit enquiry.';
          statusEl.style.color = '#e11d48';
          statusEl.style.display = 'block';
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  });
});
</script>`;
}

function renderPresetFormHtml(company: any, config: {
  formKey: string;
  theme: string;
  sourceTag: string;
  title: string;
  subtitle: string;
  primaryColor: string;
  ctaText: string;
  fields: EnquiryFieldDef[];
  autoAiCall: boolean;
}): string {
  const isInsta = config.theme === 'instagram';
  const isMeta = config.theme === 'meta_ad';
  const bgStyle = isInsta
    ? 'background: linear-gradient(135deg, #833ab4 0%, #fd1d1d 50%, #fcb045 100%);'
    : isMeta
      ? 'background: #eef2ff;'
      : 'background: #f8fafc;';
  const cardBg = isInsta ? 'background: rgba(15, 23, 42, 0.92); color: #f8fafc; border: 1px solid rgba(255,255,255,0.14);' : 'background: #ffffff; color: #0f172a; border: 1px solid #e2e8f0;';
  const labelColor = isInsta ? 'color: #cbd5e1;' : 'color: #475569;';
  const inputCls = isInsta
    ? 'background: rgba(30, 41, 59, 0.9); border: 1px solid #334155; color: #f8fafc;'
    : 'background: #f8fafc; border: 1px solid #cbd5e1; color: #0f172a;';
  const sourceBadge = isInsta ? 'Instagram Ad' : isMeta ? 'Meta Instant Form' : esc(config.sourceTag);

  const dynamicFieldsHtml = config.fields
    .map((f) => {
      const reqAttr = f.required ? 'required' : '';
      if (f.type === 'select' && Array.isArray(f.options) && f.options.length > 0) {
        const opts = f.options.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('');
        return `<div class="field"><label style="${labelColor}">${esc(f.label)}</label><select name="${esc(f.key)}" ${reqAttr} style="${inputCls}"><option value="">Select...</option>${opts}</select></div>`;
      }
      return `<div class="field"><label style="${labelColor}">${esc(f.label)}</label><input type="${f.type === 'email' ? 'email' : 'text'}" name="${esc(f.key)}" placeholder="${esc(f.placeholder || '')}" ${reqAttr} style="${inputCls}" /></div>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(config.title)} — ${esc(company.name)}</title>
<style>
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; ${bgStyle} }
  .card { width: 100%; max-width: 440px; border-radius: 18px; padding: 26px; box-shadow: 0 20px 45px rgba(15,23,42,0.14); ${cardBg} }
  .badge { display: inline-block; font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; padding: 4px 10px; border-radius: 999px; background: ${esc(config.primaryColor)}22; color: ${esc(config.primaryColor)}; margin-bottom: 10px; }
  h1 { margin: 0 0 6px; font-size: 20px; font-weight: 800; }
  p.sub { margin: 0 0 18px; font-size: 13px; opacity: 0.8; line-height: 1.45; }
  .field { margin-bottom: 12px; }
  .field label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 5px; }
  .field input, .field select { width: 100%; padding: 10px 12px; border-radius: 10px; font-size: 13px; outline: none; }
  button[type="submit"] { width: 100%; margin-top: 6px; padding: 12px; border: 0; border-radius: 11px; font-size: 14px; font-weight: 700; color: #fff; background: ${esc(config.primaryColor)}; cursor: pointer; }
  button[type="submit"]:disabled { opacity: 0.6; cursor: wait; }
  .status { display: none; margin-top: 12px; font-size: 13px; font-weight: 600; text-align: center; }
  .foot { margin-top: 14px; font-size: 11px; opacity: 0.6; text-align: center; }
</style>
</head>
<body>
  <div class="card">
    <span class="badge">${esc(company.name)} • ${sourceBadge}</span>
    <h1>${esc(config.title)}</h1>
    <p class="sub">${esc(config.subtitle)}</p>
    <form data-talkar-enquiry>
      <div class="field">
        <label style="${labelColor}">Full Name *</label>
        <input type="text" name="name" required placeholder="Your full name" style="${inputCls}" />
      </div>
      <div class="field">
        <label style="${labelColor}">Phone / WhatsApp Number *</label>
        <input type="tel" name="phone" required placeholder="+91 98765 43210" style="${inputCls}" />
      </div>
      ${dynamicFieldsHtml}
      <button type="submit">${esc(config.ctaText)}</button>
      <div id="talkarStatus" data-talkar-status class="status"></div>
    </form>
    <div class="foot">Instant WhatsApp &amp; callback powered by Talkar</div>
  </div>
  ${buildSubmitBridgeScript(company.slug, config.sourceTag, config.autoAiCall)}
</body>
</html>`;
}

// Public Embeddable Enquiry Renderer: GET /enquiry/:slug and GET /enquiry/:slug/:formKey
async function handleRenderEnquiry(req: Request, res: Response) {
  try {
    const slug = req.params.slug;
    const formKey = String(req.params.formKey || req.query.source || 'website').toLowerCase().trim();
    const company = await prisma.company.findUnique({ where: { slug } });
    if (!company) return res.status(404).send('<h1>Company not found</h1>');

    const dbForm = await prisma.enquiryForm.findUnique({
      where: { companyId_formKey: { companyId: company.id, formKey } },
    });

    const sourceTag = String(req.query.source || dbForm?.sourceTag || formKey).toUpperCase();
    const autoAiCall = dbForm?.autoAiCall ?? false;

    if (dbForm?.customHtml && dbForm.customHtml.trim()) {
      const bridge = buildSubmitBridgeScript(company.slug, sourceTag, autoAiCall);
      const html = dbForm.customHtml.includes('</body>')
        ? dbForm.customHtml.replace('</body>', `${bridge}\n</body>`)
        : `${dbForm.customHtml}\n${bridge}`;
      return res.type('html').send(html);
    }

    let fields: EnquiryFieldDef[] = defaultFieldsForCompany(company);
    if (dbForm?.fieldsJson) {
      try {
        const parsed = JSON.parse(dbForm.fieldsJson);
        if (Array.isArray(parsed) && parsed.length > 0) fields = parsed;
      } catch {
        // fallback to defaults
      }
    }

    const theme = String(req.query.theme || dbForm?.theme || (formKey === 'instagram' ? 'instagram' : formKey === 'meta_ad' ? 'meta_ad' : 'website'));
    const html = renderPresetFormHtml(company, {
      formKey,
      theme,
      sourceTag,
      title: dbForm?.title || `Enquire with ${company.name}`,
      subtitle: dbForm?.subtitle || company.tagline || `Share your details for ${company.offeringNoun} — instant WhatsApp & callback.`,
      primaryColor: dbForm?.primaryColor || '#fe6905',
      ctaText: dbForm?.ctaText || 'Request Callback',
      fields,
      autoAiCall,
    });
    res.type('html').send(html);
  } catch (err: any) {
    res.status(500).send(`<pre>${esc(err.message)}</pre>`);
  }
}

enquiryPublicRouter.get('/:slug', handleRenderEnquiry);
enquiryPublicRouter.get('/:slug/:formKey', handleRenderEnquiry);
