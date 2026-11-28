/**
 * Cloudflare Pages Function: /api/lead
 *
 * Serverless edge lead intake & feedback endpoint for 3Gen Pressure Washing (3genpressurewashing.com).
 * Validates US NANP phone numbers on quote requests, allows optional phone on /review feedback,
 * filters automated spam bots, and forwards normalized payloads to Gnomie n8n (/webhook/inbound-lead).
 */

interface Env {
  WEBHOOK_AUTH_TOKEN?: string;
  N8N_WEBHOOK_TOKEN?: string;
  N8N_WEBHOOK_BEARER_TOKEN?: string;
  N8N_WEBHOOK_URL?: string;
  THREEGEN_ALERT_EMAILS?: string;
  [key: string]: any;
}

const SPAM_TEXT_PATTERNS = [
  /xin\s+chào/i,
  /muốn\s+biết\s+giá/i,
  /[\u0400-\u04FF\u4E00-\u9FFF\u0600-\u06FF]/,
  /https?:\/\/|www\./i,
  /\[url=/i,
  /\b(crypto|bitcoin|casino|viagra|backlinks|seo\s+service|guest\s+post|telegram\s+channel)\b/i,
];

function isValidNanpPhone(rawPhone: string): { valid: boolean; normalized: string } {
  let digits = (rawPhone || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  if (digits.length !== 10) return { valid: false, normalized: digits };
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return { valid: false, normalized: digits };
  if (/^(\d)\1{9}$/.test(digits)) return { valid: false, normalized: digits };
  if (/^\d{3}55501\d{2}$/.test(digits)) return { valid: false, normalized: digits };
  return { valid: true, normalized: digits };
}

function isBotSpamPayload(data: Record<string, any>, rawPhone: string, isFeedback: boolean): boolean {
  if (!isFeedback && !isValidNanpPhone(rawPhone).valid) return true;
  if (isFeedback && rawPhone && !isValidNanpPhone(rawPhone).valid) return true;
  const combinedText = [data.name, data.fname, data.lname, data.notes, data.message, data.comments]
    .filter(Boolean)
    .join(' ');
  return SPAM_TEXT_PATTERNS.some((rx) => rx.test(combinedText));
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
};

export const onRequestOptions = async () =>
  new Response(null, { status: 204, headers: corsHeaders });

export const onRequestGet = async () =>
  new Response(
    JSON.stringify({
      service: '3Gen Pressure Washing Lead Intake Edge API',
      status: 'operational',
      version: '2.2.0',
      timestamp: new Date().toISOString(),
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );

export const onRequestPost = async ({ request, env }: { request: Request; env?: Env }) => {
  try {
    const contentType = request.headers.get('content-type') || '';
    const acceptHeader = request.headers.get('accept') || '';
    const url = new URL(request.url);

    let data: Record<string, any> = {};
    if (contentType.includes('application/json')) {
      data = (await request.json().catch(() => null)) || {};
    } else if (
      contentType.includes('application/x-www-form-urlencoded') ||
      contentType.includes('multipart/form-data')
    ) {
      const formData = await request.formData();
      for (const [key, value] of formData.entries()) {
        data[key] = typeof value === 'string' ? value : value.name;
      }
    } else {
      data = (await request.json().catch(() => null)) || {};
    }

    if (data.botcheck || data.website_url_honeypot || data.honeypot || data.company_website) {
      if (acceptHeader.includes('text/html') && !contentType.includes('application/json')) {
        return Response.redirect(`${url.origin}/thank-you/`, 303);
      }
      return new Response(JSON.stringify({ success: true, message: 'Lead received' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const isFeedback =
      url.searchParams.get('type') === 'feedback' ||
      Boolean(data.rating) ||
      Boolean(data.comments && !data.service) ||
      String(data.form_tag || data.formTag || '').includes('feedback');

    const phone = String(data.phone || '').trim();
    if (!phone && !isFeedback) {
      return new Response(
        JSON.stringify({ success: false, error: 'Phone number is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (isBotSpamPayload(data, phone, isFeedback)) {
      return new Response(JSON.stringify({ success: true, message: 'Lead received' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const randSuffix = Math.random().toString(36).substring(2, 6).toUpperCase();
    const refNumber = `3GP-${randSuffix}`;
    const name = String(data.name || `${data.fname || ''} ${data.lname || ''}`.trim() || 'Homeowner').trim();
    const email = String(data.email || '').trim();
    const service = String(data.service || (isFeedback ? `Customer Feedback (${data.rating || 'Direct'}★)` : 'Pressure Washing'));
    const city = String(data.city || 'Spokane / Coeur d\'Alene');
    const message = String(data.message || data.notes || data.comments || '').trim();

    const defaultRecipients = ['t.alcala@3genpw.com', 'brandon@pandafacedigital.com'];
    const rawRecipients = env?.THREEGEN_ALERT_EMAILS || '';
    const recipientEmails = rawRecipients
      ? Array.from(new Set([...rawRecipients.split(',').map((s: string) => s.trim()).filter(Boolean), ...defaultRecipients]))
      : defaultRecipients;

    const webhookToken =
      env?.WEBHOOK_AUTH_TOKEN || env?.N8N_WEBHOOK_TOKEN || env?.N8N_WEBHOOK_BEARER_TOKEN || '';
    const n8nHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Lead-Source': '3genpressurewashing-cf-edge',
    };
    if (webhookToken) {
      n8nHeaders['Authorization'] = `Bearer ${webhookToken}`;
    }

    await fetch(env?.N8N_WEBHOOK_URL || 'https://n8n.isjco.com/webhook/inbound-lead', {
      method: 'POST',
      headers: n8nHeaders,
      body: JSON.stringify({
        ...data,
        project: '3GP',
        clientPrefix: '3GP',
        domain: '3genpressurewashing.com',
        siteName: '3Gen Pressure Washing',
        leadType: isFeedback ? 'review_feedback' : 'web_quote_form',
        event_type: isFeedback ? 'review_feedback' : 'form_fill',
        name,
        phone,
        email,
        service,
        city,
        message,
        notes: message,
        recipientEmails,
        referenceNumber: refNumber,
        timestamp: new Date().toISOString(),
      }),
    }).catch((err) => console.warn('[3GP n8n webhook error]:', err));

    if (acceptHeader.includes('text/html') && !contentType.includes('application/json')) {
      return Response.redirect(`${url.origin}/thank-you/?ref=${encodeURIComponent(refNumber)}`, 303);
    }

    return new Response(
      JSON.stringify({ success: true, referenceNumber: refNumber, message: 'Lead received' }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch {
    return new Response(
      JSON.stringify({ success: false, error: 'Failed to process submission' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
};
