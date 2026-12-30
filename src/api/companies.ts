import { Router, Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';

export const companiesRouter = Router();

// GET /api/companies - List all companies
companiesRouter.get('/', async (req: Request, res: Response) => {
  try {
    const companies = await prisma.company.findMany({
      where: { isActive: true },
      include: {
        _count: {
          select: {
            offerings: true,
            leads: true,
            appointments: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    res.json({ success: true, count: companies.length, companies });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/companies/:slug - Get single company profile
companiesRouter.get('/:slug', async (req: Request, res: Response) => {
  try {
    const { slug } = req.params;
    const company = await prisma.company.findUnique({
      where: { slug },
      include: {
        offerings: { where: { isActive: true } },
        _count: {
          select: { leads: true, appointments: true },
        },
      },
    });

    if (!company) {
      return res.status(404).json({ success: false, error: `Company "${slug}" not found` });
    }

    res.json({ success: true, company });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/companies - Register a new company (5-Minute Onboarding)
companiesRouter.post('/', async (req: Request, res: Response) => {
  try {
    const {
      name,
      slug,
      industry,
      brand,
      tagline,
      description,
      phone,
      email,
      website,
      city,
      currency,
      offeringNoun,
      appointmentNoun,
      workflowId,
      fromPhoneNumberId,
      initialOfferings,
    } = req.body;

    if (!name || !slug) {
      return res.status(400).json({ success: false, error: 'Name and slug are required' });
    }

    // Generate industry nouns if omitted
    let defaultOfferingNoun = offeringNoun || 'Product / Plan';
    let defaultAppointmentNoun = appointmentNoun || 'Appointment / Demo';

    if (industry === 'REAL_ESTATE') {
      defaultOfferingNoun = offeringNoun || 'Villa & Apartment Configuration';
      defaultAppointmentNoun = appointmentNoun || 'Site Visit & Cab Pickup';
    } else if (industry === 'HEALTHCARE_CLINIC') {
      defaultOfferingNoun = offeringNoun || 'Treatment & Procedure';
      defaultAppointmentNoun = appointmentNoun || 'Doctor OPD Consultation';
    } else if (industry === 'B2B_SAAS') {
      defaultOfferingNoun = offeringNoun || 'SaaS Subscription Tier';
      defaultAppointmentNoun = appointmentNoun || '15-Min Live Screen Demo';
    } else if (industry === 'AUTOMOBILE') {
      defaultOfferingNoun = offeringNoun || 'Vehicle Model & Trim';
      defaultAppointmentNoun = appointmentNoun || 'Home Test Drive';
    }

    const company = await prisma.company.create({
      data: {
        name,
        slug: slug.toLowerCase().trim().replace(/[^a-z0-9-]/g, '-'),
        industry: industry || 'GENERIC_SALES',
        brand,
        tagline,
        description,
        phone,
        email,
        website,
        city: city || 'National',
        currency: currency || 'INR',
        offeringNoun: defaultOfferingNoun,
        appointmentNoun: defaultAppointmentNoun,
        workflowId: workflowId != null ? Number(workflowId) : null,
        fromPhoneNumberId: fromPhoneNumberId != null ? Number(fromPhoneNumberId) : null,
      },
    });

    // Optionally create initial offerings
    if (Array.isArray(initialOfferings) && initialOfferings.length > 0) {
      for (const off of initialOfferings) {
        await prisma.offering.create({
          data: {
            companyId: company.id,
            code: off.code || `${company.slug.toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`,
            title: off.title,
            category: off.category || 'General',
            price: Number(off.price) || 0,
            description: off.description,
            specs: off.specs ? JSON.stringify(off.specs) : null,
            brochureUrl: off.brochureUrl,
          },
        });
      }
    }

    res.status(201).json({ success: true, company });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// PATCH /api/companies/:slug - Update company settings (e.g. workflowId)
companiesRouter.patch('/:slug', async (req: Request, res: Response) => {
  try {
    const { slug } = req.params;
    const {
      workflowId,
      fromPhoneNumberId,
      name,
      tagline,
      description,
      phone,
      email,
      website,
      city,
      whatsappEnabled,
      whatsappOnNewLead,
      whatsappOnMissedCall,
      whatsappOnBooking,
      whatsappReplyMode,
      whatsappLanguage,
      whatsappDefaultBrochureUrl,
      whatsappPhoneNumberId,
      autoFollowUpEnabled,
    } = req.body;
    const data: Record<string, any> = {};
    if (workflowId !== undefined) data.workflowId = workflowId === null ? null : Number(workflowId);
    if (fromPhoneNumberId !== undefined) data.fromPhoneNumberId = fromPhoneNumberId === null ? null : Number(fromPhoneNumberId);
    if (name !== undefined) data.name = name;
    if (tagline !== undefined) data.tagline = tagline;
    if (description !== undefined) data.description = description;
    if (phone !== undefined) data.phone = phone;
    if (email !== undefined) data.email = email;
    if (website !== undefined) data.website = website;
    if (city !== undefined) data.city = city;
    if (whatsappEnabled !== undefined) data.whatsappEnabled = Boolean(whatsappEnabled);
    if (whatsappOnNewLead !== undefined) data.whatsappOnNewLead = Boolean(whatsappOnNewLead);
    if (whatsappOnMissedCall !== undefined) data.whatsappOnMissedCall = Boolean(whatsappOnMissedCall);
    if (whatsappOnBooking !== undefined) data.whatsappOnBooking = Boolean(whatsappOnBooking);
    if (whatsappReplyMode !== undefined) data.whatsappReplyMode = String(whatsappReplyMode);
    if (whatsappLanguage !== undefined) data.whatsappLanguage = String(whatsappLanguage);
    if (whatsappDefaultBrochureUrl !== undefined) data.whatsappDefaultBrochureUrl = whatsappDefaultBrochureUrl || null;
    if (whatsappPhoneNumberId !== undefined) data.whatsappPhoneNumberId = whatsappPhoneNumberId || null;
    if (autoFollowUpEnabled !== undefined) data.autoFollowUpEnabled = Boolean(autoFollowUpEnabled);

    const company = await prisma.company.update({
      where: { slug },
      data,
    });
    res.json({ success: true, company });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// DELETE /api/companies/:slug - Delete company by slug
companiesRouter.delete('/:slug', async (req: Request, res: Response) => {
  try {
    const { slug } = req.params;
    await prisma.company.delete({ where: { slug } });
    res.json({ success: true, message: `Company "${slug}" deleted successfully` });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});
