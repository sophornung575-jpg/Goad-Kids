// scripts/cash-robot.js — Goat Kids cash check. stock-robot.js uses it every night and puts the result in the same report.
// Staff type the drawer cash at opening and closing in their Telegram job list (GoatKidsOps bot).
//   should be = opening + cash sales in the shop - cash refunds + cash added - cash taken out
// The report goes only to the owner's Telegram. It never changes any order.
// QR + Cash orders (paymentMethod "split"): only the cash part is drawer money, the rest is QR. Same rule as the store app.
// Only Pickup orders are drawer money. Cash from delivery orders is collected by the delivery company, so it is listed
// apart; when that money goes into the drawer staff type it as "cash added".
// Secrets: FIREBASE_SERVICE_ACCOUNT, OPS_KEY = the setup password of the job list bot (SETUP_KEY in Cloudflare).
// Setting: RIEL_PER_USD (4000)

const OPS_URL = process.env.OPS_URL || 'https://goatkids-ops.sophornung575.workers.dev';
const STORES = [{ id: 'GOAT-GOAT-KIDS-271-0889', name: 'Goat Kids 271', list: 'floor271' }, { id: 'GOAT-GOAT-KIDS-PH-6012', name: 'Goat Kids PH', list: 'floorPH' }];
const DAY = 864e5, RATE = Number(process.env.RIEL_PER_USD) || 4000, OK_DIFF = 0.5; // up to $0.50 is small-change rounding
const num = (v) => Number(v) || 0;
const r2 = (n) => Math.round(n * 100) / 100;
const $ = (n) => (r2(n) < 0 ? '-' : '') + '$' + Math.abs(r2(n)).toFixed(2);
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const workDay = (ms) => new Date(ms + 3 * 36e5).toISOString().slice(0, 10); // until 4 a.m. still counts as the day before
const hhmm = (ms) => new Date(ms + 7 * 36e5).toISOString().slice(11, 16);
const money = (c, u = 'usd', k = 'khr') => num(c[u]) + num(c[k]) / RATE;
const shown = (c, u = 'usd', k = 'khr') => $(num(c[u])) + (num(c[k]) ? ` + ៛${num(c[k]).toLocaleString('en-US')}` : '');
const list = async (q) => { const a = []; (await q.get()).forEach((d) => a.push(Object.assign({}, d.data(), { _id: d.id }))); return a; };
const isShop = (o) => (o.shippingMethod || 'Pickup') === 'Pickup';
const sum = (a) => a.reduce((x, y) => x + y.amt, 0);

// How much of an amount was cash and how much was QR
function split(method, cashAmount, total) {
  if (method === 'qr') return { cash: 0, qr: total };
  if (method === 'split') { const c = Math.min(total, Math.max(0, num(cashAmount))); return { cash: r2(c), qr: r2(total - c) }; }
  return { cash: total, qr: 0 };
}
function refundSplit(r) { // newer refunds say how the money went back; older ones follow the order
  const o = r.originalOrder || {};
  return split(r.refundMethod || o.paymentMethod, r.refundMethod ? r.refundCash : o.cashAmount, num(r.refundAmount));
}

function salesBetween(orders, refunds, from, to) {
  const first = {}; // the order's total before its first refund = the money really received
  refunds.forEach((r) => { if (r.originalOrder && (!first[r.orderId] || num(r.refundTimestamp) < num(first[r.orderId].refundTimestamp))) first[r.orderId] = r; });
  const out = { cash: [], qr: [], delivery: [], back: 0, backN: 0, backDelivery: 0 };
  orders.forEach((o) => {
    const t = num(o.confirmedTimestamp); if (t <= from || t > to) return;
    const id = o.orderId || o._id, f = first[id];
    const p = split(o.paymentMethod, o.cashAmount, f ? num(f.originalOrder.total) : num(o.total) + (o.status === 'confirmed' ? 0 : num(o.refundAmount)));
    if (p.cash) (isShop(o) ? out.cash : out.delivery).push({ id, amt: p.cash });
    if (p.qr && isShop(o)) out.qr.push({ id, amt: p.qr });
  });
  refunds.forEach((r) => {
    const t = num(r.refundTimestamp), c = refundSplit(r).cash; if (t <= from || t > to || !c) return;
    if (isShop(r.originalOrder || {})) { out.back += c; out.backN++; } else out.backDelivery += c;
  });
  out.cashSum = sum(out.cash); out.qrSum = sum(out.qr); out.delSum = sum(out.delivery);
  return out;
}

function checkStore(st, today, prev, orders, refunds) {
  const L = [], o = today && today.open, c = today && today.close; let state = 'ok', verdict = 'correct';
  if (prev && prev.close && o) { // drawer overnight
    const s = salesBetween(orders, refunds, num(prev.close.at), num(o.at)), should = money(prev.close) + s.cashSum - s.back, d = r2(money(o) - should);
    if (Math.abs(d) > OK_DIFF) { state = 'bad'; verdict = 'overnight difference'; L.push(`❗ Overnight: ${esc(prev.date)} closed with ${$(money(prev.close))}${s.cashSum - s.back ? `, then ${$(s.cashSum - s.back)} cash sales` : ''}, but opening is ${$(money(o))} (<b>${d > 0 ? '+' : ''}${$(d)}</b>)`); }
  }
  if (!o || !c) {
    const miss = [!o && 'opening cash', !c && 'closing cash'].filter(Boolean).join(' and ');
    if (state === 'ok') { state = 'missing'; verdict = `staff did not type the ${miss}`; }
    L.push(`⚠️ Not typed by staff: <b>${miss}</b>`);
    if (o) L.push(`Opening ${hhmm(o.at)}: ${shown(o)}`); if (c) L.push(`Closing ${hhmm(c.at)}: ${shown(c)}`);
  } else if (num(c.at) <= num(o.at)) {
    if (state === 'ok') { state = 'missing'; verdict = 'closing was saved before opening'; }
    L.push('⚠️ Closing was saved before opening, so the day cannot be checked.');
  } else {
    const s = salesBetween(orders, refunds, num(o.at), num(c.at)), out = money(c, 'outUsd', 'outKhr'), add = money(c, 'inUsd', 'inKhr');
    const should = r2(money(o) + s.cashSum - s.back + add - out), diff = r2(money(c) - should);
    L.push(`Opening ${hhmm(o.at)}: ${shown(o)}`);
    L.push(`+ Cash sales in shop: ${$(s.cashSum)} (${s.cash.length} order${s.cash.length === 1 ? '' : 's'})`);
    if (s.back) L.push(`- Cash refunds: ${$(s.back)} (${s.backN})`);
    if (add) L.push(`+ Cash in: ${shown(c, 'inUsd', 'inKhr')}`);
    if (out) L.push(`- Cash out: ${shown(c, 'outUsd', 'outKhr')}`);
    L.push(`Should be: <b>${$(should)}</b>`, `Staff counted ${hhmm(c.at)}: <b>${$(money(c))}</b>${num(c.khr) ? ` (${shown(c)})` : ''}`);
    if (Math.abs(diff) <= OK_DIFF) L.push(`✅ Cash is correct${diff ? ` (${diff > 0 ? '+' : ''}${$(diff)} rounding)` : ''}`);
    else {
      const w = `${diff < 0 ? 'SHORT' : 'OVER'} ${$(Math.abs(diff))}`;
      state = 'bad'; verdict = w; L.push(`❗ <b>${w}</b>`);
      // One order with exactly this amount is the most common reason: saved with the wrong payment type
      (diff < 0 ? s.cash : s.qr).filter((x) => Math.abs(x.amt - Math.abs(diff)) < 0.01).slice(0, 2)
        .forEach((x) => L.push(`    Check ${esc(x.id)}: ${$(x.amt)} saved as ${diff < 0 ? 'Cash, maybe the customer paid by QR' : 'QR, maybe the customer paid cash'}`));
    }
    L.push(`<i>QR in shop: ${$(s.qrSum)} (${s.qr.length}) · Cash on delivery: ${$(s.delSum)} (${s.delivery.length}), not in the drawer</i>`);
    if (s.backDelivery) L.push(`<i>Cash refunds of delivery orders: ${$(s.backDelivery)}, not counted here</i>`);
  }
  [['Opening', o], ['Closing', c]].forEach(([n, x]) => { if (x && x.note) L.push(`📝 ${n}: ${esc(x.note)}`); });
  ['open', 'close'].forEach((k) => {
    const h = ((today && today.history) || []).filter((x) => x.kind === k);
    if (h.length > 1) L.push(`✏️ ${k === 'open' ? 'Opening' : 'Closing'} was saved ${h.length} times: ${h.slice(-4).map((x) => `${hhmm(x.savedAt)} ${$(money(x))}`).join(' → ')}`);
  });
  return { state, name: st.name, verdict, text: `🏪 <b>${esc(st.name)}</b>\n` + L.join('\n') };
}

async function readCounts(fetchFn) {
  const key = String(process.env.OPS_KEY || '').trim();
  if (!key) throw new Error('the OPS_KEY secret is missing on GitHub');
  const r = await fetchFn(OPS_URL + '/cash', { method: 'POST', headers: { 'x-ops-key': key } });
  const j = await r.json().catch(() => ({}));
  if (r.status === 403) throw new Error('OPS_KEY is not the same as SETUP_KEY in Cloudflare');
  if (!j.days) throw new Error('the job list bot has no cash count yet (the new ops-worker.js is not deployed)');
  return j.days;
}

async function check(db, opt) {
  const now = opt.now || Date.now(), day = workDay(now), parts = [], counts = await readCounts(opt.fetch || fetch);
  for (const st of STORES) {
    const base = db.collection('stores').doc(st.id), get = (d) => (counts[d] && counts[d][st.list] ? Object.assign({ date: d }, counts[d][st.list]) : null);
    const today = get(day); let prev = null;
    for (let i = 1; i <= 7 && !prev; i++) { const p = get(new Date(Date.parse(day) - i * DAY).toISOString().slice(0, 10)); if (p && p.close) prev = p; }
    const since = Math.min(now - DAY, prev ? num(prev.close.at) : now, today && today.open ? num(today.open.at) : now);
    const byId = {};
    (await list(base.collection('orders').where('confirmedTimestamp', '>=', since)))
      .concat((await list(db.collection('archivedOrders').where('confirmedTimestamp', '>=', since))).filter((o) => o.storeId === st.id))
      .forEach((o) => { if (['confirmed', 'partial_refund', 'refunded'].includes(o.status) && (!byId[o._id] || num(o.refundAmount) > num(byId[o._id].refundAmount))) byId[o._id] = o; });
    parts.push(checkStore(st, today, prev, Object.values(byId), await list(base.collection('refunds').where('refundTimestamp', '>=', since))));
  }
  return parts;
}

module.exports = { check, RATE };
