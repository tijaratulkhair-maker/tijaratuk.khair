// Official Steadfast Courier API Base URL
const STEADFAST_BASE_URL = 'https://portal.packzy.com/api/v1';

// Configure CORS and disable caching so live balance & status stay fresh
function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

// Safely parse request body whether Vercel sends an object or raw JSON string
function parseBody(body) {
  if (!body) return {};
  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      return {};
    }
  }
  return body;
}

// Safely parse upstream JSON text without crashing on HTML errors
function safeParseJSON(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Normalize Bangladeshi mobile numbers into standard 11-digit format (01XXXXXXXXX)
function normalizeBDPhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('880')) digits = '0' + digits.slice(3);
  if (digits.length === 10 && digits.startsWith('1')) digits = '0' + digits;
  return digits;
}

// Build a clear, human-readable error message from Steadfast API responses
function extractSteadfastError(data, rawText, httpStatus) {
  if (data && typeof data === 'object') {
    if (data.errors && typeof data.errors === 'object') {
      const flat = Object.entries(data.errors)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
        .join(' | ');
      if (flat) return flat;
    }
    if (data.message && typeof data.message === 'string') return data.message;
    if (data.error && typeof data.error === 'string') return data.error;
  }
  const cleanText = String(rawText || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleanText && cleanText.length < 220) return cleanText;
  if (httpStatus === 401) return 'Invalid Steadfast Api-Key or Secret-Key (401 Unauthorized)';
  if (httpStatus === 403) return 'Access denied by Steadfast API (403 Forbidden). Check if API is active in Merchant Dashboard.';
  if (httpStatus === 404) return 'Steadfast record or endpoint not found (404)';
  return `Steadfast API error (HTTP ${httpStatus || 500})`;
}

// Execute an HTTP request to Steadfast with an AbortController timeout
async function callSteadfast(path, { method = 'GET', headers, body, timeoutMs = 12000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${STEADFAST_BASE_URL}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const rawText = await response.text();
    const data = safeParseJSON(rawText);
    return { response, rawText, data };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Browser Health Check: open https://your-domain.vercel.app/api/steadfast
  if (req.method === 'GET') {
    const envConfigured = Boolean(
      String(process.env.STEADFAST_API_KEY || '').trim() &&
      String(process.env.STEADFAST_SECRET_KEY || '').trim()
    );
    return res.status(200).json({
      ok: true,
      service: 'Tijaratul Khair Steadfast API Proxy',
      baseUrl: STEADFAST_BASE_URL,
      envConfigured
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, status: 405, message: 'Method Not Allowed' });
  }

  const { action, payload = {}, credentials = {} } = parseBody(req.body);

  // Prefer Admin Panel test credentials if both provided; otherwise securely use Vercel Env
  const reqApiKey = String(credentials?.apiKey || '').trim();
  const reqSecretKey = String(credentials?.secretKey || '').trim();
  const envApiKey = String(process.env.STEADFAST_API_KEY || '').trim();
  const envSecretKey = String(process.env.STEADFAST_SECRET_KEY || '').trim();

  if ((reqApiKey && !reqSecretKey) || (!reqApiKey && reqSecretKey)) {
    return res.status(400).json({
      ok: false,
      status: 400,
      message: 'Steadfast Api-Key এবং Secret-Key দুটোই একসাথে দিন (কোনো একটি খালি আছে)।'
    });
  }

  const useRequestCreds = Boolean(reqApiKey && reqSecretKey);
  const apiKey = useRequestCreds ? reqApiKey : envApiKey;
  const secretKey = useRequestCreds ? reqSecretKey : envSecretKey;
  const credentialsSource = useRequestCreds ? 'admin_panel' : (apiKey && secretKey ? 'vercel_env' : 'none');

  if (!apiKey || !secretKey) {
    return res.status(400).json({
      ok: false,
      status: 400,
      credentialsSource: 'none',
      message: 'Steadfast API Key এবং Secret Key সেট করা নেই! Admin Panel অথবা Vercel Environment Variables-এ STEADFAST_API_KEY এবং STEADFAST_SECRET_KEY বসান।'
    });
  }

  const headers = {
    'Api-Key': apiKey,
    'Secret-Key': secretKey,
    'Content-Type': 'application/json',
    'Accept': 'application/json'
  };

  try {
    // 1. Connection test & balance check
    if (action === 'check_balance' || action === 'test_connection') {
      const { response, rawText, data } = await callSteadfast('/get_balance', {
        method: 'GET',
        headers
      });

      const ok = response.ok && data && Number(data.status) === 200 && data.current_balance !== undefined;
      if (!ok) {
        return res.status(response.status === 200 ? 400 : (response.status || 400)).json({
          ok: false,
          status: Number(data?.status) || response.status || 400,
          credentialsSource,
          message: extractSteadfastError(data, rawText, response.status)
        });
      }

      return res.status(200).json({
        ok: true,
        status: 200,
        credentialsSource,
        current_balance: Number(data.current_balance),
        message: `Connected! Current Balance: ৳${data.current_balance}`
      });
    }

    // 2. Create a single courier parcel order
    if (action === 'create_order') {
      const invoice = String(payload?.invoice || '').trim().replace(/[^A-Za-z0-9_-]/g, '');
      const recipient_name = String(payload?.recipient_name || '').trim().slice(0, 100);
      const recipient_phone = normalizeBDPhone(payload?.recipient_phone);
      const recipient_address = String(payload?.recipient_address || '').trim().slice(0, 250);
      const cod_amount = Math.max(0, Math.round(Number(payload?.cod_amount) || 0));
      const note = String(payload?.note || '').trim().slice(0, 250);

      if (!invoice) {
        return res.status(400).json({ ok: false, status: 400, message: 'Invalid invoice/order ID.' });
      }
      if (!recipient_name || !recipient_address) {
        return res.status(400).json({ ok: false, status: 400, message: 'Recipient name and address are required.' });
      }
      if (!/^01[3-9]\d{8}$/.test(recipient_phone)) {
        return res.status(400).json({ ok: false, status: 400, message: `Invalid 11-digit BD phone number: ${recipient_phone || 'empty'}` });
      }

      const orderPayload = {
        invoice,
        recipient_name,
        recipient_phone,
        recipient_address,
        cod_amount,
        note
      };

      const { response, rawText, data } = await callSteadfast('/create_order', {
        method: 'POST',
        headers,
        body: orderPayload
      });

      const ok = response.ok && data && Number(data.status) === 200 && Boolean(data.consignment?.consignment_id);
      if (!ok) {
        return res.status(response.status === 200 ? 400 : (response.status || 400)).json({
          ok: false,
          status: Number(data?.status) || response.status || 400,
          credentialsSource,
          message: extractSteadfastError(data, rawText, response.status),
          details: data || null
        });
      }

      return res.status(200).json({
        ok: true,
        status: 200,
        credentialsSource,
        message: data.message || 'Consignment created successfully',
        consignment: data.consignment
      });
    }

    // 3. Check delivery status by consignment_id
    if (action === 'check_status') {
      const cid = String(payload?.consignment_id || '').trim();
      if (!cid) {
        return res.status(400).json({ ok: false, status: 400, message: 'consignment_id is required.' });
      }
      const { response, rawText, data } = await callSteadfast(`/status_by_cid/${encodeURIComponent(cid)}`, {
        method: 'GET',
        headers
      });
      const ok = response.ok && data && Number(data.status) === 200;
      if (!ok) {
        return res.status(response.status === 200 ? 400 : (response.status || 400)).json({
          ok: false,
          status: Number(data?.status) || response.status || 400,
          credentialsSource,
          message: extractSteadfastError(data, rawText, response.status)
        });
      }
      return res.status(200).json({
        ok: true,
        status: 200,
        credentialsSource,
        delivery_status: data.delivery_status || 'unknown'
      });
    }

    // 4. Check delivery status by invoice ID
    if (action === 'status_by_invoice') {
      const invoice = String(payload?.invoice || '').trim();
      if (!invoice) {
        return res.status(400).json({ ok: false, status: 400, message: 'invoice is required.' });
      }
      const { response, rawText, data } = await callSteadfast(`/status_by_invoice/${encodeURIComponent(invoice)}`, {
        method: 'GET',
        headers
      });
      const ok = response.ok && data && Number(data.status) === 200;
      if (!ok) {
        return res.status(response.status === 200 ? 400 : (response.status || 400)).json({
          ok: false,
          status: Number(data?.status) || response.status || 400,
          message: extractSteadfastError(data, rawText, response.status)
        });
      }
      return res.status(200).json({
        ok: true,
        status: 200,
        delivery_status: data.delivery_status || 'unknown'
      });
    }

    // 5. Check delivery status by tracking code
    if (action === 'status_by_trackingcode') {
      const trackingCode = String(payload?.tracking_code || '').trim();
      if (!trackingCode) {
        return res.status(400).json({ ok: false, status: 400, message: 'tracking_code is required.' });
      }
      const { response, rawText, data } = await callSteadfast(`/status_by_trackingcode/${encodeURIComponent(trackingCode)}`, {
        method: 'GET',
        headers
      });
      const ok = response.ok && data && Number(data.status) === 200;
      if (!ok) {
        return res.status(response.status === 200 ? 400 : (response.status || 400)).json({
          ok: false,
          status: Number(data?.status) || response.status || 400,
          message: extractSteadfastError(data, rawText, response.status)
        });
      }
      return res.status(200).json({
        ok: true,
        status: 200,
        delivery_status: data.delivery_status || 'unknown'
      });
    }

    return res.status(400).json({ ok: false, status: 400, message: `Invalid action: ${action || 'none'}` });
  } catch (error) {
    const isTimeout = error?.name === 'AbortError';
    return res.status(isTimeout ? 504 : 500).json({
      ok: false,
      status: isTimeout ? 504 : 500,
      message: isTimeout
        ? 'Steadfast API request timed out. Please try again.'
        : (error?.message || 'Unexpected server error')
    });
  }
}
