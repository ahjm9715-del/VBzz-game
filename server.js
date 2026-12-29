const express = require('express');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json({ limit: '2mb' }));

// ==================================================
// ENVIRONMENT VARIABLES (from Render Dashboard)
// ==================================================
const PORT = Number(process.env.PORT || 10000);
const ADMIN_ID = String(process.env.ADMIN_ID || '').trim();
const BOT_TOKEN = String(process.env.BOT_TOKEN || '').trim();
const KHQRPAY_API_KEY = String(process.env.KHQRPAY_API_KEY || '').trim();
const SMM_API_URL = String(process.env.SMM_API_URL || '').trim();
const SMM_API_KEY = String(process.env.SMM_API_KEY || '').trim();
const RECEIPT_CHANNEL_ID = String(process.env.RECEIPT_CHANNEL_ID || '').trim();
const WEB_APP_URL = String(
  process.env.WEB_APP_URL || process.env.RENDER_EXTERNAL_URL || 'https://vbzz-game.onrender.com'
).replace(/\/+$/, '');

// Simple in-memory store (persists while server runs)
const db = {
  brandName: 'VBZzz Game',
  broadcast: '',
  profitPct: 25,
  channelId: RECEIPT_CHANNEL_ID,
  smmUrl: SMM_API_URL,
  smmKey: SMM_API_KEY,
  khqrKey: KHQRPAY_API_KEY,
  services: [],
  users: new Map(),      // userId -> { id, username, balance, orders: [], deposits: [] }
  banned: new Map(),     // userId -> { id, reason, date }
  pendingPayments: new Map(), // paymentId -> { userId, amount, credited: false }
};

function getOrCreateUser(id, username = '') {
  const uid = String(id || 'guest');
  if (!db.users.has(uid)) {
    db.users.set(uid, { id: uid, username, balance: 0, orders: [], deposits: [] });
  }
  const u = db.users.get(uid);
  if (username) u.username = username;
  return u;
}

function isAdminId(id) {
  return Boolean(ADMIN_ID && id && String(id) === ADMIN_ID);
}

// ==================================================
// TELEGRAM BOT HELPERS
// ==================================================
async function tgCall(method, payload) {
  if (!BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN not set' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: e.message };
  }
}

async function notifyReceiptChannel(text) {
  if (!db.channelId || !BOT_TOKEN) return;
  await tgCall('sendMessage', { chat_id: db.channelId, text, parse_mode: 'HTML' });
}

// Telegram Long Polling (so bot works immediately on Render without manual webhook setup)
let tgOffset = 0;
async function startTelegramPolling() {
  if (!BOT_TOKEN) {
    console.log('[BOT] BOT_TOKEN not set — polling skipped.');
    return;
  }
  // Delete old webhook first so polling works cleanly
  await tgCall('deleteWebhook', { drop_pending_updates: false });
  console.log(`[BOT] Started polling. WebApp URL: ${WEB_APP_URL}`);

  const loop = async () => {
    try {
      const r = await fetch(
        `https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?timeout=25&offset=${tgOffset}`
      );
      const data = await r.json();
      if (data.ok && Array.isArray(data.result)) {
        for (const upd of data.result) {
          tgOffset = upd.update_id + 1;
          const msg = upd.message;
          if (!msg || !msg.from) continue;

          const uid = String(msg.from.id);
          const uname = msg.from.username ? `@${msg.from.username}` : msg.from.first_name || uid;
          const isNew = !db.users.has(uid);
          getOrCreateUser(uid, uname);

          if (isNew) {
            notifyReceiptChannel(`👤 <b>New User</b>\nName: ${uname}\nID: <code>${uid}</code>`);
          }

          if (db.banned.has(uid)) {
            await tgCall('sendMessage', {
              chat_id: msg.chat.id,
              text: `🚫 គណនីរបស់អ្នក (ID: ${uid}) ត្រូវបានបេនមិនអាចប្រើ Bot ឬ Website បានទេ។`,
            });
            continue;
          }

          const text = String(msg.text || '').trim();
          if (text.startsWith('/start') || text === '/app') {
            await tgCall('sendMessage', {
              chat_id: msg.chat.id,
              text: `✨ សូមស្វាគមន៍មកកាន់ <b>${db.brandName}</b>!\nចុចប៊ូតុងខាងក្រោមដើម្បីបើក Mini App 👇`,
              parse_mode: 'HTML',
              reply_markup: {
                inline_keyboard: [
                  [{ text: '🚀 Open VBZzz Game Mini App', web_app: { url: WEB_APP_URL } }],
                ],
              },
            });
          } else if (text === '/id') {
            await tgCall('sendMessage', {
              chat_id: msg.chat.id,
              text: `🆔 Telegram ID: <code>${uid}</code>`,
              parse_mode: 'HTML',
            });
          }
        }
      }
    } catch (err) {
      console.error('[BOT] Polling error:', err.message);
    }
    setTimeout(loop, 800);
  };
  loop();
}

// ==================================================
// PUBLIC CONFIG (Never leaks secrets!)
// ==================================================
app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'vbzzz-game', bot_configured: Boolean(BOT_TOKEN), khqr_configured: Boolean(db.khqrKey) });
});

app.get('/api/config', (req, res) => {
  const uid = String(req.query.user_id || '');
  const u = uid ? getOrCreateUser(uid) : { balance: 0, orders: [], deposits: [] };
  res.json({
    ok: true,
    brandName: db.brandName,
    siteUrl: WEB_APP_URL,
    adminId: ADMIN_ID, // Used by Mini App ONLY to compare against tg.initDataUnsafe.user.id
    isAdmin: isAdminId(uid),
    isBanned: uid ? db.banned.has(uid) : false,
    banReason: uid && db.banned.has(uid) ? db.banned.get(uid).reason : '',
    broadcast: db.broadcast,
    services: db.services,
    khqrReady: Boolean(db.khqrKey),
    smmReady: Boolean(db.smmUrl && db.smmKey),
    user: u,
  });
});

// ==================================================
// KHQR PAY (REAL https://khqrpay.site API v1)
// ==================================================
app.post('/api/khqr/create', async (req, res) => {
  try {
    const { amount, gateway = 'aba', userId = 'guest' } = req.body || {};
    const num = Number(amount);
    if (!Number.isFinite(num) || num < 0.01 || num > 10000) {
      return res.status(400).json({ ok: false, code: 1, error: 'invalid_amount', msg: 'Amount must be between 0.01 and 10000.' });
    }
    if (!db.khqrKey) {
      return res.status(400).json({ ok: false, code: 1, error: 'missing_khqr_key', msg: 'KHQRPAY_API_KEY is not configured in Render Environment.' });
    }

    const gw = gateway === 'bakong' ? 'bakong' : 'aba';
    const r = await fetch(`https://khqrpay.site/api/v1/${gw}/create`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${db.khqrKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `vbz-${userId}-${Date.now()}`,
      },
      body: JSON.stringify({
        amount: Number(num.toFixed(2)),
        webhook: `${WEB_APP_URL}/api/webhook/khqr`,
      }),
    });
    const data = await r.json();
    if (data && data.id) {
      db.pendingPayments.set(String(data.id), { userId: String(userId), amount: Number(num.toFixed(2)), credited: false });
    }
    res.status(r.status).json(data);
  } catch (e) {
    res.status(500).json({ ok: false, code: 1, error: 'server_error', msg: e.message });
  }
});

app.get('/api/khqr/check', async (req, res) => {
  try {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, code: 1, error: 'missing_id', msg: 'Payment ID required.' });
    if (!db.khqrKey) return res.status(400).json({ ok: false, code: 1, error: 'missing_khqr_key', msg: 'KHQRPAY_API_KEY not configured.' });

    const r = await fetch(`https://khqrpay.site/api/v1/payment?id=${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${db.khqrKey}` },
    });
    const data = await r.json();

    const status = String(data.status || (data.payment && data.payment.status) || '').toLowerCase();
    if (status === 'paid' && db.pendingPayments.has(id)) {
      const p = db.pendingPayments.get(id);
      if (!p.credited) {
        p.credited = true;
        const u = getOrCreateUser(p.userId);
        u.balance = Number((u.balance + p.amount).toFixed(4));
        u.deposits.unshift({ ref: id, amount: p.amount, date: new Date().toISOString() });
        notifyReceiptChannel(`💰 <b>Deposit Paid (KHQR)</b>\nUser: <code>${u.id}</code>\nAmount: <b>$${p.amount.toFixed(2)}</b>\nRef: <code>${id}</code>`);
      }
      data.credited = true;
      data.new_balance = getOrCreateUser(p.userId).balance;
    }
    res.status(r.status).json(data);
  } catch (e) {
    res.status(500).json({ ok: false, code: 1, error: 'server_error', msg: e.message });
  }
});

app.get('/api/khqr/payments', async (_req, res) => {
  if (!db.khqrKey) return res.status(400).json({ ok: false, error: 'missing_khqr_key' });
  try {
    const r = await fetch('https://khqrpay.site/api/v1/payments', {
      headers: { Authorization: `Bearer ${db.khqrKey}` },
    });
    res.status(r.status).json(await r.json());
  } catch (e) {
    res.status(500).json({ ok: false, msg: e.message });
  }
});

app.get('/api/khqr/health', async (_req, res) => {
  try {
    const r = await fetch('https://khqrpay.site/health');
    res.status(r.status).json(await r.json());
  } catch (e) {
    res.status(500).json({ ok: false, msg: e.message });
  }
});

app.post('/api/webhook/khqr', (req, res) => {
  const sig = req.headers['x-webhook-signature'] || '';
  const body = req.body || {};
  console.log('[KHQR WEBHOOK]', body.event, body.id || (body.payment && body.payment.id), sig ? 'signed' : 'unsigned');
  const payId = String(body.id || (body.payment && body.payment.id) || '');
  const status = String(body.status || (body.payment && body.payment.status) || '').toLowerCase();

  if (payId && status === 'paid' && db.pendingPayments.has(payId)) {
    const p = db.pendingPayments.get(payId);
    if (!p.credited) {
      p.credited = true;
      const u = getOrCreateUser(p.userId);
      u.balance = Number((u.balance + p.amount).toFixed(4));
      u.deposits.unshift({ ref: payId, amount: p.amount, date: new Date().toISOString() });
      notifyReceiptChannel(`✅ <b>Auto Deposit (Webhook)</b>\nUser: <code>${u.id}</code>\nAmount: <b>$${p.amount.toFixed(2)}</b>\nRef: <code>${payId}</code>`);
    }
  }
  res.json({ ok: true });
});

// ==================================================
// SMM PROVIDER PROXY (NO CORS ISSUES!)
// ==================================================
async function smmPost(params) {
  if (!db.smmUrl || !db.smmKey) throw new Error('SMM_API_URL or SMM_API_KEY not configured');
  const body = new URLSearchParams({ key: db.smmKey, ...params });
  const r = await fetch(db.smmUrl, { method: 'POST', body });
  return await r.json();
}

app.get('/api/smm/balance', async (_req, res) => {
  try { res.json(await smmPost({ action: 'balance' })); }
  catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

app.get('/api/smm/services', async (_req, res) => {
  try { res.json(await smmPost({ action: 'services' })); }
  catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

app.post('/api/smm/order', async (req, res) => {
  try {
    const { userId, serviceId, link, quantity } = req.body || {};
    const u = getOrCreateUser(userId);
    if (db.banned.has(u.id)) return res.status(403).json({ ok: false, msg: 'Account banned' });
    const svc = db.services.find((s) => Number(s.id) === Number(serviceId));
    if (!svc) return res.status(400).json({ ok: false, msg: 'Service not found' });
    const qty = Math.floor(Number(quantity));
    const charge = Number(((qty / 1000) * Number(svc.rate)).toFixed(4));
    if (u.balance < charge) return res.status(400).json({ ok: false, msg: 'Insufficient balance' });

    const provRes = await smmPost({ action: 'add', service: String(serviceId), link, quantity: String(qty) });
    if (provRes.error) return res.status(400).json({ ok: false, msg: provRes.error });

    u.balance = Number((u.balance - charge).toFixed(4));
    const order = {
      id: 'VBZ-' + (provRes.order || Math.floor(100000 + Math.random() * 899999)),
      type: 'SMM',
      title: svc.name,
      target: link,
      quantity: qty,
      amount: charge,
      status: 'Completed',
      date: new Date().toISOString(),
    };
    u.orders.unshift(order);
    notifyReceiptChannel(`🛒 <b>New SMM Order</b>\nOrder: <code>${order.id}</code>\nUser: <code>${u.id}</code>\nService: ${svc.name}\nQty: ${qty}\nCharge: <b>$${charge.toFixed(4)}</b>`);
    res.json({ ok: true, order, balance: u.balance });
  } catch (e) {
    res.status(500).json({ ok: false, msg: e.message });
  }
});

// Admin endpoints (strictly checked against ADMIN_ID!)
app.post('/api/admin/update', (req, res) => {
  const { adminId, action, payload } = req.body || {};
  if (!isAdminId(adminId)) return res.status(403).json({ ok: false, msg: 'Forbidden' });

  if (action === 'brand') db.brandName = payload.brandName || db.brandName;
  if (action === 'broadcast') db.broadcast = String(payload.text || '');
  if (action === 'smm_config') {
    if (payload.url) db.smmUrl = payload.url;
    if (payload.apiKey) db.smmKey = payload.apiKey;
    if (payload.profitPct !== undefined) db.profitPct = Number(payload.profitPct) || 0;
  }
  if (action === 'import_services' && Array.isArray(payload.services)) {
    const existing = new Set(db.services.map((x) => x.id));
    for (const s of payload.services) {
      if (!existing.has(s.id)) db.services.push(s);
    }
  }
  if (action === 'clear_services') db.services = [];
  if (action === 'channel') db.channelId = String(payload.channelId || '');
  if (action === 'ban') db.banned.set(String(payload.userId), { id: String(payload.userId), reason: payload.reason || '', date: new Date().toISOString() });
  if (action === 'unban') db.banned.delete(String(payload.userId));

  res.json({ ok: true, totalServices: db.services.length, totalUsers: db.users.size });
});

// Serve Mini App Frontend
app.use(express.static(__dirname));
app.get('*', (_req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`[VBZzz Game] Server running on port ${PORT}`);
  startTelegramPolling();
});
