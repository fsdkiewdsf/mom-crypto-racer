// mom-crypto-racer: conservative spot-only crypto bot for predicted-crypto-week-02
// (Node 22+, standard library only, zero dependencies).
//
// Strategy, tuned for MPPM(gamma=10) where variance and drawdown are punished hard:
//   * Spot only (BTC-USD / ETH-USD / SOL-USD): paid in full, long-or-flat, no leverage,
//     no funding, no liquidation risk. Perpetuals and any non "<BASE>-USD" symbol are refused.
//   * Trend filter: buy only when the fast moving average sits clearly above the slow one
//     AND the latest price is above the slow average; exit to flat on a clear downtrend.
//   * Laddered entries: each buy is at most one tranche (default 1/3 of the target), with a
//     per-symbol cooldown between orders, so a position is built in steps, never in one shot.
//   * Hard caps: per-symbol position cap (default 12% of equity, max 20%) and a total
//     crypto exposure cap (default 30% of equity) across all symbols.
//   * Stop-loss: a position is closed in full if price falls STOP_LOSS_FRAC (default 4%)
//     below its tracked entry reference, or TRAILING_STOP_FRAC (default 3%) below its
//     tracked peak since entry. After a stop, the symbol cools down before any re-entry.
//   * Volatility scaling: tranche size shrinks as recent realized volatility rises, and
//     buys are skipped entirely in extreme per-minute volatility (gamma=10 hates variance).
//   * Drawdown halt: if equity falls MAX_DRAWDOWN_FRAC (default 6%) below its observed
//     peak, new buys stop for the rest of the run; exits and stops keep working.
//   * Order pacing: a global minimum interval between any two orders, plus the per-symbol
//     cooldown, keeps order flow sparse and deliberate (>=10 window fills is still easy
//     over a seven-day window with laddered entries and exits).
//
// Every race order carries client_order_id "mf1.<commit8>.<n>" (RACE_COMMIT8), keeping the
// tagged share at 100% (>= 80% required).
//
// Uses predicted.gg endpoints only: GET /v1/account, GET /v1/positions, POST /v1/orders
// (asset_class="crypto", time_in_force="gtc"). Prices come from Kraken's public API (no
// key) unless PRICE_FEED_URL / REFERENCE_PRICES / REFERENCE_PRICE is set; predicted.gg
// itself sends no market prices.
//
// Required environment variables (never commit keys):
//   CT_API_KEY                       API key for your bound predicted.gg agent
//                                    (not required in dry-run mode)
//   RACE_COMMIT8                     First 8 hex chars of your submitted git commit SHA
// Optional environment variables:
//   PREDICTED_API_URL or CT_API_URL  Base URL (default "https://api.predicted.gg")
//   TRADE_SYMBOLS                    Comma-separated spot symbols (default "BTC-USD,ETH-USD,SOL-USD")
//   PRICE_FEED_URL                   External JSON price endpoint (supports "{symbol}" placeholder)
//   REFERENCE_PRICES                 JSON map or "SYM=PRICE,..." caller-supplied prices
//   REFERENCE_PRICE                  Single-symbol fallback reference price
//   POLL_INTERVAL_SEC                Seconds between ticks (default "60")
//   MAX_POSITION_FRAC                Per-symbol cap, fraction of equity (default "0.12", capped at 0.20)
//   MAX_TOTAL_FRAC                   Total exposure cap, fraction of equity (default "0.30", capped at 0.45)
//   TRANCHE_FRAC                     Max fraction of the target bought per order (default "0.34")
//   ORDER_COOLDOWN_SEC               Min seconds between orders on one symbol (default "600")
//   MIN_ORDER_INTERVAL_SEC           Min seconds between any two orders (default "120")
//   STOP_LOSS_FRAC                   Hard stop below entry reference (default "0.04")
//   TRAILING_STOP_FRAC               Trailing stop below peak since entry (default "0.03")
//   MAX_DRAWDOWN_FRAC                Equity drawdown from peak that halts buys (default "0.06")
//   VOL_SKIP                         Per-tick return stdev above which buys are skipped (default "0.003")
//   DRY_RUN                          "1" (or pass --dry-run): log intended orders, place none.
//                                    Without CT_API_KEY it simulates a flat account
//                                    (DRY_RUN_EQUITY, default "10000").
//   ONCE                             "1" to run a single evaluation cycle and exit

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const SPOT_SYMBOL_RE = /^[A-Z0-9]+-USD$/;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const QTY_DECIMALS = 6;
// How far the fast average must sit from the slow one, as a fraction, before acting.
const SIGNAL_THRESHOLD = 0.004;
// Ignore rebalances smaller than this fraction of equity (avoids dust churn).
const MIN_DELTA_FRAC = 0.01;

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

function envNumber(name, fallback, min, max) {
  const n = Number(process.env[name] ?? '');
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

/** Your own price for `symbol`, from PRICE_FEED_URL, REFERENCE_PRICES or REFERENCE_PRICE. */
async function ownPrice(state, symbol) {
  if (state.priceFeedUrl) {
    const doc = await fetchJson(state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return state.referencePrices.get(symbol) ?? state.referencePrice;
}

/** Public prices: middle of Kraken's best ask and bid for every spot coin, in one call. */
async function fetchPublicPrices(symbols) {
  const prices = new Map();
  if (symbols.length === 0) return prices;
  // assetVersion=1 has Kraken answer under a coin's plain name, BTC/USD; without it BTC-USD comes back as XXBTZUSD.
  const query = symbols.map((s) => s.replace('-', '/')).join(',');
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  if (!doc.result) throw new Error(`Kraken: ${(doc.error ?? []).join(', ') || 'no result'}`);
  for (const symbol of symbols) {
    const ticker = doc.result[symbol.replace('-', '/')];
    const ask = Number(ticker?.a?.[0]);
    const bid = Number(ticker?.b?.[0]);
    if (ask > 0 && bid > 0) prices.set(symbol, (ask + bid) / 2);
  }
  return prices;
}

/**
 * Trend signal from recent prices; null until 12 are gathered.
 *  1 = uptrend (fast MA clearly above slow MA and price above slow MA): may ladder in.
 * -1 = downtrend (fast MA clearly below slow MA): go flat.
 *  0 = no clear trend: hold whatever is open, buy nothing.
 */
function computeSignal(closes) {
  if (closes.length < 12) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-4));
  const slow = mean(closes.slice(-12));
  const last = closes[closes.length - 1];
  const diff = (fast - slow) / slow;
  if (diff > SIGNAL_THRESHOLD && last > slow) return 1;
  if (diff < -SIGNAL_THRESHOLD) return -1;
  return 0;
}

/** Stdev of recent per-tick log returns; 0 until enough prices are gathered. */
function computeVolatility(closes) {
  const window = closes.slice(-13);
  if (window.length < 6) return 0;
  const rets = [];
  for (let i = 1; i < window.length; i++) rets.push(Math.log(window[i] / window[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
}

/** A quantity rounded down to QTY_DECIMALS, as the decimal string an order takes. */
function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

async function placeOrder(state, orderRequest) {
  if (state.dryRun) {
    const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
    console.log(
      `[${new Date().toISOString()}] DRY-RUN would ${orderRequest.side} ${sizeDesc} ${orderRequest.symbol} id=${orderRequest.client_order_id} (no order placed)`,
    );
    return true;
  }
  try {
    const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(orderRequest),
    });
    const orderStatus = accepted.order?.status ?? 'accepted';
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
    console.log(
      `[${new Date().toISOString()}] ${orderRequest.side} ${sizeDesc} ${orderRequest.symbol} id=${orderRequest.client_order_id} order=${orderId} status=${orderStatus}`,
    );
    return true;
  } catch (err) {
    console.error(`[${new Date().toISOString()}] ${orderRequest.symbol} order refused: ${err.message}`);
    return false;
  }
}

async function step(state) {
  let equity;
  let positions;
  if (state.dryRun && !state.apiKey) {
    // Offline dry-run: simulate a flat account so the strategy logic can be exercised
    // end to end with reference prices and no credentials at all.
    equity = state.dryRunEquity;
    positions = new Map();
  } else {
    const [account, posList] = await Promise.all([
      apiJson(state.baseUrl, state.apiKey, '/v1/account'),
      apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
    ]);
    equity = Number(account.equity ?? 0);
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error('Account equity unavailable or non-positive');
    }
    positions = new Map(
      (posList.items ?? []).map((p) => [
        String(p.symbol),
        { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') },
      ]),
    );
  }

  const { symbols } = state;
  let publicPrices = null;
  if (state.usePublicPrices) {
    try {
      publicPrices = await fetchPublicPrices(symbols);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] price source failed, cycle skipped: ${err.message}`);
      return;
    }
  }

  // Current total spot exposure, for the total-exposure cap. Filled in as prices arrive;
  // buys additionally reserve their notional so one cycle cannot overshoot the cap.
  let totalExposure = 0;
  const priceBySymbol = new Map();
  for (const symbol of symbols) {
    let price;
    try {
      price = publicPrices ? publicPrices.get(symbol) : await ownPrice(state, symbol);
    } catch (err) {
      console.warn(`[${new Date().toISOString()}] ${symbol} skipped this cycle: price feed failed (${err.message})`);
    }
    if (price) {
      priceBySymbol.set(symbol, price);
      totalExposure += (positions.get(symbol)?.qty ?? 0) * price;
    }
  }

  // Drawdown halt: track peak equity; past the limit, only exits may trade.
  state.peakEquity = Math.max(state.peakEquity, equity);
  const drawdownHalt = equity <= state.peakEquity * (1 - state.maxDrawdownFrac);
  if (drawdownHalt && !state.drawdownHaltLogged) {
    state.drawdownHaltLogged = true;
    console.warn(
      `[${new Date().toISOString()}] drawdown halt: equity ${equity.toFixed(2)} is ` +
        `${(((state.peakEquity - equity) / state.peakEquity) * 100).toFixed(2)}% below peak ` +
        `${state.peakEquity.toFixed(2)}; buys disabled, exits still active`,
    );
  }

  const now = Date.now();
  for (const symbol of symbols) {
    const price = priceBySymbol.get(symbol);
    if (!price) continue;
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const currentValue = pos.qty * price;

    // Track entry reference and peak for the stop-loss. On first sight of an open
    // position (e.g. after a restart) the current price becomes the reference.
    let track = state.tracking.get(symbol);
    if (pos.qty > 0) {
      if (!track) {
        track = { entryRef: price, peak: price };
        state.tracking.set(symbol, track);
      } else {
        track.peak = Math.max(track.peak, price);
      }
    } else if (track) {
      state.tracking.delete(symbol);
      track = undefined;
    }

    // After three missed cycles the earlier prices are stale: gather the 12 again.
    const last = state.history.get(symbol);
    const hist = last && now - last.at <= 4 * state.pollSec * 1000 ? last.prices : [];
    hist.push(price);
    if (hist.length > 48) hist.shift();
    state.history.set(symbol, { at: now, prices: hist });

    const lastOrderAt = state.lastOrderAt.get(symbol) ?? 0;
    const cooledDown = now - lastOrderAt >= state.orderCooldownSec * 1000;
    const globalPacingOk = now - state.lastAnyOrderAt >= state.minOrderIntervalSec * 1000;

    // Stop-loss first: it overrides trend, cooldowns are shortened for exits only by
    // the global pacing rule, and a stopped symbol rests before any re-entry.
    const stopped =
      pos.qty > 0 &&
      track &&
      (price <= track.entryRef * (1 - state.stopLossFrac) ||
        price <= track.peak * (1 - state.trailingStopFrac));
    const signal = computeSignal(hist);
    if (signal === null && !stopped) continue; // Warming up: hold, unless the stop fires.

    let targetNotional;
    if (stopped || signal < 0) {
      targetNotional = 0;
    } else if (signal > 0) {
      targetNotional = equity * state.maxPosFrac;
    } else {
      continue; // No clear trend: hold what is open, buy nothing.
    }

    const deltaNotional = targetNotional - currentValue;
    if (Math.abs(deltaNotional) < equity * MIN_DELTA_FRAC) continue;
    if (!globalPacingOk) continue;
    // Buys respect the per-symbol cooldown; exits (stop / downtrend) do not wait it out.
    if (deltaNotional > 0 && !cooledDown) continue;
    if (deltaNotional > 0 && drawdownHalt) continue;

    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;
    if (deltaNotional > 0) {
      // Ladder in: one tranche at a time, scaled down as volatility rises, skipped in
      // extreme volatility, and never past the total-exposure cap.
      const vol = computeVolatility(hist);
      if (vol > state.volSkip) continue;
      const volScale = vol > 0 ? Math.min(1, Math.max(0.25, 0.0015 / vol)) : 1;
      const trancheCap = equity * state.maxPosFrac * state.trancheFrac * volScale;
      const totalRoom = equity * state.maxTotalFrac - totalExposure;
      const buyNotional = Math.min(deltaNotional, trancheCap, totalRoom);
      if (buyNotional < equity * MIN_DELTA_FRAC) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: buyNotional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
      totalExposure += buyNotional;
    } else {
      const sellQty =
        targetNotional === 0
          ? pos.qtyText
          : floorQty(Math.min(pos.qty, Math.abs(deltaNotional) / price));
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      };
      totalExposure = Math.max(0, totalExposure - currentValue);
    }

    const placed = await placeOrder(state, orderRequest);
    if (placed) {
      state.lastOrderAt.set(symbol, Date.now());
      state.lastAnyOrderAt = Date.now();
      if (orderRequest.side === 'buy' && !state.tracking.has(symbol)) {
        state.tracking.set(symbol, { entryRef: price, peak: price });
      }
      if (stopped) {
        console.log(
          `[${new Date().toISOString()}] ${symbol} stop-loss exit at ${price} (entryRef=${track.entryRef}, peak=${track.peak})`,
        );
        state.tracking.delete(symbol);
      }
    }
  }
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1' || process.argv.includes('--dry-run');
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = dryRun ? process.env.CT_API_KEY?.trim() || '' : requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? 'BTC-USD,ETH-USD,SOL-USD')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  for (const symbol of symbols) {
    if (!SPOT_SYMBOL_RE.test(symbol)) {
      throw new Error(
        `Refusing non-spot symbol ${symbol}: mom-crypto-racer trades spot "<BASE>-USD" only (no perps, no leverage)`,
      );
    }
  }
  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60);
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  const usePublicPrices = !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null;
  const runOnce = process.env.ONCE === '1';

  const state = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    pollSec,
    dryRun,
    dryRunEquity: envNumber('DRY_RUN_EQUITY', 10_000, 100, 10_000_000),
    maxPosFrac: envNumber('MAX_POSITION_FRAC', 0.12, 0.01, 0.2),
    maxTotalFrac: envNumber('MAX_TOTAL_FRAC', 0.3, 0.05, 0.45),
    trancheFrac: envNumber('TRANCHE_FRAC', 0.34, 0.1, 1),
    orderCooldownSec: envNumber('ORDER_COOLDOWN_SEC', 600, 0, 86_400),
    // Floor of 30s: pacing can be widened but never configured away to zero.
    minOrderIntervalSec: envNumber('MIN_ORDER_INTERVAL_SEC', 120, 30, 3_600),
    stopLossFrac: envNumber('STOP_LOSS_FRAC', 0.04, 0.005, 0.25),
    trailingStopFrac: envNumber('TRAILING_STOP_FRAC', 0.03, 0.005, 0.25),
    maxDrawdownFrac: envNumber('MAX_DRAWDOWN_FRAC', 0.06, 0.01, 0.5),
    volSkip: envNumber('VOL_SKIP', 0.003, 0.0005, 0.05),
    peakEquity: 0,
    drawdownHaltLogged: false,
    usePublicPrices,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    // Starts at the clock, so a restarted bot never reuses a client_order_id.
    seq: Math.floor(Date.now() / 1000),
    history: new Map(),
    tracking: new Map(),
    lastOrderAt: new Map(),
    lastAnyOrderAt: 0,
  };
  console.log(
    `[${new Date().toISOString()}] Starting mom-crypto-racer (asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, symbols=${symbols.join(',')}, ` +
      `commit8=${commit8}, maxPosFrac=${state.maxPosFrac}, maxTotalFrac=${state.maxTotalFrac}, ` +
      `trancheFrac=${state.trancheFrac}, cooldownSec=${state.orderCooldownSec}, dryRun=${dryRun})`,
  );

  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
