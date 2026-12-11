// ═══════════════════════════════════════════════════════════════════════════
// tracker.js — kijkt periodiek welke posities dicht zijn en schrijft de uitkomst weg.
//
// De houdtijd is bewust onbegrensd: een positie blijft open tot SL, TP, of tot
// jij hem sluit. Staat ENFORCE_EXPIRY op true, dan sluit deze poller hem alsnog
// op het expires_at-moment uit de PineScript-payload.
//
// FIX (11 dec 2026): een order werd als "dicht, 0.00" weggeschreven zodra de
// positie even niet in broker.positions() stond (bv. tijdens een MetaApi-
// verbindingshapering), óók als er nog geen exit-deal bestond. Nu sluiten we
// alleen als er een echte DEAL_ENTRY_OUT in de historie staat. Anders blijft de
// order 'open' en proberen we het de volgende ronde opnieuw.
// ═══════════════════════════════════════════════════════════════════════════
import * as db from './db.js';
import * as broker from './broker.js';
import { ENFORCE_EXPIRY, TRACK_INTERVAL } from './session.js';

function reason(order, closePrice) {
  if (closePrice == null) return 'unknown';
  const long = order.action === 'buy';
  const tp = parseFloat(order.tp_price), sl = parseFloat(order.sl_price);
  const near = (a, b) => Math.abs(a - b) <= Math.abs(parseFloat(order.sl_points)) * 0.05;
  if (near(closePrice, tp)) return 'tp';
  if (near(closePrice, sl)) return 'sl';
  return long ? (closePrice > parseFloat(order.fill_price) ? 'manual_win' : 'manual_loss')
              : (closePrice < parseFloat(order.fill_price) ? 'manual_win' : 'manual_loss');
}

const isExit = d => typeof d.entryType === 'string' && d.entryType.startsWith('DEAL_ENTRY_OUT');

let busy = false;            // voorkomt dat twee sweeps door elkaar lopen
const warned = new Set();    // één waarschuwing per order, geen spam elke minuut

async function sweep() {
  if (busy || !broker.isReady()) return;
  busy = true;
  try {
    const open = await db.openOrders(broker.accountId());
    if (!open.length) return;

    let live;
    try { live = await broker.positions(); }
    catch (e) { await db.logError('tracker.positions', e.message); return; }
    if (!Array.isArray(live)) return;
    const liveId = new Set(live.map(p => String(p.id)));

    for (const o of open) {
      // ── nog open: eventueel verlopen? ──────────────────────────────────
      if (liveId.has(String(o.position_id))) {
        if (ENFORCE_EXPIRY) {
          const r = await db.pool.query(
            `SELECT s.expires_at FROM signals s JOIN orders x ON x.signal_id = s.id WHERE x.id = $1`, [o.id]);
          const exp = r.rows[0]?.expires_at;
          if (exp && new Date(exp) <= new Date()) {
            try {
              await broker.closePosition(o.position_id);
              console.log(`[Tracker] ${o.slot_id} gesloten op expires_at`);
            } catch (e) { await db.logError('expiry', e.message, { order: o.id }); }
          }
        }
        continue;
      }

      // ── niet in de open posities: alleen sluiten met bewijs ────────────
      try {
        const h = await broker.historyForPosition(o.position_id, new Date(o.placed_at).getTime());
        const exits = h.deals.filter(isExit);

        if (h.synchronizing || !exits.length) {
          if (!warned.has(o.id)) {
            warned.add(o.id);
            console.warn(`[Tracker] ${o.slot_id}: positie ${o.position_id} niet in open posities, ` +
                         `maar nog geen exit-deal${h.synchronizing ? ' (historie synchroniseert)' : ''} — ` +
                         `blijft open, volgende ronde opnieuw`);
          }
          continue;
        }

        const sum = k => h.deals.reduce((s, d) => s + (d[k] || 0), 0);
        const profit = sum('profit'), swap = sum('swap'), commission = sum('commission');
        const net = profit + swap + commission;
        const closePrice = exits[exits.length - 1].price ?? null;

        const risk = parseFloat(o.risk_amount) || null;
        const rMul = risk ? +(net / risk).toFixed(3) : null;   // R op netto-resultaat
        const mins = Math.round((Date.now() - new Date(o.placed_at).getTime()) / 60000);

        await db.closeOrder(o.id, {
          slot_id: o.slot_id,
          close_price: closePrice,
          profit: +net.toFixed(2),      // netto, zoals 001_init.sql voorschrijft
          swap: +swap.toFixed(2),
          commission: +commission.toFixed(2),
          duration_min: mins,
          r_multiple: rMul,
          close_reason: reason(o, closePrice),
        });
        warned.delete(o.id);
        console.log(`[Tracker] ${o.slot_id} dicht — ${net.toFixed(2)} (${rMul ?? '?'}R) na ${mins} min`);
      } catch (e) {
        await db.logError('tracker', e.message, { order: o.id, position: o.position_id });
      }
    }
  } finally {
    busy = false;
  }
}

export function start() {
  setInterval(() => sweep().catch(e => db.logError('tracker.sweep', e.message)), TRACK_INTERVAL);
  console.log(`[Tracker] actief, elke ${TRACK_INTERVAL / 1000}s`);
}
