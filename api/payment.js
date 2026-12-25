import crypto from 'node:crypto';

// Signs a verified gateway result so it cannot be faked by typing a URL
function signReturn(orderId, trx, amt) {
  const key = [process.env.BKASH_APP_SECRET, process.env.SSLC_STORE_PASS, process.env.UDDOKTAPAY_API_KEY].filter(Boolean).join('|');
  return key ? crypto.createHmac('sha256', key).update(`${orderId}|${trx}|${amt}`).digest('hex') : '';
}

// Configure CORS and disable caching for payment endpoints
function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

// Parse JSON or URL-encoded form body (SSLCommerz sends form-urlencoded POST)
function parseBody(body) {
  if (!body) return {};
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (!trimmed) return {};
    if (trimmed.startsWith('{')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return {};
      }
    }
    try {
      return Object.fromEntries(new URLSearchParams(trimmed).entries());
    } catch {
      return {};
    }
  }
  return body;
}

// Safely parse JSON text without crashing
function safeParseJSON(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Determine the current deployment origin dynamically
function getBaseOrigin(req, fallbackOrigin) {
  if (fallbackOrigin && /^https?:\/\//i.test(fallbackOrigin)) {
    return String(fallbackOrigin).replace(/\/+$/, '');
  }
  const protoHeader = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const proto = protoHeader === 'http' ? 'http' : 'https';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'tijaratul-khair.vercel.app').split(',')[0].trim();
  return `${proto}://${host}`;
}

// Normalize UddoktaPay checkout and verification endpoints from base URL
function normalizeUddoktaUrls(rawBaseUrl) {
  const clean = String(rawBaseUrl || 'https://pay.uddoktapay.com').trim().replace(/\/+$/, '');
  const root = clean
    .replace(/\/api\/checkout-v2$/i, '')
    .replace(/\/api\/verify-payment$/i, '');
  return {
    checkoutUrl: `${root}/api/checkout-v2`,
    verifyUrl: `${root}/api/verify-payment`
  };
}

// Return bKash tokenized API base URL based on sandbox/live mode
function getBkashBaseUrl(mode) {
  return mode === 'sandbox'
    ? 'https://tokenized.sandbox.bka.sh/v1.2.0-beta'
    : 'https://tokenized.pay.bka.sh/v1.2.0-beta';
}

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Health check: open https://your-domain.vercel.app/api/payment
  if (req.method === 'GET' && req.query?.callback !== 'true') {
    return res.status(200).json({
      ok: true,
      service: 'Tijaratul Khair Payment API',
      configured: {
        bkash: Boolean(process.env.BKASH_APP_KEY && process.env.BKASH_APP_SECRET && process.env.BKASH_USERNAME && process.env.BKASH_PASSWORD),
        sslcommerz: Boolean(process.env.SSLC_STORE_ID && process.env.SSLC_STORE_PASS),
        uddoktapay: Boolean(process.env.UDDOKTAPAY_API_KEY)
      }
    });
  }

  const body = parseBody(req.body);

  // Payment Gateway Callback (GET for bKash/UddoktaPay, POST for SSLCommerz)
  if (req.query?.callback === 'true') {
    const origin = getBaseOrigin(req);
    const provider = String(req.query?.provider || body?.provider || '').toLowerCase();
    const orderId = String(req.query?.orderId || body?.value_a || '').trim();
    const mode = String(req.query?.mode || process.env.PGW_MODE || 'live').toLowerCase();
    // Prefer gateway POST body status first (prevents URL query override on SSLCommerz failures)
    const incomingStatus = String(body?.status || req.query?.status || '').trim();
    const paymentID = String(req.query?.paymentID || body?.paymentID || '').trim();
    const invoiceId = String(req.query?.invoice_id || body?.invoice_id || '').trim();
    const valId = String(body?.val_id || req.query?.val_id || '').trim();

    let finalStatus = 'failed';
    let verified = '0';
    let amt = '';
    let trx = paymentID || invoiceId || body?.tran_id || body?.bank_tran_id || '';

    try {
      // 1. bKash Execute Payment (Required to actually capture & confirm payment)
      if (provider === 'bkash') {
        if (incomingStatus.toLowerCase() === 'success' && paymentID) {
          const appKey = String(process.env.BKASH_APP_KEY || '').trim();
          const appSecret = String(process.env.BKASH_APP_SECRET || '').trim();
          const username = String(process.env.BKASH_USERNAME || '').trim();
          const password = String(process.env.BKASH_PASSWORD || '').trim();

          if (appKey && appSecret && username && password) {
            const baseUrl = getBkashBaseUrl(mode);
            const tokenRes = await fetch(`${baseUrl}/tokenized/checkout/token/grant`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', username, password },
              body: JSON.stringify({ app_key: appKey, app_secret: appSecret })
            });
            const tokenData = safeParseJSON(await tokenRes.text());

            if (tokenData?.id_token) {
              const execRes = await fetch(`${baseUrl}/tokenized/checkout/execute`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: tokenData.id_token,
                  'X-APP-Key': appKey
                },
                body: JSON.stringify({ paymentID })
              });
              const execData = safeParseJSON(await execRes.text());
              if (
                execData?.transactionStatus === 'Completed' ||
                execData?.statusCode === '0000'
              ) {
                finalStatus = 'success';
                verified = '1';
                trx = execData.trxID || paymentID; amt = String(execData.amount || '');
              }
            }
          }
        }
      }
      // 2. SSLCommerz Validation API check
      else if (provider === 'sslcommerz') {
        const upperStatus = incomingStatus.toUpperCase();
        if ((upperStatus === 'VALID' || upperStatus === 'VALIDATED' || upperStatus === 'SUCCESS') && valId) {
          const storeId = String(process.env.SSLC_STORE_ID || '').trim();
          const storePass = String(process.env.SSLC_STORE_PASS || '').trim();
          if (storeId && storePass) {
            const valUrl = mode === 'sandbox'
              ? `https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php?val_id=${encodeURIComponent(valId)}&store_id=${encodeURIComponent(storeId)}&store_passwd=${encodeURIComponent(storePass)}&format=json`
              : `https://securepay.sslcommerz.com/validator/api/validationserverAPI.php?val_id=${encodeURIComponent(valId)}&store_id=${encodeURIComponent(storeId)}&store_passwd=${encodeURIComponent(storePass)}&format=json`;
            const valRes = await fetch(valUrl);
            const valData = safeParseJSON(await valRes.text());
            if (valData?.status === 'VALID' || valData?.status === 'VALIDATED') {
              finalStatus = 'success';
              verified = '1';
              trx = valData.tran_id || valData.bank_tran_id || valId; amt = String(valData.amount || '');
            }
          }
        }
      }
      // 3. UddoktaPay Verification API check
      else if (provider === 'uddoktapay') {
        if (incomingStatus.toLowerCase() === 'success' && invoiceId) {
          const apiKey = String(process.env.UDDOKTAPAY_API_KEY || '').trim();
          const { verifyUrl } = normalizeUddoktaUrls(process.env.UDDOKTAPAY_BASE_URL);
          if (apiKey) {
            const vRes = await fetch(verifyUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'RT-UDDOKTAPAY-API-KEY': apiKey
              },
              body: JSON.stringify({ invoice_id: invoiceId })
            });
            const vData = safeParseJSON(await vRes.text());
            if (String(vData?.status || '').toUpperCase() === 'COMPLETED') {
              finalStatus = 'success';
              verified = '1';
              trx = vData.transaction_id || invoiceId; amt = String(vData.amount || '');
            }
          }
        }
      }
    } catch {
      finalStatus = 'failed';
      verified = '0';
    }

    return res.redirect(
      302,
      `${origin}/?pay_status=${finalStatus}&verified=${verified}&order_id=${encodeURIComponent(orderId)}&trx=${encodeURIComponent(trx || 'UNVERIFIED')}&amt=${encodeURIComponent(amt)}&sig=${verified === '1' ? signReturn(orderId, trx || 'UNVERIFIED', amt) : ''}`
    );
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, message: 'Method Not Allowed' });
  }

  const { action, provider, mode = 'live', gatewayConfig = {}, order = {}, origin: reqOrigin } = body;

  try {
    if (action === 'verify_return') {
      const good = signReturn(body.orderDocId, body.trx, body.amt);
      return res.status(200).json({ ok: Boolean(good) && body.sig === good });
    }
    if (action !== 'init_payment') {
      return res.status(400).json({ ok: false, message: 'Invalid payment action' });
    }

    if (!order?.orderDocId || !order?.invoice || !order?.amount || Number(order.amount) <= 0) {
      return res.status(400).json({ ok: false, message: 'Invalid order details for payment.' });
    }

    const origin = getBaseOrigin(req, reqOrigin);
    const cleanMode = mode === 'sandbox' ? 'sandbox' : 'live';
    const callbackBase = `${origin}/api/payment?callback=true&provider=${encodeURIComponent(provider)}&mode=${encodeURIComponent(cleanMode)}&orderId=${encodeURIComponent(order.orderDocId)}`;

    // 1. bKash Official Tokenized PGW
    if (provider === 'bkash') {
      const appKey = String(process.env.BKASH_APP_KEY || gatewayConfig?.key1 || '').trim();
      const appSecret = String(process.env.BKASH_APP_SECRET || gatewayConfig?.key2 || '').trim();
      const username = String(process.env.BKASH_USERNAME || '').trim();
      const password = String(process.env.BKASH_PASSWORD || '').trim();
      const baseUrl = getBkashBaseUrl(cleanMode);

      if (!appKey || !appSecret || !username || !password) {
        return res.status(400).json({
          ok: false,
          message: 'Vercel Environment Variables-এ BKASH_APP_KEY, BKASH_APP_SECRET, BKASH_USERNAME, BKASH_PASSWORD সেট করুন।'
        });
      }

      const tokenRes = await fetch(`${baseUrl}/tokenized/checkout/token/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', username, password },
        body: JSON.stringify({ app_key: appKey, app_secret: appSecret })
      });
      const tokenData = safeParseJSON(await tokenRes.text());
      if (!tokenData?.id_token) {
        return res.status(400).json({ ok: false, message: tokenData?.statusMessage || 'bKash Token Error' });
      }

      const createRes = await fetch(`${baseUrl}/tokenized/checkout/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: tokenData.id_token,
          'X-APP-Key': appKey
        },
        body: JSON.stringify({
          mode: '0011',
          payerReference: String(order.customerPhone || '01700000000'),
          callbackURL: callbackBase,
          amount: String(Number(order.amount).toFixed(2)),
          currency: 'BDT',
          intent: 'sale',
          merchantInvoiceNumber: String(order.invoice)
        })
      });
      const createData = safeParseJSON(await createRes.text());
      if (createData?.bkashURL) {
        return res.status(200).json({ ok: true, gatewayUrl: createData.bkashURL });
      }
      return res.status(400).json({ ok: false, message: createData?.statusMessage || 'bKash Checkout Init Failed' });
    }

    // 2. SSLCommerz
    if (provider === 'sslcommerz') {
      const storeId = String(process.env.SSLC_STORE_ID || gatewayConfig?.key1 || '').trim();
      const storePass = String(process.env.SSLC_STORE_PASS || gatewayConfig?.key2 || '').trim();
      const sslUrl = cleanMode === 'sandbox'
        ? 'https://sandbox.sslcommerz.com/gwprocess/v4/api.php'
        : 'https://securepay.sslcommerz.com/gwprocess/v4/api.php';

      if (!storeId || !storePass) {
        return res.status(400).json({ ok: false, message: 'Vercel Env-এ SSLC_STORE_ID এবং SSLC_STORE_PASS সেট করুন।' });
      }

      const params = new URLSearchParams({
        store_id: storeId,
        store_passwd: storePass,
        total_amount: String(Number(order.amount).toFixed(2)),
        currency: 'BDT',
        tran_id: String(order.invoice),
        success_url: `${callbackBase}&status=success`,
        fail_url: `${callbackBase}&status=failed`,
        cancel_url: `${callbackBase}&status=failed`,
        value_a: String(order.orderDocId),
        cus_name: String(order.customerName || 'Customer'),
        cus_email: 'customer@tijaratulkhair.com',
        cus_add1: String(order.address || 'Dhaka'),
        cus_city: 'Dhaka',
        cus_country: 'Bangladesh',
        cus_phone: String(order.customerPhone || '01700000000'),
        shipping_method: 'NO',
        product_name: 'Tijaratul Khair Hijab',
        product_category: 'Fashion',
        product_profile: 'general'
      });

      const sslRes = await fetch(sslUrl, { method: 'POST', body: params });
      const sslData = safeParseJSON(await sslRes.text());
      if (sslData?.GatewayPageURL) {
        return res.status(200).json({ ok: true, gatewayUrl: sslData.GatewayPageURL });
      }
      return res.status(400).json({ ok: false, message: sslData?.failedreason || 'SSLCommerz Init Failed' });
    }

    // 3. UddoktaPay
    if (provider === 'uddoktapay') {
      const apiKey = String(process.env.UDDOKTAPAY_API_KEY || gatewayConfig?.key1 || '').trim();
      const { checkoutUrl } = normalizeUddoktaUrls(process.env.UDDOKTAPAY_BASE_URL || gatewayConfig?.key2);

      if (!apiKey) {
        return res.status(400).json({ ok: false, message: 'Vercel Env-এ UDDOKTAPAY_API_KEY এবং UDDOKTAPAY_BASE_URL সেট করুন।' });
      }

      const upRes = await fetch(checkoutUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'RT-UDDOKTAPAY-API-KEY': apiKey
        },
        body: JSON.stringify({
          full_name: String(order.customerName || 'Customer'),
          email: 'customer@tijaratulkhair.com',
          amount: String(Number(order.amount).toFixed(2)),
          metadata: { order_id: order.orderDocId, invoice: order.invoice },
          redirect_url: `${callbackBase}&status=success`,
          cancel_url: `${callbackBase}&status=failed`
        })
      });
      const upData = safeParseJSON(await upRes.text());
      if (upData?.payment_url) {
        return res.status(200).json({ ok: true, gatewayUrl: upData.payment_url });
      }
      return res.status(400).json({ ok: false, message: upData?.message || 'UddoktaPay Init Failed' });
    }

    return res.status(400).json({ ok: false, message: 'Unsupported payment gateway provider' });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err?.message || 'Payment server error' });
  }
}
}
