// scripts/marketing-report.js — runs in GitHub Actions every Monday morning (Phnom Penh time).
// Weekly marketing report, sent ONLY to the owner's own Telegram chat (never the staff group):
//   1. Gemini looks at the photo of every post staff saved in the Marketing tool last week and tags
//      its style (indoor/outdoor, kid model/flat lay, ...). Each post is tagged once and remembered.
//   2. Each post is linked to its Facebook results (views, reactions, comments, shares, boost spend,
//      from marketingDesk/postStats) and to how many of its items sold in the 7 days after it went up.
//   3. Report: styles/items to REORDER (did well + sold, now out of stock or low),
//      what to POST MORE of next week (format, indoor/outdoor, model, which items) with an example
//      photo made by Gemini, and what to STOP doing.
//   A copy is saved in Firestore (marketing_settings/weeklyReports) and shown in the Marketing tool.
//
// Secrets (GitHub → Settings → Secrets and variables → Actions):
//   FIREBASE_SERVICE_ACCOUNT   already there (same as the post results job)
//   META_TOKEN                 already there (only READ: to get each post's photo)
//   GEMINI_API_KEY             your Gemini key (the free one works for tagging and the report)
//   TELEGRAM_BOT_TOKEN         token of @Goatkids002_bot (AI_TELEGRAM_BOT_TOKEN in functions\.env)
//   TELEGRAM_REPORT_CHAT_ID    YOUR own Telegram id (only you get the report)
// Optional: GEMINI_MODEL, GEMINI_IMAGE_MODEL, REPORT_IMAGES=0 (no example photos), REPORT_DRY=1 (print only)
// Read-only on Meta and on the shop data. It never posts to Facebook.

const admin = require('firebase-admin');

const GRAPH = 'https://graph.facebook.com/' + (process.env.GRAPH_VERSION || 'v23.0');
const GEM = 'https://generativelanguage.googleapis.com/v1beta/';
const META_TOKEN = process.env.META_TOKEN || '';
const GKEY = process.env.GEMINI_API_KEY || '';
const TG_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim().replace(/^AI_TELEGRAM_BOT_TOKEN=/, '').replace(/^["']|["']$/g, '');
const TG_CHAT = String(process.env.TELEGRAM_REPORT_CHAT_ID || '').trim().replace(/^Id:\s*/i, '');
const tgErrors = [];
const DRY = process.env.REPORT_DRY === '1';
const WANT_IMAGES = process.env.REPORT_IMAGES !== '0';
const PAGES = [{ id: '510441822722202', name: 'Goat Kids' }, { id: '1178775641976170', name: 'Goat Kids 271' }, { id: '1274330502433015', name: 'Goat Kids. Kids Clothing' }];
const STORES = [['GOAT-GOAT-KIDS-PH-6012', 'PH'], ['GOAT-GOAT-KIDS-271-0889', '271']]; // 1979 is only the master list
const COL = 'marketingDesk';
const TZ_OFFSET_H = 7, DAY = 864e5;
const LOW_STOCK = Number(process.env.LOW_STOCK || 3);
const MAX_TAGS_PER_RUN = 60, MAX_IMAGES = 2;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dayKeyOf = (d) => new Date(d.getTime() + TZ_OFFSET_H * 3600e3).toISOString().slice(0, 10);
const addDays = (key, n) => { const d = new Date(key + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const nkey = (s) => String(s || '').trim().toLowerCase();
const toMs = (v) => (!v ? 0 : typeof v === 'number' ? v : v.toMillis ? v.toMillis() : v._seconds ? v._seconds * 1000 : v.seconds ? v.seconds * 1000 : Date.parse(v) || 0);
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Same hash as the Marketing page / post results job use for a link.
function linkKey(link) { let h = 0x811c9dc5; const s = String(link || '').trim(); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return 'p' + h.toString(36); }

// ---------- Meta (read only): the photo of a post ----------
const pageTokens = {};
async function graph(path, params = {}, token = META_TOKEN) {
  const url = new URL(GRAPH + '/' + path);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  url.searchParams.set('access_token', token);
  const r = await fetch(url); const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || 'HTTP ' + r.status);
  return j;
}
async function tokenFor(postId) {
  const page = PAGES.find((p) => String(postId).startsWith(p.id + '_'));
  if (!page) return META_TOKEN;
  if (!pageTokens[page.id]) { try { pageTokens[page.id] = (await graph(page.id, { fields: 'access_token' })).access_token || META_TOKEN; } catch (e) { pageTokens[page.id] = META_TOKEN; } }
  return pageTokens[page.id];
}
async function postPicture(postId) {
  if (!postId || !META_TOKEN) return '';
  const tok = await tokenFor(postId);
  try { const j = await graph(postId, { fields: 'full_picture' }, tok); if (j.full_picture) return j.full_picture; } catch (e) {}
  try { const vid = String(postId).split('_').pop(); const j = await graph(vid, { fields: 'picture' }, tok); if (j.picture) return j.picture; } catch (e) {}
  return '';
}

// ---------- Gemini ----------
let textModel = process.env.GEMINI_MODEL || '', imageModel = process.env.GEMINI_IMAGE_MODEL || '';
async function pickModels() {
  // Uses the models your key can really use, so a renamed model doesn't break the report.
  let names = [];
  try {
    const r = await fetch(GEM + 'models?pageSize=200&key=' + encodeURIComponent(GKEY)); const j = await r.json();
    names = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => m.name.replace(/^models\//, ''));
  } catch (e) {}
  const score = (n) => (n.match(/(\d+(?:\.\d+)?)/) ? parseFloat(RegExp.$1) : 0) - (/preview|exp/.test(n) ? 0.01 : 0);
  if (!textModel) {
    const flash = names.filter((n) => /^gemini-[\d.]+-flash$/.test(n)).sort((a, b) => score(b) - score(a));
    textModel = flash[0] || names.filter((n) => /flash/.test(n) && !/image|tts|audio|live|lite/.test(n)).sort((a, b) => score(b) - score(a))[0] || 'gemini-3.8-flash';
  }
  if (!imageModel) imageModel = names.filter((n) => /image/.test(n) && /gemini/.test(n)).sort((a, b) => score(b) - score(a))[0] || '';
  console.log(`Gemini text model: ${textModel} · image model: ${imageModel || '(none available)'}`);
}
async function gemini(model, parts, json, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const r = await fetch(GEM + 'models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(GKEY), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts }], ...(json ? { generationConfig: { responseMimeType: 'application/json', temperature: 0.4 } } : {}) }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j;
    if ((r.status === 429 || r.status >= 500) && i < tries - 1) { await sleep(20000 * (i + 1)); continue; } // free tier speed limit
    throw new Error((j.error && j.error.message) || 'Gemini HTTP ' + r.status);
  }
}
const textOf = (j) => ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || []).map((p) => p.text || '').join('');
function parseJson(t) { t = String(t || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, ''); try { return JSON.parse(t); } catch (e) { const m = t.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : null; } }

async function imagePart(url) {
  const r = await fetch(url); if (!r.ok) throw new Error('photo HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  return { inline_data: { mime_type: (r.headers.get('content-type') || 'image/jpeg').split(';')[0], data: buf.toString('base64') } };
}
const TAG_PROMPT = `You are looking at the photo of a Facebook post from GOAT KIDS, a children's clothing shop in Phnom Penh.
Describe its style. Answer ONLY with JSON:
{"setting":"indoor shop|indoor home|studio|outdoor|other","model":"kid model|several kids|adult with kid|mannequin|flat lay|hanger|no product","shot":"full outfit|close-up detail|group of items|collage","outfit":"short words, e.g. party dress, smart set, casual set, uniform","colours":"main colours","light":"bright|natural|dim","textOnPhoto":true,"style":"one short sentence about the look"}`;
async function tagPost(url) {
  const j = await gemini(textModel, [{ text: TAG_PROMPT }, await imagePart(url)], true);
  return parseJson(textOf(j));
}

// ---------- shop data: stock and sales from PH + 271 ----------
async function loadShop(db, since) {
  const byName = {}, orders = [];
  for (const [sid, nm] of STORES) {
    const ref = db.collection('stores').doc(sid), byId = {};
    const ps = await ref.collection('products').get();
    ps.forEach((d) => {
      const x = d.data(); if (x.active === false) return;
      const sz = x.sizes || [], stock = sz.length ? sz.reduce((t, z) => t + (+z.qty || 0), 0) : (+x.stock || 0);
      const k = nkey(x.name); if (!k) return;
      const o = byName[k] || (byName[k] = { name: x.name, category: x.category || '', price: x.price || 0, stock: 0, by: {}, sizes: new Set(), sold7: 0, sold30: 0, added: 0 });
      o.stock += stock; o.by[nm] = stock; sz.forEach((z) => { if (+z.qty > 0) o.sizes.add(z.name); });
      const ad = toMs(x.addedAt); if (ad && (!o.added || ad < o.added)) o.added = ad;
      byId[sid + '/' + d.id] = o; if (x.id != null) byId[sid + '/' + x.id] = o;
    });
    const seen = new Set();
    const add = (o) => {
      if (!o || seen.has(o.orderId)) return; const t = +o.timestamp || toMs(o.createdAt || o.date);
      if (!t || t < since || /rejected|refunded|cancel/i.test(o.status || '')) return; seen.add(o.orderId || Math.random());
      (o.cart || o.items || []).forEach((it) => {
        const p = byId[sid + '/' + String(it.productId || '')] || byName[nkey(it.name)];
        if (p) orders.push({ t, p, q: +(it.quantity || it.qty || 1) || 1 });
      });
    };
    try { (await ref.collection('orders').where('timestamp', '>=', since).get()).forEach((d) => add(d.data())); } catch (e) { console.warn(`  ${nm} orders: ${e.message}`); }
    try { (await db.collection('archivedOrders').where('storeId', '==', sid).where('timestamp', '>=', since).get()).forEach((d) => add(d.data())); } catch (e) {}
  }
  const now = Date.now();
  orders.forEach((o) => { if (o.t >= now - 30 * DAY) o.p.sold30 += o.q; if (o.t >= now - 7 * DAY) o.p.sold7 += o.q; });
  return { byName, orders };
}
const soldBetween = (orders, p, from, to) => orders.filter((o) => o.p === p && o.t >= from && o.t < to).reduce((t, o) => t + o.q, 0);

// ---------- Telegram (only to TELEGRAM_REPORT_CHAT_ID) ----------
async function tg(method, body, file) {
  if (DRY) { console.log(`[DRY] ${method}`, file ? '(photo)' : '', String(body.text || body.caption || '').slice(0, 3000)); return { ok: true }; }
  let opts;
  if (file) {
    const fd = new FormData(); Object.entries(body).forEach(([k, v]) => fd.append(k, String(v)));
    fd.append('photo', new Blob([file.buf], { type: file.mime }), 'idea.' + (file.mime.split('/')[1] || 'png'));
    opts = { method: 'POST', body: fd };
  } else opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, opts); const j = await r.json().catch(() => ({}));
  if (!j.ok) { console.warn(`  Telegram ${method} FAILED: ${j.description || r.status}`); tgErrors.push(`${method}: ${j.description || r.status}`); }
  return j;
}
async function sendLong(html) {
  const parts = []; let cur = '';
  html.split('\n').forEach((line) => { if ((cur + '\n' + line).length > 3900) { parts.push(cur); cur = line; } else cur = cur ? cur + '\n' + line : line; });
  if (cur) parts.push(cur);
  for (const p of parts) {
    const j = await tg('sendMessage', { chat_id: TG_CHAT, text: p, parse_mode: 'HTML', disable_web_page_preview: true });
    if (!j.ok && /parse|entit/i.test(j.description || '')) { tgErrors.pop(); await tg('sendMessage', { chat_id: TG_CHAT, text: p.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') }); }
  }
}

// ---------- main ----------
(async () => {
  for (const [k, v] of Object.entries({ GEMINI_API_KEY: GKEY, FIREBASE_SERVICE_ACCOUNT: process.env.FIREBASE_SERVICE_ACCOUNT }))
    if (!v) throw new Error(k + ' secret is missing.');
  if (!DRY && (!TG_TOKEN || !TG_CHAT)) throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_REPORT_CHAT_ID secrets are needed.');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore();
  await pickModels();

  const today = dayKeyOf(new Date()), weekStart = addDays(today, -7), now = Date.now();
  // 1. posts staff saved last week (Mon..Sun), with their Facebook results
  const posts = [];
  for (let i = 1; i <= 7; i++) {
    const k = addDays(today, -i), s = await db.collection(COL).doc('day-' + k).get();
    if (s.exists) (s.data().made || []).forEach((m) => { if (m && m.link && !posts.some((p) => p.link === m.link)) posts.push({ day: k, ...m }); });
  }
  const statsDoc = await db.collection(COL).doc('postStats').get();
  const stats = (statsDoc.exists && statsDoc.data().posts) || {};
  console.log(`Posts saved from ${weekStart} to ${addDays(today, -1)}: ${posts.length}`);

  // 2. style tags (cached, each post is read by Gemini only once)
  const tagRef = db.collection('marketing_settings').doc('postStyles');
  const tagDoc = await tagRef.get(), tags = (tagDoc.exists && tagDoc.data().byPost) || {}, newTags = {};
  let tagged = 0, tagErr = '';
  for (const p of posts) {
    const st = stats[linkKey(p.link)] || {}; p.stats = st; p.pid = st.postId || p.postId || '';
    const key = (p.pid || linkKey(p.link)).replace(/[./]/g, '_');
    p.tagKey = key;
    if (tags[key]) { p.tags = tags[key]; continue; }
    if (tagged >= MAX_TAGS_PER_RUN) continue;
    try {
      const pic = await postPicture(p.pid);
      if (!pic) continue;
      p.tags = await tagPost(pic); p.tags.img = pic; newTags[key] = p.tags; tagged++;
      await sleep(6500); // stay under the free Gemini speed limit
    } catch (e) { tagErr = e.message; console.warn(`  tag ${p.link}: ${e.message}`); }
  }
  if (Object.keys(newTags).length) await tagRef.set({ byPost: newTags }, { merge: true });
  console.log(`Style tags: ${tagged} new, ${posts.filter((p) => p.tags).length}/${posts.length} posts have a style.`);

  // 3. link posts to sales (7 days after the post) and build the data for the report
  const shop = await loadShop(db, now - 45 * DAY);
  const postRows = posts.map((p) => {
    const st = p.stats, at = p.at || Date.parse(p.day + 'T12:00:00+07:00');
    const items = String(p.product || '').split(',').map((s) => s.trim()).filter(Boolean);
    const sales = items.map((n) => { const it = shop.byName[nkey(n)]; return it ? { item: it.name, soldAfter: soldBetween(shop.orders, it, at, at + 7 * DAY), soldBefore: soldBetween(shop.orders, it, at - 7 * DAY, at), stockNow: it.stock } : { item: n, notFound: true }; });
    return { day: p.day, type: p.type, page: st.page || '', views: st.views ?? st.reach ?? null, reactions: st.reactions || 0, comments: st.comments || 0, shares: st.shares || 0,
      boostSpend: st.adSpend || 0, style: p.tags ? (({ img, ...t }) => t)(p.tags) : null, items: sales, caption: String(p.caption || '').slice(0, 120) };
  });
  const products = Object.values(shop.byName);
  const reorderCands = products.filter((p) => p.sold30 >= 2 && p.stock <= LOW_STOCK).sort((a, b) => b.sold30 - a.sold30).slice(0, 25)
    .map((p) => ({ item: p.name, category: p.category, sold30: p.sold30, sold7: p.sold7, stockNow: p.stock, sizesLeft: [...p.sizes], featuredInPosts: postRows.filter((r) => r.items.some((i) => i.item === p.name)).length }));
  const goodStock = products.filter((p) => p.stock >= 6 && p.sizes.size >= 2).sort((a, b) => b.sold7 - a.sold7 || b.sold30 - a.sold30).slice(0, 25)
    .map((p) => ({ item: p.name, category: p.category, sold7: p.sold7, sold30: p.sold30, stock: p.stock, sizes: [...p.sizes] }));

  // 4. Gemini writes the report from the real numbers
  const prompt = `You are the marketing analyst for GOAT KIDS, a children's clothing shop in Phnom Penh, Cambodia (Facebook pages "Goat Kids" and "Goat Kids 271"; stores PH and 271).
Week: ${weekStart} to ${addDays(today, -1)}. Below is REAL data. Use only this data, do not invent numbers. If there is too little data, say so.

POSTS LAST WEEK (style = what the photo looks like; views/reactions from Facebook; soldAfter = pieces of that item sold in the 7 days after the post, soldBefore = 7 days before):
${JSON.stringify(postRows)}

ITEMS SELLING WELL BUT NOW OUT OF STOCK OR LOW (stock <= ${LOW_STOCK}):
${JSON.stringify(reorderCands)}

ITEMS WITH GOOD STOCK AND SIZES (can be promoted next week):
${JSON.stringify(goodStock)}

Answer ONLY with JSON in this shape (simple English, short sentences, for a busy shop owner):
{"summary":"3-4 sentences: what worked best last week and why (style, format, setting, model), with numbers",
 "bestStyles":[{"style":"e.g. outdoor video with kid model","why":"numbers that prove it"}],
 "reorder":[{"item":"name","style":"what kind of style to buy more of","why":"sold X in 30 days, Y left, post got Z views"}],
 "postMore":[{"idea":"short title","format":"video|photo|live","setting":"indoor|outdoor","model":"kid model|flat lay|...","items":["names from the good-stock list"],"why":"based on which results","imagePrompt":"English prompt for an example photo of this idea: children's clothing, the setting, the model type, the light, the colours. No text, no logos, no real people's faces close-up."}],
 "stop":[{"what":"what did not work","why":"numbers"}]}
Give at most 5 reorder, 3 postMore, 3 stop, 3 bestStyles.`;
  let rep;
  try { rep = parseJson(textOf(await gemini(textModel, [{ text: prompt }], true))); } catch (e) { rep = null; console.warn('Report: ' + e.message); }
  if (!rep) rep = { summary: 'Gemini could not write the report this week. The numbers are below.', bestStyles: [], postMore: [], stop: [],
    reorder: reorderCands.slice(0, 5).map((r) => ({ item: r.item, style: r.category, why: `sold ${r.sold30} in 30 days, ${r.stockNow} left` })) };

  // 5. example photos for the posting ideas (Gemini image model)
  const images = []; let imgNote = '';
  if (WANT_IMAGES && imageModel) {
    for (const idea of (rep.postMore || []).slice(0, MAX_IMAGES)) {
      if (!idea.imagePrompt) continue;
      try {
        const j = await gemini(imageModel, [{ text: 'Example photo for a children\'s clothing shop Facebook post. ' + idea.imagePrompt }], false, 2);
        const part = ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || []).find((p) => p.inlineData || p.inline_data);
        const d = part && (part.inlineData || part.inline_data);
        if (d) images.push({ idea, buf: Buffer.from(d.data, 'base64'), mime: d.mimeType || d.mime_type || 'image/png' });
        else imgNote = 'Gemini did not return a photo.';
      } catch (e) { imgNote = e.message; console.warn('  example photo: ' + e.message); }
    }
  } else if (WANT_IMAGES) imgNote = 'No Gemini image model is available for this key.';

  // 6. send to the owner only, and save a copy
  const L = (a, f) => (a || []).map(f).join('\n');
  const html = [
    `📊 <b>GOAT KIDS weekly marketing report</b>\n${weekStart} → ${addDays(today, -1)} · ${posts.length} posts`,
    `\n${esc(rep.summary || '')}`,
    rep.bestStyles && rep.bestStyles.length ? `\n🏆 <b>What worked</b>\n${L(rep.bestStyles, (b) => `• <b>${esc(b.style)}</b> — ${esc(b.why)}`)}` : '',
    `\n🛒 <b>Reorder for the next stock order</b>\n${L(rep.reorder, (r, i) => `${i + 1}. <b>${esc(r.item)}</b>${r.style ? ' (' + esc(r.style) + ')' : ''} — ${esc(r.why)}`) || 'Nothing urgent this week.'}`,
    `\n📣 <b>Post more of next week</b>\n${L(rep.postMore, (p, i) => `${i + 1}. <b>${esc(p.idea)}</b> · ${esc(p.format)} · ${esc(p.setting)} · ${esc(p.model)}\n   Items: ${esc((p.items || []).join(', '))}\n   Why: ${esc(p.why)}`) || '—'}`,
    rep.stop && rep.stop.length ? `\n🚫 <b>Stop doing</b>\n${L(rep.stop, (s) => `• ${esc(s.what)} — ${esc(s.why)}`)}` : '',
    posts.length && !posts.some((p) => p.tags) ? `\n⚠️ Could not read the post photos${tagErr ? ': ' + esc(tagErr) : ''}.` : '',
    WANT_IMAGES && !images.length && imgNote ? `\n🖼 Example photos skipped: ${esc(imgNote).slice(0, 200)}` : '',
  ].filter(Boolean).join('\n');
  if (!DRY) {
    const me = await tg('getMe', {});
    console.log(me.ok ? `Telegram bot: @${me.result.username} → sending to chat ${TG_CHAT}` : 'Telegram bot token is not working.');
  }
  await sendLong(html);
  for (const im of images) {
    await tg('sendPhoto', { chat_id: TG_CHAT, caption: `🖼 Example idea: ${im.idea.idea} (${im.idea.format}, ${im.idea.setting}, ${im.idea.model}). Made by Gemini, only to show the idea.`.slice(0, 1024) }, im);
  }
  await db.collection('marketing_settings').doc('weeklyReports').set({ reports: { [today]: {
    week: `${weekStart} → ${addDays(today, -1)}`, posts: posts.length, report: rep, images: images.length, createdAt: Date.now() } } }, { merge: true });
  if (tgErrors.length) throw new Error('Report was made and saved, but Telegram did not deliver it: ' + tgErrors[0] +
    (/chat not found|initiate|blocked|forbidden/i.test(tgErrors[0]) ? ' → Check TELEGRAM_REPORT_CHAT_ID (your Id from @userinfobot) and press Start in the bot.' : /unauthorized|not found/i.test(tgErrors[0]) ? ' → Check TELEGRAM_BOT_TOKEN.' : ''));
  console.log(`Done: report sent${DRY ? ' (dry run)' : ''}, ${images.length} example photo(s).`);
})().catch((e) => { console.error('FAILED: ' + (e.message || e)); process.exit(1); });
