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
// IN-MEMORY STORE + PERSISTENT data.json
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
  users: new Map(),
  banned: new Map(),
  pendingPayments: new Map(),
  childBots: new Map(),
};

const childPollTimers = new Map();
const mainAdminStep = new Map();

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

function serializeMap(m) { return [...m.entries()]; }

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
  } catch (e) { console.error('[DB] Save error:', e.message); }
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
          services: Array.isArray(b.services) ? b.services : [],
          profitPct: Number(b.profitPct || 20),
          welcomeText: b.welcomeText || '',
          khqrKey: b.khqrKey || '', // NEVER leak main site khqrKey into child bot
          users: new Map(Array.isArray(b.users) ? b.users : []),
          banned: new Map(Array.isArray(b.banned) ? b.banned : []),
        };
        db.childBots.set(botObj.id, botObj);
        if (botObj.status === 'running' && botObj.token) startChildBotPolling(botObj);
      }
    }
    console.log(`[DB] Loaded ${db.services.length} services, ${db.users.size} users, ${db.childBots.size} child bots.`);
  } catch (e) { console.error('[DB] Load error:', e.message); }
}

setInterval(saveDb, 15000);
process.on('SIGTERM', () => { saveDb(); process.exit(0); });
process.on('SIGINT', () => { saveDb(); process.exit(0); });

function getOrCreateUser(id, username = '', targetMap = db.users) {
  const uid = String(id || 'guest');
  if (!targetMap.has(uid)) {
    targetMap.set(uid, { id: uid, username, balance: 0, orders: [], deposits: [], apiKey: generateApiKey() });
  }
  const u = targetMap.get(uid);
  if (username) u.username = username;
  if (!u.apiKey) u.apiKey = generateApiKey();
  return u;
}

function generateApiKey() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = 'VBZZ';
  for (let i = 0; i < 51; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function isMainAdmin(id) {
  return Boolean(ADMIN_ID && id && String(id) === ADMIN_ID);
}

function detectPlatform(catName) {
  const s = String(catName || '').toLowerCase();
  if (s.includes('facebook') || s.includes('fb ')) return 'Facebook';
  if (s.includes('tiktok') || s.includes('tik tok')) return 'TikTok';
  if (s.includes('youtube') || s.includes('yt ')) return 'YouTube';
  if (s.includes('instagram') || s.includes('ig ')) return 'Instagram';
  if (s.includes('telegram') || s.includes('tg ')) return 'Telegram';
  return 'Other';
}

// Colored Inline Button helper (Telegram Bot API 2025/2026: style = primary | success | danger)
function btn(text, opts = {}) {
  return { text, ...opts };
}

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

async function registerChildCommands(token) {
  await tgCall(token, 'setMyCommands', {
    commands: [
      { command: 'start', description: '🏠 ចាប់ផ្ដើមប្រើប្រាស់' },
      { command: 'topup', description: '💴 ចុចដើម្បីដាក់ប្រាក់' },
      { command: 'admin', description: '⚙️ ប៊ូតុងអេតមីន' },
    ],
  });
}

async function notifyReceiptChannel(text) {
  if (!db.channelId || !BOT_TOKEN) return;
  await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: db.channelId, text, parse_mode: 'HTML' });
}

function getChildBotUrl(bot) {
  return `${WEB_APP_URL}/?bot=${encodeURIComponent(bot.id)}`;
}

// ==================================================
// KHQR & SMM HELPERS
// ==================================================
async function createKhqrPayment(amount, apiKey, userId, botId = '') {
  const num = Number(amount);
  if (!apiKey) throw new Error('មិនទាន់កំណត់ KHQR API Key (sk_...) ទេ។');
  const r = await fetch('https://khqrpay.site/api/v1/aba/create', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `vbz-${botId || 'main'}-${userId}-${Date.now()}`,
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

async function smmPost(url, key, params) {
  if (!url || !key) throw new Error('សូមកំណត់ SMM URL និង API Key ជាមុនសិន។');
  const r = await fetch(url, { method: 'POST', body: new URLSearchParams({ key, ...params }) });
  return await r.json();
}

// ==================================================
// CHILD BOT MENUS & HANDLERS (Red/Blue/Green buttons)
// ==================================================
function sendChildMainMenu(bot, chatId) {
  const welcome = bot.welcomeText || `✨ សូមស្វាគមន៍មកកាន់ <b>${bot.brandName}</b>!\nជ្រើសរើសមុខងារខាងក្រោម៖`;
  return tgCall(bot.token, 'sendMessage', {
    chat_id: chatId,
    text: welcome,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [btn('🛒 ទិញសេវាកម្ម SMM', { style: 'primary', web_app: { url: getChildBotUrl(bot) } })],
        [
          btn('📦 Orders', { style: 'success', callback_data: 'orders' }),
          btn('💴 Top Up', { style: 'danger', callback_data: 'topup' }),
        ],
      ],
    },
  });
}

function sendChildTopupMenu(bot, chatId) {
  return tgCall(bot.token, 'sendMessage', {
    chat_id: chatId,
    text: '💴 ជ្រើសរើសចំនួនទឹកប្រាក់ Top Up (ABA KHQR) ដើម្បីដាក់លុយចូលវេបសាយ៖',
    reply_markup: {
      inline_keyboard: [
        [
          btn('$1', { style: 'success', callback_data: 'pay_1' }),
          btn('$5', { style: 'primary', callback_data: 'pay_5' }),
          btn('$10', { style: 'danger', callback_data: 'pay_10' }),
        ],
        [btn('🌐 បើកផ្ទាំង Top Up លើ Mini App', { style: 'primary', web_app: { url: getChildBotUrl(bot) } })],
      ],
    },
  });
}

function sendChildAdminMenu(bot, chatId) {
  return tgCall(bot.token, 'sendMessage', {
    chat_id: chatId,
    text: `⚙️ <b>Admin Panel — ${bot.brandName}</b>\n📊 Services: ${(bot.services || []).length} | 📈 Profit: ${bot.profitPct || 0}%`,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          btn('📥 ទាញយក Service', { style: 'success', callback_data: 'adm_fetch_menu' }),
          btn('🗑 លុប Service All', { style: 'danger', callback_data: 'adm_del_menu' }),
        ],
        [
          btn('📈 ដាក់ប្រាក់ចំណេញ', { style: 'primary', callback_data: 'adm_profit' }),
          btn('✏️ កែសារ /start', { style: 'primary', callback_data: 'adm_welcome' }),
        ],
        [
          btn('🔌 ការកំណត់ API SMM', { style: 'primary', callback_data: 'adm_smm_menu' }),
          btn('💳 ការកំណត់ KHQR', { style: 'success', callback_data: 'adm_khqr_menu' }),
        ],
        [
          btn('📊 ស្ថិតិ', { style: 'success', callback_data: 'adm_stats' }),
          btn('👥 អ្នកប្រើប្រាស់', { style: 'primary', callback_data: 'adm_users' }),
        ],
        [btn('📢 ធ្វើសារ Broadcast (Video/Photo/File/GIF/Music)', { style: 'danger', callback_data: 'adm_broadcast' })],
        [
          btn('🏷 ប្ដូរឈ្មោះវេបសាយ', { style: 'primary', callback_data: 'adm_name' }),
          btn('🖼 ប្ដូររូបប្រូហ្វាល់', { style: 'success', callback_data: 'adm_avatar' }),
        ],
        [
          btn('🚫 បេន User', { style: 'danger', callback_data: 'adm_ban' }),
          btn('✅ ដោះបេន User', { style: 'success', callback_data: 'adm_unban' }),
        ],
      ],
    },
  });
}

async function handleChildUpdate(bot, ctrl, upd) {
  if (upd.callback_query) {
    const cq = upd.callback_query;
    const uid = String(cq.from.id);
    const chatId = cq.message.chat.id;
    const data = cq.data || '';
    await tgCall(bot.token, 'answerCallbackQuery', { callback_query_id: cq.id });

    if (bot.banned.has(uid) && uid !== String(bot.ownerId)) {
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '🚫 គណនីរបស់អ្នកត្រូវបានបេន។' });
    }
    const u = getOrCreateUser(uid, cq.from.username ? `@${cq.from.username}` : cq.from.first_name, bot.users);

    if (data === 'orders') {
      const list = u.orders.slice(0, 5).map((o) => `• ${o.id} — $${Number(o.amount).toFixed(2)} (${o.status})`).join('\n') || 'មិនទាន់មាន Order ទេ។';
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `📦 <b>Orders របស់អ្នក</b>\n${list}`, parse_mode: 'HTML' });
    }
    if (data === 'topup') return sendChildTopupMenu(bot, chatId);
    if (data.startsWith('pay_')) {
      const amt = Number(data.replace('pay_', ''));
      try {
        const res = await createKhqrPayment(amt, bot.khqrKey, uid, bot.id);
        if (res.qr_image) {
          return tgCall(bot.token, 'sendPhoto', {
            chat_id: chatId,
            photo: res.qr_image,
            caption: `💳 <b>KHQR $${amt.toFixed(2)}</b>\nPayment ID: <code>${res.id}</code>\nCheckout: ${res.checkout_url || ''}`,
            parse_mode: 'HTML',
          });
        }
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `💳 Checkout: ${res.checkout_url || res.msg || 'Error'}` });
      } catch (e) {
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `⚠️ ${e.message}` });
      }
    }

    // Tenant Admin ONLY
    if (uid !== String(bot.ownerId)) return;

    if (data === 'adm_back') return sendChildAdminMenu(bot, chatId);
    if (data === 'adm_stats') {
      const totalOrders = [...bot.users.values()].reduce((s, x) => s + x.orders.length, 0);
      return tgCall(bot.token, 'sendMessage', {
        chat_id: chatId,
        text: `📊 <b>ស្ថិតិ (${bot.brandName})</b>\n👥 Users: ${bot.users.size}\n🚫 Banned: ${bot.banned.size}\n📦 Orders: ${totalOrders}\n🛒 Services: ${(bot.services || []).length}`,
        parse_mode: 'HTML',
      });
    }
    if (data === 'adm_users') {
      const preview = [...bot.users.values()].slice(0, 15).map((x) => `• ${x.username || x.id} (<code>${x.id}</code>)`).join('\n') || 'គ្មាន User ទេ';
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `👥 <b>Users (${bot.users.size})</b>\n${preview}`, parse_mode: 'HTML' });
    }

    // Platform Service Import Menu
    if (data === 'adm_fetch_menu') {
      return tgCall(bot.token, 'sendMessage', {
        chat_id: chatId,
        text: '📥 <b>ជ្រើសរើស Platform ដើម្បីទាញយក Service ទាំងអស់ចូល Mini App របស់អ្នក៖</b>',
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [
              btn('Facebook', { style: 'primary', callback_data: 'fetch_Facebook' }),
              btn('Instagram', { style: 'danger', callback_data: 'fetch_Instagram' }),
            ],
            [
              btn('YouTube', { style: 'danger', callback_data: 'fetch_YouTube' }),
              btn('TikTok', { style: 'primary', callback_data: 'fetch_TikTok' }),
            ],
            [
              btn('Telegram', { style: 'primary', callback_data: 'fetch_Telegram' }),
              btn('➕ បង្កើត Category ផ្សេង', { style: 'success', callback_data: 'adm_custom_cat' }),
            ],
            [btn('⬅️ ត្រឡប់ក្រោយ', { style: 'danger', callback_data: 'adm_back' })],
          ],
        },
      });
    }

    if (data.startsWith('fetch_')) {
      const plat = data.replace('fetch_', '');
      try {
        const list = await smmPost(bot.smmUrl, bot.smmKey, { action: 'services' });
        if (!Array.isArray(list)) return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '⚠️ API response មិនត្រឹមត្រូវ។' });
        const markup = 1 + (Number(bot.profitPct || 0) / 100);
        const imported = list
          .filter((s) => detectPlatform(s.category || '') === plat)
          .map((s) => ({
            id: Number(s.service || s.id),
            platform: plat,
            category: s.category || plat,
            name: s.name,
            rate: Number((Number(s.rate || 0) * markup).toFixed(4)),
            min: Number(s.min || 10),
            max: Number(s.max || 10000),
            refill: s.refill ? '— Available' : '— Not available',
          }));
        const existing = new Set((bot.services || []).map((x) => Number(x.id)));
        const added = imported.filter((x) => !existing.has(x.id));
        bot.services = [...(bot.services || []), ...added];
        saveDb();
        return tgCall(bot.token, 'sendMessage', {
          chat_id: chatId,
          text: `✅ បានទាញយក <b>${plat}</b> ចំនួន <b>+${added.length}</b> Services ចូល Mini App របស់អ្នករួចរាល់! (សរុប: ${bot.services.length})`,
          parse_mode: 'HTML',
        });
      } catch (e) {
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `⚠️ ${e.message}` });
      }
    }

    // Delete Service Menu (choose category or delete all)
    if (data === 'adm_del_menu') {
      const cats = [...new Set((bot.services || []).map((s) => s.category || 'Other'))];
      if (!cats.length) return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: 'មិនទាន់មាន Service ដើម្បីលុបទេ។' });
      const rows = cats.slice(0, 12).map((c, idx) => [btn(`🗑 ${c.slice(0, 32)}`, { style: 'danger', callback_data: `delcat_${idx}` })]);
      rows.push([btn('🔥 លុប Service ទាំងអស់ (ALL)', { style: 'danger', callback_data: 'delcat_ALL' })]);
      rows.push([btn('⬅️ ត្រឡប់ក្រោយ', { style: 'primary', callback_data: 'adm_back' })]);
      ctrl.catListCache = cats;
      return tgCall(bot.token, 'sendMessage', {
        chat_id: chatId,
        text: '🗑 <b>ជ្រើសរើស Category ដែលចង់លុប៖</b>',
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: rows },
      });
    }
    if (data.startsWith('delcat_')) {
      const key = data.replace('delcat_', '');
      if (key === 'ALL') {
        bot.services = [];
        saveDb();
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '✅ បានលុប Service ទាំងអស់រួចរាល់!' });
      }
      const cat = (ctrl.catListCache || [])[Number(key)];
      if (cat) {
        const before = (bot.services || []).length;
        bot.services = (bot.services || []).filter((s) => (s.category || 'Other') !== cat);
        saveDb();
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `✅ បានលុប "${cat}" (${before - bot.services.length} Services)!` });
      }
    }

    // SMM API Sub-menu
    if (data === 'adm_smm_menu') {
      return tgCall(bot.token, 'sendMessage', {
        chat_id: chatId,
        text: `🔌 <b>ការកំណត់ API SMM</b>\nURL: <code>${bot.smmUrl || 'Not set'}</code>`,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [
              btn('🌐 កំណត់ URL WEB', { style: 'primary', callback_data: 'adm_smm_url' }),
              btn('🔑 កំណត់ API Key', { style: 'success', callback_data: 'adm_smm_key' }),
            ],
            [btn('💰 ឆែកលុយ API', { style: 'success', callback_data: 'adm_smm_bal' })],
            [btn('⬅️ ត្រឡប់ក្រោយ', { style: 'danger', callback_data: 'adm_back' })],
          ],
        },
      });
    }
    if (data === 'adm_smm_bal') {
      try {
        const bal = await smmPost(bot.smmUrl, bot.smmKey, { action: 'balance' });
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `💰 <b>លុយក្នុង API SMM:</b>\n<code>${JSON.stringify(bal)}</code>`, parse_mode: 'HTML' });
      } catch (e) {
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `⚠️ ${e.message}` });
      }
    }

    // KHQR Sub-menu (NO main owner key leaked!)
    if (data === 'adm_khqr_menu') {
      return tgCall(bot.token, 'sendMessage', {
        chat_id: chatId,
        text: `💳 <b>ការកំណត់ KHQR (ផ្ទាល់ខ្លួន)</b>\nStatus: ${bot.khqrKey ? '✅ Configured' : '❌ Not set'}`,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [btn('🔑 ប្ដូរ API Key KHQR', { style: 'primary', callback_data: 'adm_khqr_key' })],
            [btn('🧾 ប្រវត្តិការទូទាត់ថ្មីៗ', { style: 'success', callback_data: 'adm_khqr_hist' })],
            [btn('⬅️ ត្រឡប់ក្រោយ', { style: 'danger', callback_data: 'adm_back' })],
          ],
        },
      });
    }
    if (data === 'adm_khqr_hist') {
      if (!bot.khqrKey) return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '⚠️ សូមដាក់ API Key KHQR របស់អ្នកជាមុនសិន។' });
      try {
        const r = await fetch('https://khqrpay.site/api/v1/payments', { headers: { Authorization: `Bearer ${bot.khqrKey}` } });
        const d = await r.json();
        const items = Array.isArray(d.payments || d.data || d) ? (d.payments || d.data || d).slice(0, 8) : [];
        const txt = items.map((p) => `• <code>${p.id || ''}</code> — $${p.amount || 0} (${p.status || ''})`).join('\n') || 'មិនទាន់មានប្រវត្តិទូទាត់ទេ។';
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `🧾 <b>ប្រវត្តិការទូទាត់ថ្មីៗ</b>\n${txt}`, parse_mode: 'HTML' });
      } catch (e) {
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `⚠️ ${e.message}` });
      }
    }

    const prompts = {
      adm_profit: '📈 បញ្ចូលភាគរយប្រាក់ចំណេញ (ឧ. 20 ឬ 30)៖',
      adm_welcome: '✏️ សរសេរសារស្វាគមន៍ថ្មីសម្រាប់ /start៖',
      adm_smm_url: '🌐 ផ្ញើ URL WEB របស់ Provider SMM (ឧ. https://example.com/api/v2)៖',
      adm_smm_key: '🔑 ផ្ញើ API Key របស់ Provider SMM៖',
      adm_khqr_key: '💳 ផ្ញើ khqrpay.site API Key (sk_...) ផ្ទាល់ខ្លួនរបស់អ្នក៖',
      adm_custom_cat: '➕ សរសេរឈ្មោះ Category ផ្សេងដែលចង់បង្កើត៖',
      adm_name: '🏷 សរសេរឈ្មោះ Mini App ថ្មីរបស់អ្នក៖',
      adm_avatar: '🖼 ផ្ញើរូបភាព (Photo) ឬ Link រូបភាព (https://...) សម្រាប់ Avatar៖',
      adm_broadcast: '📢 ផ្ញើសារ Broadcast (Text, Photo, Video, File, GIF, Music)៖',
      adm_ban: '🚫 ផ្ញើ Telegram User ID ដែលចង់បេន៖',
      adm_unban: '✅ ផ្ញើ Telegram User ID ដែលចង់ដោះបេន៖',
    };
    if (prompts[data]) {
      ctrl.adminStep.set(uid, data);
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: prompts[data] });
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
  if (text === '/topup') {
    ctrl.adminStep.delete(uid);
    return sendChildTopupMenu(bot, chatId);
  }
  if (text === '/admin' && uid === String(bot.ownerId)) {
    ctrl.adminStep.delete(uid);
    return sendChildAdminMenu(bot, chatId);
  }

  if (uid === String(bot.ownerId) && ctrl.adminStep.has(uid)) {
    const step = ctrl.adminStep.get(uid);
    ctrl.adminStep.delete(uid);

    if (step === 'adm_profit') {
      bot.profitPct = Math.max(0, Number(text) || 0); saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `✅ កំណត់ប្រាក់ចំណេញ ${bot.profitPct}% រួចរាល់!` });
    }
    if (step === 'adm_welcome' && text) {
      bot.welcomeText = text; saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '✅ កែសារ /start រួចរាល់!' });
    }
    if (step === 'adm_smm_url' && text) {
      bot.smmUrl = text; saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '✅ រក្សាទុក SMM URL រួចរាល់!' });
    }
    if (step === 'adm_smm_key' && text) {
      bot.smmKey = text; saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '✅ រក្សាទុក SMM API Key រួចរាល់!' });
    }
    if (step === 'adm_khqr_key' && text) {
      bot.khqrKey = text; saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '✅ រក្សាទុក API Key KHQR របស់អ្នករួចរាល់!' });
    }
    if (step === 'adm_custom_cat' && text) {
      bot.services = bot.services || [];
      bot.services.push({ id: Date.now() % 900000, platform: 'Other', category: text, name: `${text} Service`, rate: 1.0, min: 10, max: 10000, refill: '—' });
      saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `✅ បង្កើត Category "${text}" រួចរាល់!` });
    }
    if (step === 'adm_name' && text) {
      bot.brandName = text.slice(0, 60); saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `✅ ប្ដូរឈ្មោះ Mini App ទៅជា "${bot.brandName}" រួចរាល់!` });
    }
    if (step === 'adm_avatar') {
      if (msg.photo && msg.photo.length) {
        const fileId = msg.photo[msg.photo.length - 1].file_id;
        const gf = await tgCall(bot.token, 'getFile', { file_id: fileId });
        if (gf.ok && gf.result && gf.result.file_path) {
          bot.avatarUrl = `https://api.telegram.org/file/bot${bot.token}/${gf.result.file_path}`;
          saveDb();
          return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '✅ បានប្ដូររូបប្រូហ្វាល់ពីរូបភាពរួចរាល់!' });
        }
      } else if (text.startsWith('http')) {
        bot.avatarUrl = text; saveDb();
        return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '✅ បានប្ដូររូបប្រូហ្វាល់ពី Link រួចរាល់!' });
      }
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: '⚠️ សូមផ្ញើរូបភាព (Photo) ឬ Link https://...' });
    }
    if (step === 'adm_ban' && text) {
      bot.banned.set(text, { id: text, reason: 'Banned', date: new Date().toISOString() }); saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `🚫 បានបេន ID: ${text}` });
    }
    if (step === 'adm_unban' && text) {
      bot.banned.delete(text); saveDb();
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `✅ បានដោះបេន ID: ${text}` });
    }
    if (step === 'adm_broadcast') {
      let sent = 0;
      for (const targetUid of bot.users.keys()) {
        const res = await tgCall(bot.token, 'copyMessage', { chat_id: targetUid, from_chat_id: chatId, message_id: msg.message_id });
        if (res.ok) sent++;
      }
      if (msg.text || msg.caption) bot.broadcast = msg.text || msg.caption;
      return tgCall(bot.token, 'sendMessage', { chat_id: chatId, text: `📢 ផ្ញើ Broadcast រួចរាល់ទៅ ${sent} នាក់!` });
    }
  }
}

function startChildBotPolling(bot) {
  stopChildBotPolling(bot.id);
  const ctrl = { running: true, offset: 0, adminStep: new Map(), catListCache: [] };
  childPollTimers.set(bot.id, ctrl);
  bot.status = 'running';

  (async () => {
    await tgCall(bot.token, 'deleteWebhook', { drop_pending_updates: false });
    await registerChildCommands(bot.token);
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
      } catch (e) {}
      if (ctrl.running) setTimeout(tick, 1000);
    };
    tick();
  })();
}

function stopChildBotPolling(botId) {
  const ctrl = childPollTimers.get(botId);
  if (ctrl) { ctrl.running = false; childPollTimers.delete(botId); }
  const bot = db.childBots.get(botId);
  if (bot) bot.status = 'stopped';
}

// ==================================================
// MAIN BOT (Account, Orders, Top Up, API Key, Setting + Hidden Owner My Bot / Create Bot)
// ==================================================
function sendMainBotMenu(chatId, uid) {
  const rows = [
    [btn('🚀 បើក Mini App (VBZzz Game)', { style: 'primary', web_app: { url: WEB_APP_URL } })],
    [
      btn('👤 Account', { style: 'primary', callback_data: 'm_account' }),
      btn('📦 Orders', { style: 'success', callback_data: 'm_orders' }),
    ],
    [
      btn('💴 Top Up', { style: 'danger', callback_data: 'm_topup' }),
      btn('🔑 API Key', { style: 'success', callback_data: 'm_apikey' }),
    ],
    [btn('⚙️ Setting', { style: 'primary', callback_data: 'm_setting' })],
  ];
  // Strictly hidden from regular users!
  if (isMainAdmin(uid)) {
    rows.push([
      btn('🤖 My Bot', { style: 'success', callback_data: 'm_mybots' }),
      btn('➕ បង្កើត Bot', { style: 'danger', callback_data: 'm_createbot' }),
    ]);
  }
  return tgCall(BOT_TOKEN, 'sendMessage', {
    chat_id: chatId,
    text: `✨ សូមស្វាគមន៍មកកាន់ <b>${db.brandName}</b>!\nជ្រើសរើសមុខងារខាងក្រោម៖`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: rows },
  });
}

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

          if (upd.callback_query) {
            const cq = upd.callback_query;
            const uid = String(cq.from.id);
            const chatId = cq.message.chat.id;
            const d = cq.data || '';
            await tgCall(BOT_TOKEN, 'answerCallbackQuery', { callback_query_id: cq.id });
            const u = getOrCreateUser(uid, cq.from.username ? `@${cq.from.username}` : cq.from.first_name);

            if (d === 'm_account') {
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: `👤 <b>Account</b>\nID: <code>${u.id}</code>\nBalance: <b>$${u.balance.toFixed(2)}</b>\nOrders: ${u.orders.length}`, parse_mode: 'HTML' });
            } else if (d === 'm_orders') {
              const txt = u.orders.slice(0, 5).map((o) => `• ${o.id} — $${Number(o.amount).toFixed(2)}`).join('\n') || 'មិនទាន់មាន Order ទេ។';
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: `📦 <b>Orders</b>\n${txt}`, parse_mode: 'HTML' });
            } else if (d === 'm_topup') {
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: '💴 ចុចបើកផ្ទាំង Top Up ដើម្បីដាក់ប្រាក់តាម KHQR៖', reply_markup: { inline_keyboard: [[btn('💴 Top Up Now', { style: 'success', web_app: { url: WEB_APP_URL } })]] } });
            } else if (d === 'm_apikey') {
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: `🔑 <b>API Key</b>\nURL: <code>${WEB_APP_URL}/api/v2</code>\nKey: <code>${u.apiKey}</code>`, parse_mode: 'HTML' });
            } else if (d === 'm_setting') {
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: '⚙️ ការកំណត់គណនី៖ ប្រើផ្ទាំង Account ក្នុង Mini App។', reply_markup: { inline_keyboard: [[btn('🌐 Open Setting', { style: 'primary', web_app: { url: WEB_APP_URL } })]] } });
            } else if (d === 'm_mybots' && isMainAdmin(uid)) {
              const bots = [...db.childBots.values()];
              if (!bots.length) {
                await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: 'មិនទាន់មាន Bot កូនទេ។' });
              } else {
                const rows = bots.map((b) => [
                  btn(`${b.status === 'running' ? '🟢' : '🔴'} ${b.username}`, { style: 'primary', callback_data: `mb_view_${b.id}` }),
                ]);
                await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: '🤖 <b>My Bot (ជ្រើសរើសដើម្បីគ្រប់គ្រង)៖</b>', parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } });
              }
            } else if (d.startsWith('mb_view_') && isMainAdmin(uid)) {
              const bot = db.childBots.get(d.replace('mb_view_', ''));
              if (bot) {
                await tgCall(BOT_TOKEN, 'sendMessage', {
                  chat_id: chatId,
                  text: `🤖 <b>${bot.username}</b>\nOwner ID: <code>${bot.ownerId}</code>\nStatus: ${bot.status}\nUsers: ${bot.users.size}`,
                  parse_mode: 'HTML',
                  reply_markup: {
                    inline_keyboard: [[
                      btn('⏸ បញ្ឈប់', { style: 'danger', callback_data: `mb_stop_${bot.id}` }),
                      btn('▶️ ចាប់ផ្ដើម', { style: 'success', callback_data: `mb_start_${bot.id}` }),
                      btn('🗑 លុប', { style: 'danger', callback_data: `mb_del_${bot.id}` }),
                    ]],
                  },
                });
              }
            } else if (d.startsWith('mb_stop_') && isMainAdmin(uid)) {
              stopChildBotPolling(d.replace('mb_stop_', '')); saveDb();
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: '⏸ បានបញ្ឈប់ Bot!' });
            } else if (d.startsWith('mb_start_') && isMainAdmin(uid)) {
              const bot = db.childBots.get(d.replace('mb_start_', ''));
              if (bot) { startChildBotPolling(bot); saveDb(); }
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: '▶️ Bot ចាប់ផ្ដើមរត់ឡើងវិញហើយ!' });
            } else if (d.startsWith('mb_del_') && isMainAdmin(uid)) {
              const bid = d.replace('mb_del_', '');
              stopChildBotPolling(bid); db.childBots.delete(bid); saveDb();
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: '🗑 បានលុប Bot រួចរាល់!' });
            } else if (d === 'm_createbot' && isMainAdmin(uid)) {
              mainAdminStep.set(uid, 'create_bot');
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text: '➕ ផ្ញើ <b>Bot Token</b> និង <b>Owner ID</b> តាមទម្រង់:\n<code>TOKEN | OWNER_ID</code>', parse_mode: 'HTML' });
            }
            continue;
          }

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
          if (isMainAdmin(uid) && mainAdminStep.get(uid) === 'create_bot' && text.includes('|')) {
            mainAdminStep.delete(uid);
            const [tk, oid] = text.split('|').map((x) => x.trim());
            const me = await tgCall(tk, 'getMe');
            if (!me.ok || !me.result) {
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: msg.chat.id, text: '⚠️ Bot Token មិនត្រឹមត្រូវទេ!' });
            } else {
              const botId = String(me.result.id);
              const bot = {
                id: botId, token: tk, username: '@' + (me.result.username || 'bot'), firstName: me.result.first_name || 'SMM Bot',
                brandName: me.result.first_name || 'SMM Store', avatarUrl: '', ownerId: oid, status: 'running',
                broadcast: '', welcomeText: '', profitPct: 20, smmUrl: '', smmKey: '', khqrKey: '', services: [], users: new Map(), banned: new Map(),
              };
              db.childBots.set(botId, bot);
              startChildBotPolling(bot);
              saveDb();
              await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: msg.chat.id, text: `✅ បងបានបង្កើតជោគជ័យ! <b>${bot.username}</b> កំពុងដើរហើយ!\n(Auto-registered /start, /topup, /admin)`, parse_mode: 'HTML' });
            }
            continue;
          }
          if (text.startsWith('/start') || text === '/app') await sendMainBotMenu(msg.chat.id, uid);
          else if (text === '/id') await tgCall(BOT_TOKEN, 'sendMessage', { chat_id: msg.chat.id, text: `🆔 ID: <code>${uid}</code>`, parse_mode: 'HTML' });
        }
      }
    } catch (e) {}
    setTimeout(loop, 1200);
  };
  loop();
}

// ==================================================
// EXPRESS API ENDPOINTS
// ==================================================
app.get('/health', (_req, res) => res.json({ ok: true, service: 'vbzzz-game', child_bots: db.childBots.size }));

app.get('/api/config', (req, res) => {
  const uid = String(req.query.user_id || '');
  const botId = String(req.query.bot || '');
  const child = botId ? db.childBots.get(botId) : null;

  if (child) {
    const u = uid ? getOrCreateUser(uid, '', child.users) : { balance: 0, orders: [], deposits: [] };
    return res.json({
      ok: true,
      isTenant: true,
      botId: child.id,
      brandName: child.brandName,
      avatarUrl: child.avatarUrl || '',
      siteUrl: getChildBotUrl(child),
      isAdmin: false,
      hideApiKey: true, // Hide API Key button inside cloned child Mini App!
      isBanned: uid ? child.banned.has(uid) : false,
      broadcast: child.broadcast || '',
      services: child.services || [],
      khqrReady: Boolean(child.khqrKey), // Strictly renter's own KHQR key!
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
    isAdmin: isMainAdmin(uid),
    hideApiKey: false,
    isBanned: uid ? db.banned.has(uid) : false,
    broadcast: db.broadcast,
    services: db.services,
    khqrReady: Boolean(db.khqrKey),
    smmReady: Boolean(db.smmUrl && db.smmKey),
    user: u,
  });
});

app.post('/api/khqr/create', async (req, res) => {
  try {
    const { amount, userId = 'guest', botId = '' } = req.body || {};
    const num = Number(amount);
    if (!Number.isFinite(num) || num < 0.01 || num > 10000) {
      return res.status(400).json({ ok: false, code: 1, error: 'invalid_amount', msg: 'Amount must be between 0.01 and 10000.' });
    }
    const child = botId ? db.childBots.get(botId) : null;
    const key = child ? child.khqrKey : db.khqrKey; // NEVER fallback child bot to owner key!
    if (!key) return res.status(400).json({ ok: false, code: 1, error: 'missing_khqr_key', msg: 'មិនទាន់កំណត់ API Key KHQR ទេ។' });
    const data = await createKhqrPayment(num, key, userId, botId);
    res.json(data);
  } catch (e) { res.status(500).json({ ok: false, msg: e.message }); }
});

app.get('/api/khqr/check', async (req, res) => {
  try {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, msg: 'Payment ID required' });
    const pending = db.pendingPayments.get(id);
    const child = pending && pending.botId ? db.childBots.get(pending.botId) : null;
    const key = child ? child.khqrKey : db.khqrKey;
    if (!key) return res.status(400).json({ ok: false, msg: 'API Key KHQR missing' });

    const r = await fetch(`https://khqrpay.site/api/v1/payment?id=${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${key}` } });
    const data = await r.json();
    const st = String(data.status || (data.payment && data.payment.status) || '').toLowerCase();
    if (st === 'paid' && pending && !pending.credited) {
      pending.credited = true;
      const u = getOrCreateUser(pending.userId, '', child ? child.users : db.users);
      u.balance = Number((u.balance + pending.amount).toFixed(4));
      u.deposits.unshift({ ref: id, amount: pending.amount, date: new Date().toISOString() });
      saveDb();
      if (!child) notifyReceiptChannel(`💰 <b>Deposit Paid</b>\nUser: <code>${u.id}</code>\nAmount: <b>$${pending.amount.toFixed(2)}</b>\nRef: <code>${id}</code>`);
      data.credited = true;
      data.new_balance = u.balance;
    }
    res.status(r.status).json(data);
  } catch (e) { res.status(500).json({ ok: false, msg: e.message }); }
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
      saveDb();
    }
  }
  res.json({ ok: true });
});

app.get('/api/smm/balance', async (_req, res) => {
  try { res.json(await smmPost(db.smmUrl, db.smmKey, { action: 'balance' })); } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

app.get('/api/smm/services', async (_req, res) => {
  try { res.json(await smmPost(db.smmUrl, db.smmKey, { action: 'services' })); } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

// Admin Child Bot endpoints
app.get('/api/admin/bots', (req, res) => {
  if (!isMainAdmin(req.query.adminId)) return res.status(403).json({ ok: false, msg: 'Forbidden' });
  const list = [...db.childBots.values()].map((b) => ({
    id: b.id, username: b.username, brandName: b.brandName, ownerId: b.ownerId, status: b.status, users: b.users.size, url: getChildBotUrl(b),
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
  if (!me.ok || !me.result) return res.status(400).json({ ok: false, msg: 'Bot Token មិនត្រឹមត្រូវទេ!' });
  const botId = String(me.result.id);
  const bot = {
    id: botId, token: tk, username: '@' + (me.result.username || 'bot'), firstName: me.result.first_name || 'SMM Bot',
    brandName: me.result.first_name || 'SMM Store', avatarUrl: '', ownerId: oid, status: 'running',
    broadcast: '', welcomeText: '', profitPct: 20, smmUrl: '', smmKey: '', khqrKey: '', services: [], users: new Map(), banned: new Map(),
  };
  db.childBots.set(botId, bot);
  startChildBotPolling(bot);
  saveDb();
  res.json({ ok: true, msg: `បងបានបង្កើតជោគជ័យ! ${bot.username} កំពុងដើរហើយ ✅`, bot: { id: bot.id, username: bot.username, ownerId: bot.ownerId, status: bot.status, url: getChildBotUrl(bot) } });
});

app.post('/api/admin/bots/:id/stop', (req, res) => {
  if (!isMainAdmin((req.body || {}).adminId)) return res.status(403).json({ ok: false });
  stopChildBotPolling(req.params.id); saveDb();
  res.json({ ok: true, status: 'stopped' });
});

app.post('/api/admin/bots/:id/restart', (req, res) => {
  if (!isMainAdmin((req.body || {}).adminId)) return res.status(403).json({ ok: false });
  const bot = db.childBots.get(req.params.id);
  if (!bot) return res.status(404).json({ ok: false });
  startChildBotPolling(bot); saveDb();
  res.json({ ok: true, status: 'running' });
});

app.post('/api/admin/bots/:id/delete', (req, res) => {
  if (!isMainAdmin((req.body || {}).adminId)) return res.status(403).json({ ok: false });
  stopChildBotPolling(req.params.id); db.childBots.delete(req.params.id); saveDb();
  res.json({ ok: true, deleted: true });
});

app.post('/api/admin/update', (req, res) => {
  const { adminId, action, payload = {} } = req.body || {};
  if (!isMainAdmin(adminId)) return res.status(403).json({ ok: false, msg: 'Forbidden' });
  if (action === 'brand') db.brandName = payload.brandName || db.brandName;
  if (action === 'broadcast') db.broadcast = String(payload.text || '');
  if (action === 'import_services' && Array.isArray(payload.services)) {
    const existing = new Set(db.services.map((x) => Number(x.id)));
    for (const s of payload.services) if (!existing.has(Number(s.id))) db.services.push(s);
  }
  if (action === 'delete_category' && payload.category) db.services = db.services.filter((s) => s.category !== payload.category);
  if (action === 'clear_services') db.services = [];
  if (action === 'ban' && payload.userId) db.banned.set(String(payload.userId), { id: String(payload.userId), reason: payload.reason || '', date: new Date().toISOString() });
  if (action === 'unban' && payload.userId) db.banned.delete(String(payload.userId));
  saveDb();
  res.json({ ok: true, totalServices: db.services.length });
});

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
