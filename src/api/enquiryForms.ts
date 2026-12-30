import { Router, Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';

export const enquiryFormsRouter = Router({ mergeParams: true });
export const enquiryPublicRouter = Router();
export const quotePublicRouter = Router();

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
  const offerings = Array.isArray(company.offerings) ? company.offerings : [];
  const currency = company.currency || 'INR';
  const needField: EnquiryFieldDef = offerings.length > 0
    ? {
        key: 'need',
        label: `Interested ${company.offeringNoun || 'Product / Service'}`,
        type: 'select',
        required: true,
        options: offerings.map((o: any) =>
          Number(o.price) > 0 ? `${o.title} (${currency} ${o.price})` : String(o.title)
        ),
      }
    : {
        key: 'need',
        label: `Interested ${company.offeringNoun || 'Product / Service'}`,
        placeholder: `e.g. ${company.offeringNoun || 'Plan / Product'}`,
        type: 'text',
        required: false,
      };

  return [
    needField,
    {
      key: 'budget',
      label: `Estimated Budget (${currency})`,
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
      type: 'select',
      required: false,
      options: ['Immediate (This Week)', 'Within 15-30 Days', 'Exploring / Later'],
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

function brandInitials(name: string): string {
  const words = String(name || 'SC').trim().split(/\s+/).filter(Boolean);
  return (words[0]?.[0] || 'S').toUpperCase() + (words[1]?.[0] || words[0]?.[1] || 'C').toUpperCase();
}

function renderDynamicFields(fields: EnquiryFieldDef[], theme: string): string {
  const isDark = theme === 'instagram';
  const labelStyle = isDark ? 'color:#a8a8a8;' : 'color:#475569;';
  const inputStyle = isDark
    ? 'background:#1c1c1e;border:1px solid #363636;color:#fafafa;'
    : 'background:#f8fafc;border:1px solid #cbd5e1;color:#0f172a;';

  return fields
    .map((f) => {
      const reqAttr = f.required ? 'required' : '';
      if (f.type === 'select' && Array.isArray(f.options) && f.options.length > 0) {
        const opts = f.options.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('');
        return `<div class="field"><label style="${labelStyle}">${esc(f.label)}</label><select name="${esc(f.key)}" ${reqAttr} style="${inputStyle}"><option value="">Select...</option>${opts}</select></div>`;
      }
      return `<div class="field"><label style="${labelStyle}">${esc(f.label)}</label><input type="${f.type === 'email' ? 'email' : 'text'}" name="${esc(f.key)}" placeholder="${esc(f.placeholder || '')}" ${reqAttr} style="${inputStyle}" /></div>`;
    })
    .join('\n');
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
  const theme = config.theme || 'website';
  const initials = esc(brandInitials(company.brand || company.name));
  const handle = esc(String(company.slug || 'brand').replace(/-/g, ''));
  const city = esc(company.city || 'India');
  const dynamicFieldsHtml = renderDynamicFields(config.fields, theme);

  const verifiedSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="#0095F6" style="vertical-align:-2px;margin-left:4px"><path d="M22.5 12.5c0-1.58-.875-2.95-2.148-3.6.154-.435.238-.905.238-1.4 0-2.21-1.71-3.998-3.818-3.998-.47 0-.92.084-1.336.25C14.818 2.415 13.51 1.5 12 1.5s-2.816.917-3.437 2.25c-.415-.165-.866-.25-1.336-.25-2.11 0-3.818 1.79-3.818 4 0 .494.083.964.237 1.4-1.272.65-2.147 2.018-2.147 3.6 0 1.495.782 2.798 1.942 3.486-.02.17-.032.34-.032.514 0 2.21 1.708 4 3.818 4 .47 0 .92-.086 1.335-.25.62 1.334 1.926 2.25 3.437 2.25 1.512 0 2.818-.916 3.437-2.25.415.163.865.248 1.336.248 2.11 0 3.818-1.79 3.818-4 0-.174-.012-.344-.033-.513 1.158-.687 1.943-1.99 1.943-3.484zm-6.616-3.334l-4.334 6.5c-.145.217-.382.334-.625.334-.143 0-.288-.04-.416-.126l-.115-.094-2.415-2.415c-.293-.293-.293-.768 0-1.06s.768-.294 1.06 0l1.77 1.767 3.825-5.74c.23-.345.696-.436 1.04-.207.346.23.44.696.21 1.04z"/></svg>`;

  const statusBar = (dark: boolean) => `
    <div class="ios-bar" style="color:${dark ? '#fff' : '#0f172a'}">
      <span>9:41</span>
      <span style="display:flex;align-items:center;gap:6px;font-size:11px">5G •••• 🔋</span>
    </div>`;

  let outerBg = 'background:#f1f5f9;';
  let phoneBg = 'background:#ffffff;color:#0f172a;';
  let headerHtml = '';
  let heroHtml = '';
  let btnStyle = `background:${esc(config.primaryColor)};color:#fff;`;
  let inputBaseStyle = 'background:#f8fafc;border:1px solid #cbd5e1;color:#0f172a;';
  let labelBaseStyle = 'color:#475569;';
  let footerNote = 'Instant WhatsApp &amp; callback · ' + esc(company.name);

  if (theme === 'instagram') {
    outerBg = 'background:radial-gradient(circle at top,#262626 0%,#000000 75%);';
    phoneBg = 'background:#000000;color:#fafafa;';
    inputBaseStyle = 'background:#1c1c1e;border:1px solid #363636;color:#fafafa;';
    labelBaseStyle = 'color:#a8a8a8;';
    btnStyle = 'background:#0095F6;color:#fff;border-radius:10px;';
    footerNote = 'By tapping Submit, you agree to share your info with ' + esc(company.name) + ' · Instagram Lead Form';
    headerHtml = `
      ${statusBar(true)}
      <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 16px;border-bottom:1px solid #262626">
        <div style="display:flex;align-items:center;gap:10px">
          <span style="font-size:18px;line-height:1">←</span>
          <div style="width:34px;height:34px;border-radius:50%;padding:2px;background:linear-gradient(45deg,#f09433,#e6683c,#dc2743,#cc2366,#bc1888)">
            <div style="width:100%;height:100%;border-radius:50%;background:#111;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;color:#fff">${initials}</div>
          </div>
          <div>
            <div style="font-size:13px;font-weight:700;display:flex;align-items:center">${handle}${verifiedSvg}</div>
            <div style="font-size:11px;color:#a8a8a8">Sponsored</div>
          </div>
        </div>
        <span style="color:#a8a8a8;font-size:16px">•••</span>
      </div>`;
    heroHtml = `
      <div style="margin:12px 16px 4px;padding:14px;border-radius:14px;background:linear-gradient(135deg,#18181b,#27272a);border:1px solid #3f3f46">
        <div style="font-size:11px;color:#fb7185;font-weight:700;text-transform:uppercase;letter-spacing:.05em;margin-bottom:4px">Instant Form • ${city}</div>
        <div style="font-size:16px;font-weight:800;line-height:1.25;margin-bottom:4px">${esc(config.title)}</div>
        <div style="font-size:12.5px;color:#d4d4d8;line-height:1.4">${esc(config.subtitle)}</div>
      </div>`;
  } else if (theme === 'meta_ad') {
    outerBg = 'background:#e5e7eb;';
    phoneBg = 'background:#f0f2f5;color:#050505;';
    btnStyle = 'background:#0866FF;color:#fff;border-radius:999px;';
    footerNote = 'Meta Lead Ads · Your info is sent directly to ' + esc(company.name);
    headerHtml = `
      ${statusBar(false)}
      <div style="background:#fff;padding:10px 16px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #e4e6eb">
        <div style="display:flex;align-items:center;gap:10px">
          <div style="width:36px;height:36px;border-radius:50%;background:#0866FF;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:13px">${initials}</div>
          <div>
            <div style="font-size:13.5px;font-weight:700">${esc(company.name)}${verifiedSvg}</div>
            <div style="font-size:11px;color:#65676b">Sponsored · 🌐</div>
          </div>
        </div>
        <span style="font-size:18px;color:#65676b">✕</span>
      </div>`;
    heroHtml = `
      <div style="background:#fff;margin:10px 12px 0;border-radius:14px;padding:14px;border:1px solid #e4e6eb">
        <div style="font-size:15.5px;font-weight:800;color:#050505;margin-bottom:4px">${esc(config.title)}</div>
        <div style="font-size:12.5px;color:#65676b;line-height:1.4">${esc(config.subtitle)}</div>
      </div>`;
  } else if (theme === 'google_ad') {
    outerBg = 'background:#f1f3f4;';
    phoneBg = 'background:#ffffff;color:#202124;';
    btnStyle = 'background:#1A73E8;color:#fff;border-radius:999px;';
    footerNote = 'Google Search Lead Form · ' + esc(company.name);
    headerHtml = `
      ${statusBar(false)}
      <div style="padding:10px 16px;border-bottom:1px solid #e8eaed">
        <div style="background:#f1f3f4;border-radius:999px;padding:8px 14px;font-size:13px;color:#202124;display:flex;align-items:center;justify-content:space-between">
          <span>🔍 ${esc(company.name)} ${city}</span>
          <span style="font-size:11px;color:#5f6368">Sponsored</span>
        </div>
      </div>`;
    heroHtml = `
      <div style="padding:14px 16px 6px;border-bottom:6px solid #f1f3f4">
        <div style="font-size:11px;font-weight:700;color:#202124">Sponsored · ${esc(company.website || `https://${handle}.com`)}</div>
        <div style="font-size:16px;font-weight:600;color:#1a0dab;margin:3px 0">${esc(config.title)}</div>
        <div style="font-size:12px;color:#4d5156;line-height:1.4">${esc(config.subtitle)}</div>
        <div style="font-size:11.5px;color:#70757a;margin-top:4px">4.9 ★★★★★ · ${city} · Open now</div>
      </div>`;
  } else if (theme === 'whatsapp_qr') {
    outerBg = 'background:#d1d5db;';
    phoneBg = 'background:#efeae2;color:#111b21;';
    btnStyle = 'background:#25D366;color:#fff;border-radius:999px;';
    footerNote = 'Official WhatsApp Business Enquiry · ' + esc(company.name);
    headerHtml = `
      ${statusBar(true)}
      <div style="background:#075E54;color:#fff;padding:10px 14px;display:flex;align-items:center;gap:10px">
        <span style="font-size:17px">←</span>
        <div style="width:34px;height:34px;border-radius:50%;background:#128C7E;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:12px">${initials}</div>
        <div>
          <div style="font-size:14px;font-weight:700">${esc(company.name)} <span style="color:#34B7F1">✔</span></div>
          <div style="font-size:11px;opacity:.85">Official Business Account</div>
        </div>
      </div>`;
    heroHtml = `
      <div style="margin:12px 14px 4px;background:#ffffff;border-radius:12px 12px 12px 4px;padding:11px 13px;box-shadow:0 1px 2px rgba(0,0,0,.08)">
        <div style="font-size:13px;font-weight:700;color:#075E54;margin-bottom:3px">${esc(config.title)}</div>
        <div style="font-size:12px;color:#3b4a54;line-height:1.4">${esc(config.subtitle)}</div>
      </div>`;
  } else if (theme === 'indiamart') {
    outerBg = 'background:#e9eef5;';
    phoneBg = 'background:#f4f6f9;color:#111827;';
    btnStyle = 'background:#00A699;color:#fff;border-radius:10px;';
    footerNote = 'Verified Supplier Enquiry · ' + esc(company.name) + ' · ' + city;
    headerHtml = `
      ${statusBar(true)}
      <div style="background:#2E3192;color:#fff;padding:10px 14px;display:flex;align-items:center;justify-content:space-between">
        <div style="display:flex;align-items:center;gap:10px">
          <div style="width:32px;height:32px;border-radius:8px;background:#fff;color:#2E3192;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:12px">${initials}</div>
          <div>
            <div style="font-size:13.5px;font-weight:700">${esc(company.name)}</div>
            <div style="font-size:10.5px;color:#a7f3d0">✓ TrustSEAL Verified • ${city}</div>
          </div>
        </div>
        <span style="font-size:10px;font-weight:700;background:rgba(255,255,255,.15);padding:3px 8px;border-radius:999px">B2B</span>
      </div>`;
    heroHtml = `
      <div style="margin:10px 14px 4px;background:#fff;border-radius:12px;padding:12px;border:1px solid #e2e8f0">
        <div style="font-size:11px;font-weight:700;color:#00A699;text-transform:uppercase;margin-bottom:3px">Get Best Quote • ${esc(company.offeringNoun || 'Bulk & Retail')}</div>
        <div style="font-size:15px;font-weight:800;color:#0f172a;margin-bottom:4px">${esc(config.title)}</div>
        <div style="font-size:12px;color:#475569;line-height:1.4">${esc(config.subtitle)}</div>
      </div>`;
  } else {
    headerHtml = `
      ${statusBar(false)}
      <div style="padding:12px 18px;border-bottom:1px solid #e2e8f0;display:flex;align-items:center;justify-content:space-between">
        <div style="display:flex;align-items:center;gap:10px">
          <div style="width:34px;height:34px;border-radius:10px;background:${esc(config.primaryColor)};color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:12px">${initials}</div>
          <div>
            <div style="font-size:13.5px;font-weight:800">${esc(company.name)}</div>
            <div style="font-size:11px;color:#64748b">${city}</div>
          </div>
        </div>
        <span style="font-size:11px;font-weight:700;padding:4px 9px;border-radius:999px;background:${esc(config.primaryColor)}18;color:${esc(config.primaryColor)}">${esc(config.sourceTag)}</span>
      </div>`;
    heroHtml = `
      <div style="padding:14px 18px 2px">
        <h1 style="margin:0 0 4px;font-size:18px;font-weight:800">${esc(config.title)}</h1>
        <p style="margin:0;font-size:12.5px;color:#64748b;line-height:1.45">${esc(config.subtitle)}</p>
      </div>`;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(config.title)} — ${esc(company.name)}</title>
<style>
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 16px; ${outerBg} }
  .phone { width: 100%; max-width: 400px; border-radius: 34px; overflow: hidden; box-shadow: 0 26px 65px rgba(0,0,0,0.32); border: 6px solid #18181b; ${phoneBg} }
  @media (max-width: 460px) { body { padding: 0; } .phone { max-width: 100%; min-height: 100vh; border-radius: 0; border: 0; } }
  .ios-bar { display: flex; justify-content: space-between; align-items: center; padding: 10px 18px 6px; font-size: 12px; font-weight: 700; }
  .sheet { margin: 10px 14px 16px; padding: 16px; border-radius: 16px; ${theme === 'instagram' ? 'background:#121212;border:1px solid #262626;' : 'background:#ffffff;border:1px solid #e2e8f0;'} }
  .field { margin-bottom: 11px; }
  .field label { display: block; font-size: 11.5px; font-weight: 600; margin-bottom: 4px; }
  .field input, .field select { width: 100%; padding: 10px 12px; border-radius: 10px; font-size: 13.5px; outline: none; }
  button[type="submit"] { width: 100%; margin-top: 6px; padding: 12px; border: 0; font-size: 14px; font-weight: 700; cursor: pointer; ${btnStyle} }
  button[type="submit"]:disabled { opacity: 0.6; cursor: wait; }
  .status { display: none; margin-top: 12px; font-size: 13px; font-weight: 600; text-align: center; }
  .foot { margin-top: 10px; font-size: 11px; opacity: 0.68; text-align: center; line-height: 1.35; }
</style>
</head>
<body>
  <div class="phone">
    ${headerHtml}
    ${heroHtml}
    <div class="sheet">
      <form data-talkar-enquiry>
        <div class="field">
          <label style="${labelBaseStyle}">Full Name *</label>
          <input type="text" name="name" required placeholder="Your full name" style="${inputBaseStyle}" />
        </div>
        <div class="field">
          <label style="${labelBaseStyle}">Phone / WhatsApp Number *</label>
          <input type="tel" name="phone" required placeholder="+91 98765 43210" style="${inputBaseStyle}" />
        </div>
        ${dynamicFieldsHtml}
        <button type="submit">${esc(config.ctaText)}</button>
        <div id="talkarStatus" data-talkar-status class="status"></div>
      </form>
      <div class="foot">${footerNote}</div>
    </div>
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
    const company = await prisma.company.findUnique({
      where: { slug },
      include: {
        offerings: {
          where: { isActive: true },
          orderBy: { createdAt: 'asc' },
          take: 8,
        },
      },
    });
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

    const defaultTheme = ['instagram', 'meta_ad', 'google_ad', 'whatsapp_qr', 'indiamart'].includes(formKey) ? formKey : 'website';
    const theme = String(req.query.theme || dbForm?.theme || defaultTheme);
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

// Public Unified Quote Page: GET /quote/:slug/:leadId
quotePublicRouter.get('/:slug/:leadId', async (req: Request, res: Response) => {
  try {
    const { slug, leadId } = req.params;
    const company = await prisma.company.findUnique({
      where: { slug },
      include: { offerings: { where: { isActive: true }, orderBy: { createdAt: 'asc' }, take: 12 } },
    });
    const lead = await prisma.lead.findUnique({ where: { id: leadId } });
    if (!company || !lead || lead.companyId !== company.id) {
      return res.status(404).send('<h1>Quote not found</h1>');
    }
    const rows = company.offerings
      .map(
        (o) => `<tr><td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-weight:600">${esc(o.title)}</td><td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#64748b">${esc(o.category)}</td><td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-weight:700;text-align:right">${esc(o.currency || company.currency)} ${o.price > 0 ? esc(o.price) : 'On Request'}</td></tr>`
      )
      .join('');
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Estimate — ${esc(company.name)}</title></head><body style="margin:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:20px;color:#0f172a"><div style="max-width:680px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;box-shadow:0 12px 30px rgba(15,23,42,.06)"><div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:1px solid #e2e8f0;padding-bottom:14px;margin-bottom:16px"><div><h1 style="margin:0;font-size:20px">${esc(company.name)}</h1><div style="font-size:12px;color:#64748b;margin-top:3px">${esc(company.city || '')} ${company.phone ? '• ' + esc(company.phone) : ''}</div></div><span style="font-size:11px;font-weight:700;background:#eef2ff;color:#4338ca;padding:4px 10px;border-radius:999px">PRICE ESTIMATE</span></div><div style="margin-bottom:16px;font-size:13px"><div><strong>Prepared for:</strong> ${esc(lead.name)} (${esc(lead.phone)})</div>${lead.need ? `<div style="margin-top:4px"><strong>Requirement:</strong> ${esc(lead.need)}</div>` : ''}</div><table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr style="background:#f8fafc;text-align:left;font-size:11px;color:#475569;text-transform:uppercase"><th style="padding:8px 12px">Item</th><th style="padding:8px 12px">Category</th><th style="padding:8px 12px;text-align:right">Indicative Rate</th></tr></thead><tbody>${rows}</tbody></table><div style="margin-top:18px;font-size:12px;color:#64748b">Reply on WhatsApp or call ${esc(company.phone || 'our team')} to finalize quantities and dispatch.</div></div></body></html>`);
  } catch (err: any) {
    res.status(500).send(`<pre>${esc(err.message)}</pre>`);
  }
});
