const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(express.json({ limit: '5mb' }));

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

// ==================================================
// IN-MEMORY STORE (Main Site + Isolated Child Bots)
// ==================================================
const db = {
  brandName: 'VBZzz Game',
  avatarUrl: '',
  broadcast: '',
  profitPct: 25,
  channelId: RECEIPT_CHANNEL_ID,
  smmUrl: SMM_API_URL,
  smmKey: SMM_API_KEY,
  khqrKey: KHQRPAY_API_KEY,
  services: [],
  users: new Map(),           // userId -> { id, username, balance, orders: [], deposits: [] }
  banned: new Map(),          // userId -> { id, reason, date }
  pendingPayments: new Map(), // paymentId -> { userId, amount, credited, botId }
  childBots: new Map(),       // botId -> ChildBotRecord
};

const childPollTimers = new Map(); // botId -> { running: bool, offset: number, adminStep: Map }

// ==================================================
// PERSISTENT JSON STORAGE (data.json)
// ==================================================
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

function serializeMap(m) {
  return [...m.entries()];
}

function saveDb() {
  try {
    const dir = path.dirname(DATA_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const snapshot = {
      brandName: db.brandName,
      avatarUrl: db.avatarUrl,
      broadcast: db.broadcast,
      profitPct: db.profitPct,
      channelId: db.channelId,
      smmUrl: db.smmUrl,
      smmKey: db.smmKey,
      khqrKey: db.khqrKey,
      services: db.services,
      users: serializeMap(db.users),
      banned: serializeMap(db.banned),
      childBots: [...db.childBots.values()].map((b) => ({
        ...b,
        users: serializeMap(b.users),
        banned: serializeMap(b.banned),
      })),
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(snapshot, null, 2), 'utf-8');
  } catch (e) {
    console.error('[DB] Save error:', e.message);
  }
}

function loadDb() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    if (raw.brandName) db.brandName = raw.brandName;
    if (raw.avatarUrl) db.avatarUrl = raw.avatarUrl;
    if (raw.broadcast !== undefined) db.broadcast = raw.broadcast;
    if (raw.profitPct !== undefined) db.profitPct = Number(raw.profitPct) || 0;
    if (raw.channelId && !RECEIPT_CHANNEL_ID) db.channelId = raw.channelId;
    if (raw.smmUrl && !SMM_API_URL) db.smmUrl = raw.smmUrl;
    if (raw.smmKey && !SMM_API_KEY) db.smmKey = raw.smmKey;
    if (raw.khqrKey && !KHQRPAY_API_KEY) db.khqrKey = raw.khqrKey;
    if (Array.isArray(raw.services)) db.services = raw.services;
    if (Array.isArray(raw.users)) db.users = new Map(raw.users);
    if (Array.isArray(raw.banned)) db.banned = new Map(raw.banned);
    if (Array.isArray(raw.childBots)) {
      for (const b of raw.childBots) {
        const botObj = {
          ...b,
          users: new Map(Array.isArray(b.users) ? b.users : []),
          banned: new Map(Array.isArray(b.banned) ? b.banned : []),
        };
        db.childBots.set(botObj.id, botObj);
        if (botObj.status === 'running' && botObj.token) {
          startChildBotPolling(botObj);
        }
      }
    }
    console.log(`[DB] Loaded ${db.services.length} services, ${db.users.size} users, ${db.childBots.size} child bots from ${DATA_FILE}`);
  } catch (e) {
    console.error('[DB] Load error:', e.message);
  }
}

// Periodic auto-save every 15s + graceful shutdown save
setInterval(saveDb, 15000);
process.on('SIGTERM', () => { saveDb(); process.exit(0); });
process.on('SIGINT', () => { saveDb(); process.exit(0); });


function getOrCreateUser(id, username = '', targetMap = db.users) {
  const uid = String(id || 'guest');
  if (!targetMap.has(uid)) {
    targetMap.set(uid, { id: uid, username, balance: 0, orders: [], deposits: [] });
  }
  const u = targetMap.get(uid);
  if (username) u.username = username;
  return u;
}

function isMainAdmin(id) {
  return Boolean(ADMIN_ID && id && String(id) === ADMIN_ID);
}

// ==================================================
// TELEGRAM BOT API HELPERS
// ==================================================
async function tgCall(token, method, payload = {}) {
  if (!token) return { ok: false, description: 'Bot token missing' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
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
  await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: db.channelId, text, parse_mode: 'HTML' });
}

// ==================================================
// CHILD BOT RUNNER (Multi-Tenant Isolated Storefront)
// ==================================================
function getChildBotUrl(bot) {
  return `${WEB_APP_URL}/?bot=${encodeURIComponent(bot.id)}`;
}

async function createKhqrForBot(amount, apiKey, userId, botId) {
  const num = Number(amount);
  const key = (apiKey || '').trim() || db.khqrKey;
  if (!key) throw new Error('KHQR API Key not configured');
  const r = await fetch('https://khqrpay.site/api/v1/aba/create', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `vbz-${botId}-${userId}-${Date.now()}`,
    },
    body: JSON.stringify({
      amount: Number(num.toFixed(2)),
      webhook: `${WEB_APP_URL}/api/webhook/khqr`,
    }),
  });
  const data = await r.json();
  if (data && data.id) {
    db.pendingPayments.set(String(data.id), {
      userId: String(userId),
      amount: Number(num.toFixed(2)),
      credited: false,
      botId,
    });
  }
  return data;
}

function sendChildMainMenu(bot, chatId) {
  return tgCall(bot.token, 'sendMessage', {
    chat_id: chatId,
    text: `✨ សូមស្វាគមន៍មកកាន់ <b>${bot.brandName}</b>!\nជ្រើសរើសមុខងារខាងក្រោម៖`,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: '🛒 ទិញសេវាកម្ម SMM', web_app: { url: getChildBotUrl(bot) } }],
        [
          { text: '📦 Orders', callback_data: 'orders' },
          { text: '💰 Top Up', callback_data: 'topup' },
        ],
      ],
    },
  });
}

function sendChildAdminMenu(bot, chatId) {
  return tgCall(bot.token, 'sendMessage', {
    chat_id: chatId,
    text: `👑 <b>Admin Panel — ${bot.brandName}</b>\n(គ្រប់គ្រងវេបសាយ Mini App របស់អ្នកផ្ទាល់ — គ្មានប៊ូតុង Admin លើវេបសាយ)`,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '📊 ស្ថិតិ', callback_data: 'adm_stats' },
          { text: '👥 អ្នកប្រើប្រាស់', callback_data: 'adm_users' },
        ],
        [{ text: '📢 ធ្វើសារ Broadcast (Text/Photo/Video/File/GIF/Music)', callback_data: 'adm_broadcast' }],
        [
          { text: '✏️ ប្ដូរឈ្មោះវេបសាយ', callback_data: 'adm_name' },
          { text: '🖼 ប្ដូររូបប្រូហ្វាល់', callback_data: 'adm_avatar' },
        ],
        [
          { text: '🔌 API SMM', callback_data: 'adm_smm' },
          { text: '💳 API KHQR', callback_data: 'adm_khqr' },
        ],
        [
          { text: '🚫 បេន User', callback_data: 'adm_ban' },
          { text: '✅ ដោះបេន User', callback_data: 'adm_unban' },
        ],
      ],
    },
  });
}

async function handleChildUpdate(bot, ctrl, upd) {
  // Handle inline button clicks
  if (upd.callback_query) {
    const cq = upd.callback_query;
    const uid = String(cq.from.id);
    const chatId = cq.message.chat.id;
    const data = cq.data || '';
    await tgCall(bot.token, 'answerCallbackQuery', { callback_query_id: cq.id });

    if (bot.banned.has(uid)) {
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '🚫 គណនីរបស់អ្នកត្រូវបានបេន។' });
    }
    const u = getOrCreateUser(uid, cq.from.username ? `@${cq.from.username}` : cq.from.first_name, bot.users);

    if (data === 'orders') {
      const list = u.orders.slice(0, 5).map((o) => `• ${o.id} — $${Number(o.amount).toFixed(2)} (${o.status})`).join('\n') || 'មិនទាន់មាន Order ទេ។';
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `📦 <b>Orders របស់អ្នក</b>\n${list}`, parse_mode: 'HTML' });
    }
    if (data === 'topup') {
      return tgCall(bot.token, 'sendMessage', {
        chat_id: chatId,
        text: '💰 ជ្រើសរើសចំនួនទឹកប្រាក់ Top Up (ABA KHQR)៖',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '$1', callback_data: 'pay_1' },
              { text: '$5', callback_data: 'pay_5' },
              { text: '$10', callback_data: 'pay_10' },
            ],
            [{ text: '🌐 បើកផ្ទាំង Top Up លើ Mini App', web_app: { url: getChildBotUrl(bot) } }],
          ],
        },
      });
    }
    if (data.startsWith('pay_')) {
      const amt = Number(data.replace('pay_', ''));
      try {
        const res = await createKhqrForBot(amt, bot.khqrKey, uid, bot.id);
        if (res.qr_image) {
          return tgCall(bot.token, 'sendPhoto', {
            chat_id: chatId,
            photo: res.qr_image,
            caption: `💳 <b>KHQR $${amt.toFixed(2)}</b>\nPayment ID: <code>${res.id}</code>\nCheckout: ${res.checkout_url || ''}`,
            parse_mode: 'HTML',
          });
        }
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `💳 Checkout URL: ${res.checkout_url || JSON.stringify(res)}` });
      } catch (e) {
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `⚠️ ${e.message}` });
      }
    }

    // Tenant Admin callbacks (Owner ID only!)
    if (uid !== String(bot.ownerId)) return;
    if (data === 'adm_stats') {
      const totalOrders = [...bot.users.values()].reduce((s, x) => s + x.orders.length, 0);
      return tgCall(bot.token, 'sendMessage', {
        chat_id: chatId,
        text: `📊 <b>ស្ថិតិ (${bot.brandName})</b>\n👥 Users: ${bot.users.size}\n🚫 Banned: ${bot.banned.size}\n📦 Orders: ${totalOrders}`,
        parse_mode: 'HTML',
      });
    }
    if (data === 'adm_users') {
      const preview = [...bot.users.values()].slice(0, 15).map((x) => `• ${x.username || x.id} (<code>${x.id}</code>)`).join('\n') || 'គ្មាន User ទេ';
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `👥 <b>Users (${bot.users.size})</b>\n${preview}`, parse_mode: 'HTML' });
    }
    const stepPrompts = {
      adm_broadcast: '📢 ផ្ញើសារ Broadcast មកឥឡូវ (Text, Photo, Video, File/Document, GIF ឬ Music/Audio)៖',
      adm_name: '✏️ សរសេរឈ្មោះ Mini App ថ្មីរបស់អ្នក៖',
      adm_avatar: '🖼 ផ្ញើ Link រូបភាព (https://...) សម្រាប់ Avatar Mini App របស់អ្នក៖',
      adm_smm: '🔌 ផ្ញើ SMM API URL និង API Key តាមទម្រង់:\nURL | API_KEY',
      adm_khqr: '💳 ផ្ញើ khqrpay.site API Key (sk_...) របស់អ្នក៖',
      adm_ban: '🚫 ផ្ញើ Telegram User ID ដែលចង់បេន៖',
      adm_unban: '✅ ផ្ញើ Telegram User ID ដែលចង់ដោះបេន៖',
    };
    if (stepPrompts[data]) {
      ctrl.adminStep.set(uid, data);
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: stepPrompts[data] });
    }
    return;
  }

  const msg = upd.message;
  if (!msg || !msg.from) return;
  const uid = String(msg.from.id);
  const chatId = msg.chat.id;
  const uname = msg.from.username ? `@${msg.from.username}` : msg.from.first_name || uid;
  getOrCreateUser(uid, uname, bot.users);

  if (bot.banned.has(uid) && uid !== String(bot.ownerId)) {
    return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '🚫 គណនីរបស់អ្នកត្រូវបានបេន។' });
  }

  const text = String(msg.text || '').trim();
  if (text === '/start' || text === '/app') {
    ctrl.adminStep.delete(uid);
    return sendChildMainMenu(bot, chatId);
  }
  if (text === '/admin' && uid === String(bot.ownerId)) {
    ctrl.adminStep.delete(uid);
    return sendChildAdminMenu(bot, chatId);
  }

  // Handle pending Tenant Admin step inputs
  if (uid === String(bot.ownerId) && ctrl.adminStep.has(uid)) {
    const step = ctrl.adminStep.get(uid);
    ctrl.adminStep.delete(uid);

    if (step === 'adm_name' && text) {
      bot.brandName = text.slice(0, 60);
      saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `✅ ប្ដូរឈ្មោះ Mini App ទៅជា "${bot.brandName}" រួចរាល់! (វេបសាយដើម VBZzz Game នៅដដែល)` });
    }
    if (step === 'adm_avatar' && text) {
      bot.avatarUrl = text;
      saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '✅ ប្ដូររូបប្រូហ្វាល់ Mini App រួចរាល់!' });
    }
    if (step === 'adm_smm' && text.includes('|')) {
      const [u, k] = text.split('|').map((x) => x.trim());
      bot.smmUrl = u; bot.smmKey = k;
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '✅ រក្សាទុក SMM API រួចរាល់!' });
    }
    if (step === 'adm_khqr' && text) {
      bot.khqrKey = text;
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '✅ រក្សាទុក KHQR API Key រួចរាល់!' });
    }
    if (step === 'adm_ban' && text) {
      bot.banned.set(text, { id: text, reason: 'Banned by bot admin', date: new Date().toISOString() });
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `🚫 បានបេន User ID: ${text}` });
    }
    if (step === 'adm_unban' && text) {
      bot.banned.delete(text);
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `✅ បានដោះបេន User ID: ${text}` });
    }
    if (step === 'adm_broadcast') {
      // Relay ANY media (text, photo, video, document, animation/GIF, audio/music) via copyMessage!
      let sent = 0;
      for (const targetUid of bot.users.keys()) {
        const res = await tgCall(bot.token, 'copyMessage', {
          chat_id: targetUid,
          from_chat_id: chatId,
          message_id: msg.message_id,
        });
        if (res.ok) sent++;
      }
      if (msg.text || msg.caption) bot.broadcast = msg.text || msg.caption;
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `📢 ផ្ញើ Broadcast រួចរាល់ទៅ ${sent} នាក់!` });
    }
  }
}

function startChildBotPolling(bot) {
  stopChildBotPolling(bot.id);
  const ctrl = { running: true, offset: 0, adminStep: new Map() };
  childPollTimers.set(bot.id, ctrl);
  bot.status = 'running';

  (async () => {
    await tgCall(bot.token, 'deleteWebhook', { drop_pending_updates: false });
    const tick = async () => {
      if (!ctrl.running || !db.childBots.has(bot.id)) return;
      try {
        const r = await fetch(`https://api.telegram.org/bot${bot.token}/getUpdates?timeout=15&offset=${ctrl.offset}`);
        const d = await r.json();
        if (d.ok && Array.isArray(d.result)) {
          for (const upd of d.result) {
            ctrl.offset = upd.update_id + 1;
            if (!ctrl.running) break;
            await handleChildUpdate(bot, ctrl, upd);
          }
        }
      } catch (e) { /* retry quietly */ }
      if (ctrl.running) setTimeout(tick, 1000);
    };
    tick();
  })();
}

function stopChildBotPolling(botId) {
  const ctrl = childPollTimers.get(botId);
  if (ctrl) {
    ctrl.running = false;
    childPollTimers.delete(botId);
  }
  const bot = db.childBots.get(botId);
  if (bot) bot.status = 'stopped';
}

// ==================================================
// MAIN BOT LONG POLLING
// ==================================================
let tgOffset = 0;
async function startMainBotPolling() {
  if (!BOT_TOKEN) return;
  await tgCall(BOT_TOKEN, 'deleteWebhook', { drop_pending_updates: false });
  const loop = async () => {
    try {
      const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?timeout=20&offset=${tgOffset}`);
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
          if (isNew) notifyReceiptChannel(`👤 <b>New User</b>\nName: ${uname}\nID: <code>${uid}</code>`);
          if (db.banned.has(uid) && !isMainAdmin(uid)) {
            await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: msg.chat.id, text: `🚫 គណនី ID ${uid} ត្រូវបានបេន។` });
            continue;
          }
          const text = String(msg.text || '').trim();
          if (text.startsWith('/start') || text === '/app') {
            await tgCall(BOT_TOKEN, 'sendMessage', {
              chat_id: msg.chat.id,
              text: `✨ សូមស្វាគមន៍មកកាន់ <b>${db.brandName}</b>!\nចុចប៊ូតុងខាងក្រោមដើម្បីបើក Mini App 👇`,
              parse_mode: 'HTML',
              reply_markup: { inline_keyboard: [[{ text: '🚀 Open Mini App', web_app: { url: WEB_APP_URL } }]] },
            });
          } else if (text === '/id') {
            await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: msg.chat.id, text: `🆔 ID: <code>${uid}</code>`, parse_mode: 'HTML' });
          }
        }
      }
    } catch (e) { /* retry */ }
    setTimeout(loop, 1200);
  };
  loop();
}

// ==================================================
// PUBLIC CONFIG (Supports ?bot=<id> Tenant Isolation!)
// ==================================================
app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'vbzzz-game', child_bots: db.childBots.size });
});

app.get('/api/config', (req, res) => {
  const uid = String(req.query.user_id || '');
  const botId = String(req.query.bot || '');
  const child = botId ? db.childBots.get(botId) : null;

  if (child) {
    // Tenant view: NEVER expose Admin button on the Mini App!
    const u = uid ? getOrCreateUser(uid, '', child.users) : { balance: 0, orders: [], deposits: [] };
    return res.json({
      ok: true,
      isTenant: true,
      botId: child.id,
      brandName: child.brandName,
      avatarUrl: child.avatarUrl || '',
      siteUrl: getChildBotUrl(child),
      isAdmin: false, // Renter controls via Telegram Bot /admin only!
      isBanned: uid ? child.banned.has(uid) : false,
      broadcast: child.broadcast || '',
      services: db.services,
      khqrReady: Boolean(child.khqrKey || db.khqrKey),
      user: u,
    });
  }

  const u = uid ? getOrCreateUser(uid) : { balance: 0, orders: [], deposits: [] };
  res.json({
    ok: true,
    isTenant: false,
    brandName: db.brandName,
    avatarUrl: db.avatarUrl || '',
    siteUrl: WEB_APP_URL,
    adminId: ADMIN_ID,
    isAdmin: isMainAdmin(uid),
    isBanned: uid ? db.banned.has(uid) : false,
    broadcast: db.broadcast,
    services: db.services,
    khqrReady: Boolean(db.khqrKey),
    smmReady: Boolean(db.smmUrl && db.smmKey),
    user: u,
  });
});

// ==================================================
// KHQR & SMM API PROXIES
// ==================================================
app.post('/api/khqr/create', async (req, res) => {
  try {
    const { amount, gateway = 'aba', userId = 'guest', botId = '' } = req.body || {};
    const num = Number(amount);
    if (!Number.isFinite(num) || num < 0.01 || num > 10000) {
      return res.status(400).json({ ok: false, code: 1, error: 'invalid_amount', msg: 'Amount must be between 0.01 and 10000.' });
    }
    const child = botId ? db.childBots.get(botId) : null;
    const key = (child && child.khqrKey) || db.khqrKey;
    if (!key) return res.status(400).json({ ok: false, code: 1, error: 'missing_khqr_key', msg: 'KHQRPAY_API_KEY not configured.' });

    const gw = gateway === 'bakong' ? 'bakong' : 'aba';
    const r = await fetch(`https://khqrpay.site/api/v1/${gw}/create`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `vbz-${botId || 'main'}-${userId}-${Date.now()}`,
      },
      body: JSON.stringify({ amount: Number(num.toFixed(2)), webhook: `${WEB_APP_URL}/api/webhook/khqr` }),
    });
    const data = await r.json();
    if (data && data.id) {
      db.pendingPayments.set(String(data.id), { userId: String(userId), amount: Number(num.toFixed(2)), credited: false, botId });
    }
    res.status(r.status).json(data);
  } catch (e) {
    res.status(500).json({ ok: false, msg: e.message });
  }
});

app.get('/api/khqr/check', async (req, res) => {
  try {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, msg: 'Payment ID required' });
    const pending = db.pendingPayments.get(id);
    const child = pending && pending.botId ? db.childBots.get(pending.botId) : null;
    const key = (child && child.khqrKey) || db.khqrKey;
    if (!key) return res.status(400).json({ ok: false, msg: 'KHQRPAY_API_KEY missing' });

    const r = await fetch(`https://khqrpay.site/api/v1/payment?id=${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const data = await r.json();
    const st = String(data.status || (data.payment && data.payment.status) || '').toLowerCase();
    if (st === 'paid' && pending && !pending.credited) {
      pending.credited = true;
      const u = getOrCreateUser(pending.userId, '', child ? child.users : db.users);
      u.balance = Number((u.balance + pending.amount).toFixed(4));
      u.deposits.unshift({ ref: id, amount: pending.amount, date: new Date().toISOString() });
      if (!child) notifyReceiptChannel(`💰 <b>Deposit Paid</b>\nUser: <code>${u.id}</code>\nAmount: <b>$${pending.amount.toFixed(2)}</b>\nRef: <code>${id}</code>`);
      data.credited = true;
      data.new_balance = u.balance;
    }
    res.status(r.status).json(data);
  } catch (e) {
    res.status(500).json({ ok: false, msg: e.message });
  }
});

app.get('/api/khqr/payments', async (_req, res) => {
  if (!db.khqrKey) return res.status(400).json({ ok: false, msg: 'KHQRPAY_API_KEY missing' });
  try {
    const r = await fetch('https://khqrpay.site/api/v1/payments', { headers: { Authorization: `Bearer ${db.khqrKey}` } });
    res.status(r.status).json(await r.json());
  } catch (e) { res.status(500).json({ ok: false, msg: e.message }); }
});

app.get('/api/khqr/health', async (_req, res) => {
  try {
    const r = await fetch('https://khqrpay.site/health');
    res.status(r.status).json(await r.json());
  } catch (e) { res.status(500).json({ ok: false, msg: e.message }); }
});

app.post('/api/webhook/khqr', (req, res) => {
  const b = req.body || {};
  const payId = String(b.id || (b.payment && b.payment.id) || '');
  const st = String(b.status || (b.payment && b.payment.status) || '').toLowerCase();
  if (payId && st === 'paid' && db.pendingPayments.has(payId)) {
    const p = db.pendingPayments.get(payId);
    if (!p.credited) {
      p.credited = true;
      const child = p.botId ? db.childBots.get(p.botId) : null;
      const u = getOrCreateUser(p.userId, '', child ? child.users : db.users);
      u.balance = Number((u.balance + p.amount).toFixed(4));
      u.deposits.unshift({ ref: payId, amount: p.amount, date: new Date().toISOString() });
    }
  }
  res.json({ ok: true });
});

async function smmPost(params) {
  if (!db.smmUrl || !db.smmKey) throw new Error('SMM_API_URL or SMM_API_KEY not configured');
  const r = await fetch(db.smmUrl, { method: 'POST', body: new URLSearchParams({ key: db.smmKey, ...params }) });
  return await r.json();
}

app.get('/api/smm/balance', async (_req, res) => {
  try { res.json(await smmPost({ action: 'balance' })); } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

app.get('/api/smm/services', async (_req, res) => {
  try { res.json(await smmPost({ action: 'services' })); } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

// ==================================================
// ADMIN: CHILD BOT MANAGER (Create / Stop / Restart / Delete)
// ==================================================
app.get('/api/admin/bots', (req, res) => {
  if (!isMainAdmin(req.query.adminId)) return res.status(403).json({ ok: false, msg: 'Forbidden' });
  const list = [...db.childBots.values()].map((b) => ({
    id: b.id,
    username: b.username,
    firstName: b.firstName,
    brandName: b.brandName,
    ownerId: b.ownerId,
    status: b.status,
    users: b.users.size,
    url: getChildBotUrl(b),
  }));
  res.json({ ok: true, bots: list });
});

app.post('/api/admin/bots/create', async (req, res) => {
  const { adminId, token, ownerId } = req.body || {};
  if (!isMainAdmin(adminId)) return res.status(403).json({ ok: false, msg: 'Forbidden' });
  const tk = String(token || '').trim();
  const oid = String(ownerId || '').trim();
  if (!tk || !oid) return res.status(400).json({ ok: false, msg: 'សូមដាក់ Bot Token និង Owner ID!' });

  const me = await tgCall(tk, 'getMe');
  if (!me.ok || !me.result) {
    return res.status(400).json({ ok: false, msg: 'Bot Token មិនត្រឹមត្រូវទេ: ' + (me.description || 'invalid') });
  }
  const botId = String(me.result.id);
  const bot = {
    id: botId,
    token: tk,
    username: '@' + (me.result.username || 'bot'),
    firstName: me.result.first_name || 'SMM Bot',
    brandName: me.result.first_name || 'SMM Store',
    avatarUrl: '',
    ownerId: oid,
    status: 'running',
    broadcast: '',
    smmUrl: db.smmUrl,
    smmKey: db.smmKey,
    khqrKey: db.khqrKey,
    users: new Map(),
    banned: new Map(),
  };
  db.childBots.set(botId, bot);
  startChildBotPolling(bot);
  saveDb();

  res.json({
    ok: true,
    msg: `បងបានបង្កើតជោគជ័យ! ${bot.username} កំពុងដើរហើយ ✅`,
    bot: { id: bot.id, username: bot.username, ownerId: bot.ownerId, status: bot.status, url: getChildBotUrl(bot) },
  });
});

app.post('/api/admin/bots/:id/stop', (req, res) => {
  if (!isMainAdmin((req.body || {}).adminId)) return res.status(403).json({ ok: false, msg: 'Forbidden' });
  stopChildBotPolling(req.params.id);
  saveDb();
  res.json({ ok: true, status: 'stopped' });
});

app.post('/api/admin/bots/:id/restart', (req, res) => {
  if (!isMainAdmin((req.body || {}).adminId)) return res.status(403).json({ ok: false, msg: 'Forbidden' });
  const bot = db.childBots.get(req.params.id);
  if (!bot) return res.status(404).json({ ok: false, msg: 'Bot not found' });
  startChildBotPolling(bot);
  saveDb();
  res.json({ ok: true, status: 'running' });
});

app.post('/api/admin/bots/:id/delete', (req, res) => {
  if (!isMainAdmin((req.body || {}).adminId)) return res.status(403).json({ ok: false, msg: 'Forbidden' });
  stopChildBotPolling(req.params.id);
  db.childBots.delete(req.params.id);
  saveDb();
  res.json({ ok: true, deleted: true });
});

// Admin generic updates (brand, broadcast, services, delete category, ban/unban)
app.post('/api/admin/update', (req, res) => {
  const { adminId, action, payload = {} } = req.body || {};
  if (!isMainAdmin(adminId)) return res.status(403).json({ ok: false, msg: 'Forbidden' });

  if (action === 'brand') db.brandName = payload.brandName || db.brandName;
  if (action === 'broadcast') db.broadcast = String(payload.text || '');
  if (action === 'import_services' && Array.isArray(payload.services)) {
    const existing = new Set(db.services.map((x) => Number(x.id)));
    for (const s of payload.services) {
      if (!existing.has(Number(s.id))) db.services.push(s);
    }
  }
  if (action === 'delete_category' && payload.category) {
    db.services = db.services.filter((s) => s.category !== payload.category);
  }
  if (action === 'clear_services') db.services = [];
  if (action === 'ban' && payload.userId) db.banned.set(String(payload.userId), { id: String(payload.userId), reason: payload.reason || '', date: new Date().toISOString() });
  if (action === 'unban' && payload.userId) db.banned.delete(String(payload.userId));

  saveDb();
  res.json({ ok: true, totalServices: db.services.length });
});

// Serve flat index.html with NO-CACHE so Telegram never shows stale UI
app.use(express.static(__dirname));
app.get('*', (_req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`[VBZzz Game] Running on port ${PORT} (${WEB_APP_URL})`);
  loadDb();
  startMainBotPolling();
});
