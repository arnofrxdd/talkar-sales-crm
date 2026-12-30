import { Router, Request, Response } from 'express';
import { salesService } from '../services/sales.js';
import { whatsappService } from '../services/whatsapp.js';

export const webhooksRouter = Router();

// POST /api/webhooks/call-completed - Talkar Post-Call intelligence receiver
webhooksRouter.post('/call-completed', async (req: Request, res: Response) => {
  try {
    console.log(`\n📞 [Talkar Webhook] Received post-call data:`, JSON.stringify(req.body, null, 2));

    const result = await salesService.processCallWebhook(req.body);

    res.json({
      success: true,
      message: 'Call variables processed and CRM Kanban updated',
      data: result,
    });
  } catch (err: any) {
    console.error('Webhook error:', err);
    res.status(400).json({ success: false, error: err.message });
  }
});

// GET /api/webhooks/whatsapp-inbound - Meta WhatsApp Webhook Verification
webhooksRouter.get('/whatsapp-inbound', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const verifyToken = process.env.META_WA_VERIFY_TOKEN || 'talkar_wa_verify';

  if (mode === 'subscribe' && token === verifyToken && challenge) {
    return res.status(200).send(String(challenge));
  }
  return res.status(403).json({ success: false, error: 'Verification failed' });
});

// POST /api/webhooks/whatsapp-inbound - Meta WhatsApp Cloud API inbound message receiver
webhooksRouter.post('/whatsapp-inbound', async (req: Request, res: Response) => {
  try {
    const result = await whatsappService.processInboundWebhook(req.body);
    res.json(result);
  } catch (err: any) {
    console.error('WhatsApp inbound webhook error:', err);
    res.status(400).json({ success: false, error: err.message });
  }
});
