export default async function handler(req, res) {
  // গেটওয়ে পেমেন্ট শেষ করে কাস্টমার যখন সাইটে ফিরে আসবে (Redirect Callback)
  if (req.method === 'GET' || req.query?.callback === 'true') {
    const { orderId, status, paymentID, invoice_id } = req.query;
    const origin = `https://${req.headers.host}`;
    const finalStatus = (status === 'success' || status === 'VALID' || status === 'COMPLETED') ? 'success' : 'failed';
    const trx = paymentID || invoice_id || req.body?.tran_id || 'VERIFIED';
    return res.redirect(302, `${origin}/?pay_status=${finalStatus}&order_id=${encodeURIComponent(orderId || '')}&trx=${encodeURIComponent(trx)}`);
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method Not Allowed' });
  }

  const { action, provider, mode, gatewayConfig, order, origin } = req.body || {};

  try {
    if (action === 'init_payment') {
      const callbackUrl = `${origin}/api/payment?callback=true&orderId=${encodeURIComponent(order.orderDocId)}`;

      // ১. bKash Official Tokenized PGW (সরাসরি বিকাশ মার্চেন্ট অ্যাকাউন্টে টাকা যাবে)
      if (provider === 'bkash') {
        const appKey = gatewayConfig?.key1 || process.env.BKASH_APP_KEY;
        const appSecret = gatewayConfig?.key2 || process.env.BKASH_APP_SECRET;
        const username = process.env.BKASH_USERNAME;
        const password = process.env.BKASH_PASSWORD;
        const baseUrl = mode === 'sandbox'
          ? 'https://tokenized.sandbox.bka.sh/v1.2.0-beta'
          : 'https://tokenized.pay.bka.sh/v1.2.0-beta';

        if (!appKey || !appSecret || !username || !password) {
          return res.status(400).json({ message: 'Vercel Env-এ BKASH_APP_KEY, BKASH_APP_SECRET, BKASH_USERNAME, BKASH_PASSWORD সেট করুন।' });
        }

        const tokenRes = await fetch(`${baseUrl}/tokenized/checkout/token/grant`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', username, password },
          body: JSON.stringify({ app_key: appKey, app_secret: appSecret })
        });
        const tokenData = await tokenRes.json();
        if (!tokenData.id_token) {
          return res.status(400).json({ message: tokenData.statusMessage || 'bKash Token Error' });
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
            payerReference: order.customerPhone,
            callbackURL: callbackUrl,
            amount: String(order.amount),
            currency: 'BDT',
            intent: 'sale',
            merchantInvoiceNumber: order.invoice
          })
        });
        const createData = await createRes.json();
        if (createData.bkashURL) {
          return res.status(200).json({ gatewayUrl: createData.bkashURL });
        }
        return res.status(400).json({ message: createData.statusMessage || 'bKash Checkout Init Failed' });
      }

      // ২. SSLCommerz (bKash + Nagad + Rocket + Visa/Mastercard)
      if (provider === 'sslcommerz') {
        const storeId = gatewayConfig?.key1 || process.env.SSLC_STORE_ID;
        const storePass = gatewayConfig?.key2 || process.env.SSLC_STORE_PASS;
        const sslUrl = mode === 'sandbox'
          ? 'https://sandbox.sslcommerz.com/gwprocess/v4/api.php'
          : 'https://securepay.sslcommerz.com/gwprocess/v4/api.php';

        if (!storeId || !storePass) {
          return res.status(400).json({ message: 'SSLCommerz Store ID এবং Store Password সেট করুন।' });
        }

        const params = new URLSearchParams({
          store_id: storeId,
          store_passwd: storePass,
          total_amount: String(order.amount),
          currency: 'BDT',
          tran_id: order.invoice,
          success_url: `${callbackUrl}&status=success`,
          fail_url: `${callbackUrl}&status=failed`,
          cancel_url: `${callbackUrl}&status=failed`,
          cus_name: order.customerName,
          cus_email: 'customer@tijaratulkhair.com',
          cus_add1: order.address,
          cus_city: 'Dhaka',
          cus_country: 'Bangladesh',
          cus_phone: order.customerPhone,
          shipping_method: 'NO',
          product_name: 'Tijaratul Khair Hijab',
          product_category: 'Fashion',
          product_profile: 'general'
        });

        const sslRes = await fetch(sslUrl, { method: 'POST', body: params });
        const sslData = await sslRes.json();
        if (sslData.GatewayPageURL) {
          return res.status(200).json({ gatewayUrl: sslData.GatewayPageURL });
        }
        return res.status(400).json({ message: sslData.failedreason || 'SSLCommerz Init Failed' });
      }

      // ৩. UddoktaPay (bKash + Nagad + Rocket + Card)
      if (provider === 'uddoktapay') {
        const apiKey = gatewayConfig?.key1 || process.env.UDDOKTAPAY_API_KEY;
        const baseUrl = gatewayConfig?.key2 || process.env.UDDOKTAPAY_BASE_URL || 'https://pay.uddoktapay.com/api/checkout-v2';

        if (!apiKey) {
          return res.status(400).json({ message: 'UddoktaPay API Key সেট করুন।' });
        }

        const upRes = await fetch(baseUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'RT-UDDOKTAPAY-API-KEY': apiKey
          },
          body: JSON.stringify({
            full_name: order.customerName,
            email: 'customer@tijaratulkhair.com',
            amount: String(order.amount),
            metadata: { order_id: order.orderDocId, invoice: order.invoice },
            redirect_url: `${callbackUrl}&status=success`,
            cancel_url: `${callbackUrl}&status=failed`
          })
        });
        const upData = await upRes.json();
        if (upData.payment_url) {
          return res.status(200).json({ gatewayUrl: upData.payment_url });
        }
        return res.status(400).json({ message: upData.message || 'UddoktaPay Init Failed' });
      }

      return res.status(400).json({ message: 'Unsupported payment gateway provider' });
    }

    return res.status(400).json({ message: 'Invalid payment action' });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
}
