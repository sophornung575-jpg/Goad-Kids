// scripts/stock-robot.js — Goat Kids stock robot. Runs in GitHub Actions every night after closing.
//   1. Reads the stock of every store (closing snapshot) and saves it in Firestore: stockRobot/{storeId}_{date}
//   2. Compares it with the previous closing snapshot plus everything recorded since then:
//        expected = previous closing - sold + refunded + transfers in - transfers out + received / edited by hand
//   3. Checks the drawer cash too (scripts/cash-robot.js). If that cannot run, the stock report is still sent.
//   4. Sends the owner ONE Telegram report. The top says if stock and cash have a problem; the calculation follows.
// It only READS orders, products and transfers. It never changes stock.
//
// Secrets (already used by the weekly marketing report): FIREBASE_SERVICE_ACCOUNT, TELEGRAM_BOT_TOKEN,
//   TELEGRAM_REPORT_CHAT_ID, and GEMINI_API_KEY (optional: writes the short summary; the numbers never come from AI).
//   OPS_KEY (cash check only): the setup password of the job list bot.
// Optional: ROBOT_DRY=1 (print only, save and send nothing), GEMINI_MODEL

const STORES = [
  { id: 'GOAT-GOAT-KIDS-271-0889', name: 'Goat Kids 271' },
  { id: 'GOAT-GOAT-KIDS-PH-6012', name: 'Goat Kids PH' },
  { id: 'GOAT-1979', name: 'Main Store', main: true },
];
const DAY = 864e5, LOOKBACK = 2 * DAY, KEEP_DAYS = 60, COUNT_ITEMS = 5, MAX_LINES = 12;
const DRY = process.env.ROBOT_DRY === '1';

const num = (v) => Number(v) || 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sign = (n) => (n > 0 ? '+' : '') + n;
const pcs = (n) => n + (Math.abs(n) === 1 ? ' pc' : ' pcs');
// The working day in Phnom Penh. Until 4 a.m. still counts as the day before, because GitHub can start late.
const workDay = (ms) => new Date(ms + 3 * 36e5).toISOString().slice(0, 10);
const ppTime = (ms) => new Date(ms + 7 * 36e5).toISOString().slice(0, 16).replace('T', ' ');

// ---- same size names as the store app ("90cm", "90码" and "90" are one size) ----
function monthsToCm(m) { for (const [a, b] of [[3, 59], [6, 66], [9, 73], [18, 80], [24, 90], [36, 100], [48, 110], [72, 120], [96, 130], [120, 140], [144, 150]]) if (m <= a) return b; return 160; }
function normSize(name) {
  const t = String(name == null ? '' : name).trim(); let c;
  const U = '(Y|YRS?|YEARS?|M|MOS?|MONTHS?|岁|个月|月)';
  const mon = (n, u) => (/^(Y|岁)/i.test(u) ? n * 12 : n);
  if ((c = t.match(/^(\d{2,3})\s*(?:cm|码)/i)) || (c = t.match(/^(\d{2,3})\s*[\/(（]/))) { const n = +c[1]; if (n >= 50 && n <= 180) return String(n); }
  if ((c = t.match(new RegExp('^(\\d{1,2})\\s*' + U + '?\\s*[-~–至到\\/]\\s*(\\d{1,2})\\s*' + U + '$', 'i')))) return String(monthsToCm(mon(+c[3], c[4])));
  if ((c = t.match(new RegExp('^(\\d{1,2})\\s*' + U + '$', 'i')))) return String(monthsToCm(mon(+c[1], c[2])));
  return t.toLowerCase();
}
const nameKey = (s) => String(s || '').toLowerCase().replace(/[\s_\-]+/g, ' ').trim();
const isDeleted = (d) => d.active === false || (!!d.deletedAt && !String(d.name || '').trim());

// ---- reading ----
async function readStock(db, sid) {
  const out = {}, warn = [];
  (await db.collection('stores').doc(sid).collection('products').get()).forEach((d) => {
    const p = d.data() || {}; if (isDeleted(p)) return;
    const s = {}; let sum = 0;
    if (Array.isArray(p.sizes) && p.sizes.length) {
      p.sizes.forEach((z) => { const k = normSize(z.name); s[k] = (s[k] || 0) + num(z.qty); sum += num(z.qty); if (num(z.qty) < 0) warn.push(`${p.name} (${z.name}) shows ${num(z.qty)}`); });
      if (num(p.stock) !== sum) warn.push(`${p.name}: total says ${num(p.stock)} but its sizes add up to ${sum}`);
    } else { s[''] = num(p.stock); if (num(p.stock) < 0) warn.push(`${p.name} shows ${num(p.stock)}`); }
    out[d.id] = { n: String(p.name || d.id), s };
  });
  return { stock: out, warn };
}
const list = async (q) => { const a = []; (await q.get()).forEach((d) => a.push(Object.assign({}, d.data(), { _id: d.id }))); return a; };

async function readEvents(db, since) {
  const ev = { orders: {}, refunds: {}, adjust: {} };
  const arch = await list(db.collection('archivedOrders').where('confirmedTimestamp', '>=', since));
  for (const st of STORES) {
    const base = db.collection('stores').doc(st.id), byId = {};
    const live = await list(base.collection('orders').where('confirmedTimestamp', '>=', since));
    // An order can be in the live list and in the archive: count it once, using the copy with the newest refund.
    live.concat(arch.filter((o) => (o.storeId || 'GOAT-1979') === st.id)).forEach((o) => {
      if (!['confirmed', 'partial_refund', 'refunded'].includes(o.status)) return;
      if (!byId[o._id] || num(o.refundAmount) > num(byId[o._id].refundAmount)) byId[o._id] = o;
    });
    ev.orders[st.id] = Object.values(byId);
    ev.refunds[st.id] = await list(base.collection('refunds').where('refundTimestamp', '>=', since));
    ev.adjust[st.id] = await list(base.collection('stockAdjustments').where('timestamp', '>=', since));
  }
  ev.transfers = (await list(db.collection('transfers').where('approvedAt', '>=', since))).filter((t) => t.status === 'approved');
  ev.waiting = await list(db.collection('transfers').where('status', '==', 'pending'));
  ev.logs = await list(db.collection('activityLogs').where('timestamp', '>=', since));
  return ev;
}

// ---- comparing one store ----
function compareStore(st, prev, cur, ev) {
  const seen = prev.seen ? new Set(prev.seen) : null;
  // With our own snapshot we know exactly which records it already contained, so a sale that
  // reached the server late (phone was offline) is still counted once, on the next night.
  const isNew = (id, ts) => (seen ? !seen.has(id) && ts >= prev.at - LOOKBACK : ts > prev.at);
  const names = {};
  [prev.stock, cur.stock].forEach((m) => Object.keys(m).forEach((id) => { names[nameKey(m[id].n)] = id; })); // today's item wins
  const pick = (pid, name) => (cur.stock[pid] || prev.stock[pid] ? pid : names[nameKey(name)] || pid);
  const rows = {};
  const row = (pid, name, size) => {
    pid = pick(pid, name);
    const p = cur.stock[pid] || prev.stock[pid];
    let z = normSize(size === 'One Size' ? '' : size);
    if (p && Object.keys(p.s).length === 1 && '' in p.s) z = '';
    else if (p && !z && 'one size' in p.s) z = 'one size';
    const k = pid + '|' + z;
    return rows[k] || (rows[k] = { pid, name: p ? p.n : name || pid, size: z, open: 0, sold: 0, refund: 0, tin: 0, tout: 0, adj: 0, close: 0 });
  };
  [['open', prev.stock], ['close', cur.stock]].forEach(([f, m]) => Object.keys(m).forEach((id) => Object.keys(m[id].s).forEach((z) => { row(id, m[id].n, z)[f] += m[id].s[z]; })));

  const refunds = ev.refunds[st.id].filter((r) => isNew('R' + r._id, num(r.refundTimestamp)));
  const orders = ev.orders[st.id].filter((o) => isNew('O' + o._id, num(o.confirmedTimestamp)));
  const back = {}; // refunded pieces are taken out of the order's cart, so add them back to get what was really sold
  refunds.forEach((r) => (r.cart || []).forEach((it) => { row(it.productId, it.name, it.size).refund += num(it.quantity); (back[r.orderId] = back[r.orderId] || []).push(it); }));
  let sold = 0;
  orders.forEach((o) => (o.cart || []).concat(back[o.orderId || o._id] || []).forEach((it) => { row(it.productId, it.name, it.size).sold += num(it.quantity); sold += num(it.quantity); }));
  let tin = 0, tout = 0;
  ev.transfers.filter((t) => isNew('T' + t._id, num(t.approvedAt))).forEach((t) => {
    if (t.fromStoreId === st.id) { row(t.sourceProductId || t.productId, t.productName, t.size).tout += num(t.qty); tout += num(t.qty); }
    if (t.toStoreId === st.id) { row(t.destProductId || '', t.productName, t.size).tin += num(t.qty); tin += num(t.qty); }
  });
  let received = 0; const hand = [], rest = {};
  ev.adjust[st.id].filter((a) => isNew('A' + a._id, num(a.timestamp))).forEach((a) => {
    let d = 0;
    (a.sizeDeltas || []).forEach((x) => { row(a.productId, a.productName, x.size).adj += num(x.delta); d += num(x.delta); });
    const left = num(a.totalDelta) - d; // no sizes, or a whole size was deleted
    if (left) { const pid = pick(a.productId, a.productName); rest[pid] = (rest[pid] || 0) + left; }
    if (a.user === 'restock-tool') received += num(a.totalDelta);
    else if (num(a.totalDelta) || (a.sizeDeltas || []).length) hand.push({ name: a.productName, by: num(a.totalDelta), why: a.reason || '' });
  });
  Object.values(rows).forEach((r) => { r.expected = r.open - r.sold + r.refund + r.tin - r.tout + r.adj; r.diff = r.close - r.expected; });
  Object.keys(rest).forEach((pid) => {
    const mine = Object.values(rows).filter((r) => r.pid === pid && r.diff);
    mine.forEach((r) => { const use = Math.sign(r.diff) === Math.sign(rest[pid]) ? Math.sign(r.diff) * Math.min(Math.abs(r.diff), Math.abs(rest[pid])) : 0; r.adj += use; r.expected += use; r.diff -= use; rest[pid] -= use; });
  });

  const added = {}, removed = {}, bad = [];
  Object.values(rows).forEach((r) => {
    if (!r.diff) return;
    if (!prev.stock[r.pid] && cur.stock[r.pid] && r.diff > 0) { added[r.name] = (added[r.name] || 0) + r.diff; return; }
    if (prev.stock[r.pid] && !cur.stock[r.pid]) { removed[r.name] = (removed[r.name] || 0) - r.diff; return; }
    // Best explanation we can prove from the records
    const logs = ev.logs.filter((l) => num(l.timestamp) > prev.at - 36e5 && ['Branch Stock Adjusted', 'Manual Stock Correction', 'Manual Stock Fix', 'Bulk Stock Fix', 'Edit Product'].includes(l.action) &&
      (nameKey(l.details).includes(nameKey(r.name) + ' ') || nameKey(l.details).includes(nameKey(r.name) + ':') || String(l.details || '').includes(r.pid)) &&
      (l.action !== 'Branch Stock Adjusted' || String(l.details).includes('@ ' + st.name) || !String(l.details).includes('@')));
    if (logs.length) r.why = `"${logs[logs.length - 1].action}" was used on it: ${String(logs[logs.length - 1].details).slice(0, 90)}`;
    else if (r.sold && r.diff === r.sold) r.why = `sold ${r.sold}, but the stock did not go down`;
    else if (r.tin && r.diff === r.tin) r.why = 'the transfer was added twice';
    else if (r.tin && r.diff === -r.tin) r.why = 'the transfer was approved, but the pieces were not added';
    else if (r.tout && r.diff === r.tout) r.why = 'the transfer left, but the stock did not go down';
    else if (r.refund && r.diff === -r.refund) r.why = 'refunded, but the pieces did not go back into stock';
    else if (r.refund && r.diff === r.refund) r.why = 'the refund put the pieces back twice';
    else r.why = r.diff < 0 ? 'stock went down with no sale or transfer recorded' : 'stock went up with nothing received or refunded';
    bad.push(r);
  });
  bad.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff) || a.name.localeCompare(b.name));
  const total = (m) => Object.values(m).reduce((a, p) => a + Object.values(p.s).reduce((x, y) => x + y, 0), 0);
  return { st, open: total(prev.stock), close: total(cur.stock), orders: orders.length, sold, refund: refunds.reduce((a, r) => a + (r.cart || []).reduce((x, i) => x + num(i.quantity), 0), 0),
    tin, tout, received, hand, added, removed, bad, warn: cur.warn, rows: Object.values(rows) };
}

// Items to count by hand: wrong ones first, then today's sellers, then a few that change every day so all get counted in time.
function countList(res, day) {
  const seed = Math.floor(Date.parse(day) / DAY), pickd = [], got = new Set();
  const add = (r) => { const k = r.pid; if (pickd.length < COUNT_ITEMS && !got.has(k)) { got.add(k); pickd.push(k); } };
  res.bad.forEach(add);
  const half = Math.max(pickd.length, COUNT_ITEMS - 2);
  res.rows.filter((r) => r.sold && r.close > 0).sort((a, b) => b.sold - a.sold).forEach((r) => { if (pickd.length < half) add(r); });
  const all = [...new Set(res.rows.filter((r) => r.close > 0).map((r) => r.pid))].sort();
  for (let i = 0; i < all.length && pickd.length < COUNT_ITEMS; i++) add({ pid: all[(seed * 2 + i) % all.length] });
  return pickd.map((pid) => {
    const rs = res.rows.filter((r) => r.pid === pid);
    return { name: rs[0].name, sizes: rs.filter((r) => r.close || r.diff).sort((a, b) => a.size.localeCompare(b.size, undefined, { numeric: true })).map((r) => ({ size: r.size, qty: r.close })) };
  });
}

// ---- Gemini writes the short summary only. If it fails, the report is still sent. ----
async function aiSummary(results, fetchFn) {
  const key = process.env.GEMINI_API_KEY; if (!key || !results.some((r) => r.bad.length)) return '';
  const G = 'https://generativelanguage.googleapis.com/v1beta/';
  try {
    let model = process.env.GEMINI_MODEL;
    if (!model) {
      const j = await (await fetchFn(G + 'models?pageSize=200&key=' + encodeURIComponent(key))).json();
      const ver = (n) => parseFloat((n.match(/[\d.]+/) || ['0'])[0]);
      model = (j.models || []).map((m) => m.name.replace('models/', '')).filter((n) => /^gemini-[\d.]+-flash$/.test(n)).sort((a, b) => ver(b) - ver(a))[0] || 'gemini-3.8-flash';
    }
    const data = results.map((r) => ({ store: r.st.name, mismatches: r.bad.slice(0, 20).map((b) => ({ item: b.name, size: b.size, shouldBe: b.expected, appShows: b.close, reason: b.why })) }));
    const prompt = 'You check stock for the owner of a kids clothing shop. From this data, write at most 3 short sentences in simple English: is there a pattern (same store, same item, same reason), and what to check first. '
      + 'Use only facts in the data. Do not accuse anyone. Do not invent numbers. Plain text only.\n' + JSON.stringify(data);
    const r = await fetchFn(G + 'models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }) });
    const j = await r.json(); if (!r.ok) throw new Error((j.error && j.error.message) || 'HTTP ' + r.status);
    return ((((j.candidates || [])[0] || {}).content || {}).parts || []).map((p) => p.text || '').join('').trim().slice(0, 600);
  } catch (e) { console.warn('AI summary skipped: ' + e.message); return ''; }
}

// Drawer cash of 271 and PH. A problem here must never stop the stock report.
async function cashCheck(db, now, fetchFn, day) {
  try { return { parts: await require('./cash-robot.js').check(db, { now, day, fetch: fetchFn }) }; }
  catch (e) { const m = e.code === 'MODULE_NOT_FOUND' ? 'cash-robot.js is not in the scripts folder' : e.message; console.warn('Cash check skipped: ' + m); return { error: m }; }
}

// A table that stays straight in Telegram: fixed-width letters, at most 30 wide so it does not wrap on a phone.
// rows: [label, [cells]] or '-' for a line. Only plain letters and numbers inside (emoji and Khmer break the columns).
function table(heads, rows, w) {
  const line = (l, c) => l.padEnd(30 - w * heads.length) + c.map((x) => String(x).padStart(w)).join('');
  return '<pre>' + [line('', heads)].concat(rows.map((r) => (r === '-' ? '-'.repeat(30) : line(r[0], r[1])))).map(esc).join('\n') + '</pre>';
}
const fold = (lines) => (lines.length ? { fold: lines } : null); // small details: closed in Telegram, tap to open

// Returns blocks. Each block is sent whole, so a table is never cut in two.
function buildReport(day, results, firsts, waiting, ai, now, cash) {
  const B = [], badN = results.reduce((a, r) => a + r.bad.length, 0), short = (st) => (st.main ? 'Main' : st.name.replace('Goat Kids ', ''));
  const top = [`📋 <b>GOAT KIDS daily check</b> · ${day}`];
  if (results.length) top.push(badN ? `📦 Stock: ❗ <b>PROBLEM, ${badN} size${badN === 1 ? '' : 's'} do${badN === 1 ? 'es' : ''} not match</b>` : '📦 Stock: ✅ <b>No problem</b>');
  if (cash.error) top.push(`💵 Cash: ⚠️ <b>Not checked</b>, ${esc(cash.error)}`);
  else {
    const off = cash.parts.filter((p) => p.state !== 'ok'), isBad = off.some((p) => p.state === 'bad');
    top.push(`💵 Cash: ${!off.length ? '✅ <b>Same as the app</b>' : (isBad ? '❗ <b>DIFFERENT</b>, ' : '⚠️ <b>Not complete</b>, ') + off.map((p) => `${esc(p.short)}: ${esc(p.verdict)}`).join('; ')}`);
  }
  B.push(top.join('\n'));

  if (!cash.error) {
    const P = cash.parts, f = (k) => P.map((p) => (p.t[k] == null ? '-' : p.t[k].toFixed(2))), has = (k) => P.some((p) => p.t[k]);
    const plus = (k) => P.map((p) => (p.t[k] == null ? '-' : (p.t[k] > 0 ? '+' : '') + p.t[k].toFixed(2)));
    // 1) what staff counted  2) what the app recorded  3) same or different
    const rows = [['Open', f('open')], ['Close', f('count')], ['Increase', plus('up')], '-', ['App: cash', f('sales')]];
    if (has('back')) rows.push(['- Refunds', f('back')]); if (has('add')) rows.push(['+ Cash in', f('add')]); if (has('out')) rows.push(['- Cash out', f('out')]);
    rows.push(['App total', plus('appUp')], '-', ['Different', plus('diff')], ['Result', P.map((p) => p.t.result)], '-', ['QR sales', f('qr')], ['Delivery $', f('cod')]);
    B.push('💵 <b>CASH ($)</b>\n' + table(P.map((p) => p.short), rows, 9));
    P.forEach((p) => { if (p.notes.length) B.push(`<b>${esc(p.name)}</b>\n` + p.notes.join('\n')); });
  }

  if (results.length) {
    results.forEach((r) => { // the calculation, so the owner sees the comparison even when everything matches
      r.should = r.close - r.bad.reduce((a, b) => a + b.diff, 0);
      r.other = r.should - (r.open - r.sold + r.refund + r.received + r.tin - r.tout);
    });
    const f = (k) => results.map((r) => r[k]), has = (k) => results.some((r) => r[k]);
    const rows = [['Last check', f('open')], ['- Sold', f('sold')]];
    if (has('refund')) rows.push(['+ Refunded', f('refund')]); if (has('received')) rows.push(['+ Received', f('received')]);
    if (has('tin')) rows.push(['+ Moved in', f('tin')]); if (has('tout')) rows.push(['- Moved out', f('tout')]); if (has('other')) rows.push(['By hand', results.map((r) => sign(r.other))]);
    rows.push('-', ['Should be', f('should')], ['App shows', f('close')], ['Result', results.map((r) => (r.bad.length ? 'WRONG' : 'OK'))]);
    B.push('📦 <b>STOCK (pcs)</b>\n' + table(results.map((r) => short(r.st)), rows, 6));
    results.forEach((r) => {
      if (!r.bad.length) return;
      B.push(`❗ <b>${esc(r.st.name)}</b>\n` + r.bad.slice(0, MAX_LINES).map((b) => `▫️ <b>${esc(b.name)}</b>${b.size ? ' size ' + esc(b.size) : ''}: should be ${b.expected}, app shows ${b.close} (${sign(b.diff)})\n    ${esc(b.why)}`).join('\n') + (r.bad.length > MAX_LINES ? `\n…and ${r.bad.length - MAX_LINES} more` : ''));
    });
  }
  if (ai) B.push('🤖 ' + esc(ai));
  firsts.forEach((x) => B.push(`🏪 <b>${esc(x.name)}</b>: first closing count saved (${pcs(x.total)}). Checking starts tomorrow night.`));

  const todo = [], old = waiting.filter((t) => now - num(t.requestedAt) > DAY);
  if (old.length) todo.push(`🚚 ${old.length} transfer line${old.length === 1 ? '' : 's'} waiting for approval more than 1 day (${pcs(old.reduce((a, t) => a + num(t.qty), 0))})`);
  results.forEach((r) => { if (r.st.main && r.close > 0) todo.push(`➡️ ${pcs(r.close)} still in Main Store, not transferred yet`); });
  if (todo.length) B.push(todo.join('\n'));

  const more = [];
  results.forEach((r) => {
    const L = [];
    if (r.prevNote) L.push(esc(r.prevNote));
    r.hand.slice(0, 6).forEach((h) => L.push(`✏️ Changed by hand: ${esc(h.name)} ${sign(h.by)}${h.why ? ' (' + esc(String(h.why).slice(0, 60)) + ')' : ''}`));
    if (r.hand.length > 6) L.push(`✏️ …and ${r.hand.length - 6} more changed by hand`);
    const obj = (o, icon, word) => { const k = Object.keys(o); if (k.length) L.push(`${icon} ${word}: ${k.slice(0, 5).map((n) => esc(n) + ' (' + o[n] + ')').join(', ')}${k.length > 5 ? ' +' + (k.length - 5) + ' more' : ''}`); };
    obj(r.added, '🆕', 'New items added by hand'); obj(r.removed, '🗑', 'Items deleted, pieces lost from stock');
    r.warn.slice(0, 5).forEach((w) => L.push('⚠️ ' + esc(w)));
    if (L.length) more.push(`<b>${esc(r.st.name)}</b>`, ...L);
  });
  if (more.length) B.push(fold(['✏️ <b>Changes by hand and warnings</b>', ...more]));
  const counts = results.filter((r) => !r.st.main).map((r) => ({ name: r.st.name, items: countList(r, day) })).filter((c) => c.items.length);
  if (counts.length) {
    const L = ['🔢 <b>Count these by hand tomorrow morning</b>'];
    counts.forEach((c) => { L.push(`<b>${esc(c.name)}</b>`); c.items.forEach((i) => L.push(`▫️ ${esc(i.name)}: ${i.sizes.map((z) => (z.size ? esc(z.size) + ' = ' : '') + z.qty).join(', ')}`)); });
    B.push(fold(L));
  }
  return B;
}
// Packs the blocks into Telegram messages (limit 4096 letters)
function pack(blocks) {
  const out = []; let cur = '';
  const put = (t) => { if (cur && cur.length + t.length + 2 > 3800) { out.push(cur); cur = t; } else cur = cur ? cur + '\n\n' + t : t; };
  blocks.forEach((b) => {
    const lines = b.fold || b.split('\n'), wrap = (l) => (b.fold ? `<blockquote expandable>${l.join('\n')}</blockquote>` : l.join('\n'));
    let part = []; lines.forEach((l) => { if (part.length && part.join('\n').length + l.length > 3600) { put(wrap(part)); part = []; } part.push(l); });
    put(wrap(part));
  });
  if (cur) out.push(cur);
  return out;
}

async function sendTelegram(parts, fetchFn) {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim().replace(/^AI_TELEGRAM_BOT_TOKEN=/, '').replace(/^["']|["']$/g, '');
  const chat = String(process.env.TELEGRAM_REPORT_CHAT_ID || '').trim().replace(/^Id:\s*/i, '');
  if (!token || !chat) throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_REPORT_CHAT_ID secrets are needed.');
  for (const text of parts) {
    const r = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true }) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error('Telegram did not deliver the report: ' + (j.description || r.status) + '. Check TELEGRAM_REPORT_CHAT_ID, and press Start in the bot.');
  }
}

async function run(db, opt) {
  opt = opt || {}; const fetchFn = opt.fetch || fetch, clock = opt.now || Date.now, wait = opt.wait == null ? 20000 : opt.wait;
  // The late backup timer of GitHub: until 10 a.m. it still means the evening before, and it stays quiet if that report was sent.
  const day = opt.backup ? new Date(clock() - 3 * 36e5).toISOString().slice(0, 10) : workDay(clock());
  const snaps = db.collection('stockRobot'), prev = {};
  if (opt.backup && (await snaps.doc('sent_' + day).get()).exists) { console.log(`Report of ${day} was already sent. Nothing to do.`); return { skipped: true }; }
  for (const st of STORES) {
    // Last closing snapshot from an earlier day (running twice in one day still compares with yesterday)
    for (let i = 1; i <= 14 && !prev[st.id]; i++) {
      const d = new Date(Date.parse(day) - i * DAY).toISOString().slice(0, 10), s = await snaps.doc(st.id + '_' + d).get();
      if (s.exists) { const x = s.data(); prev[st.id] = { stock: JSON.parse(x.stock), seen: JSON.parse(x.seen), at: x.at, note: i > 1 ? `Compared with ${d} (no check in between)` : '' }; }
    }
    // First night: nothing to compare yet. The closing count is saved and checking starts the next night.
  }
  // Read stock, then the records, then stock again. If someone sold in between, wait and read again.
  let cur, ev, stable = false;
  const since = Math.min(clock(), ...Object.values(prev).map((p) => p.at)) - LOOKBACK;
  for (let t = 0; t < 4 && !stable; t++) {
    if (t) await sleep(wait);
    const a = {}, b = {};
    for (const st of STORES) a[st.id] = await readStock(db, st.id);
    ev = await readEvents(db, since);
    for (const st of STORES) b[st.id] = await readStock(db, st.id);
    stable = JSON.stringify(a) === JSON.stringify(b); cur = b;
  }
  const at = clock(), results = [], firsts = [];
  STORES.forEach((st) => {
    const total = Object.values(cur[st.id].stock).reduce((a, p) => a + Object.values(p.s).reduce((x, y) => x + y, 0), 0);
    if (!prev[st.id]) { firsts.push({ name: st.name, total }); return; }
    const r = compareStore(st, prev[st.id], cur[st.id], ev); r.prevNote = prev[st.id].note; results.push(r);
  });
  const cash = await cashCheck(db, at, fetchFn, day);
  const blocks = buildReport(day, results, firsts, ev.waiting, await aiSummary(results, fetchFn), at, cash);
  if (!stable) blocks.push('⚠️ Stock was still changing during the check (sales going on), so a small difference may be normal.');
  const parts = pack(blocks), html = parts.join('\n\n');
  if (opt.dry) { console.log(html); return { html, results }; }
  for (const st of STORES) {
    const seen = [].concat(ev.orders[st.id].map((o) => 'O' + o._id), ev.refunds[st.id].map((r) => 'R' + r._id), ev.adjust[st.id].map((a) => 'A' + a._id), ev.transfers.map((t) => 'T' + t._id));
    await snaps.doc(st.id + '_' + day).set({ storeId: st.id, date: day, at, stock: JSON.stringify(cur[st.id].stock), seen: JSON.stringify(seen), mismatches: ((results.find((r) => r.st.id === st.id) || {}).bad || []).slice(0, 100).map((b) => ({ productId: b.pid, name: b.name, size: b.size, expected: b.expected, actual: b.close, why: b.why })) });
    const gone = new Date(Date.parse(day) - KEEP_DAYS * DAY).toISOString().slice(0, 10);
    await snaps.doc(st.id + '_' + gone).delete().catch(() => {});
  }
  await sendTelegram(parts, fetchFn);
  await snaps.doc('sent_' + day).set({ date: day, at }).catch(() => {});
  await snaps.doc('sent_' + new Date(Date.parse(day) - KEEP_DAYS * DAY).toISOString().slice(0, 10)).delete().catch(() => {});
  console.log(`Done: ${day}, ${results.reduce((a, r) => a + r.bad.length, 0)} mismatch(es), report sent.`);
  return { html, results };
}

module.exports = { run, normSize, workDay };
if (require.main === module) (async () => {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new Error('FIREBASE_SERVICE_ACCOUNT secret is missing.');
  const admin = require('firebase-admin');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  await run(admin.firestore(), { dry: DRY, backup: process.env.GITHUB_EVENT_NAME === 'schedule' });
})().catch((e) => { console.error('FAILED: ' + (e.message || e)); process.exit(1); });
