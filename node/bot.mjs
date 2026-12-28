// Northstar Odds Steady — live prediction-market bot for predicted-predictions-week-01.
// Node 22+, standard library only. Runs on the entrant's own machine against
// https://api.predicted.gg (paper markets); prices come from Polymarket's public
// Gamma/CLOB APIs because predicted.gg serves no market quotes.
//
// Strategy (built for MPPM gamma=10, which heavily penalizes variance):
//   * Favorite-longshot tilt: only buy the favorite side (YES or NO) of liquid
//     Polymarket contracts priced 0.60-0.88 with a tight book (spread <= 0.04)
//     and an end date at least 8 days out, so no contract resolves mid-race and
//     equity moves by gradual repricing instead of a binary jump.
//   * Small, diversified sizing: ~2% of equity per contract, up to 16 contracts,
//     total exposure capped at 30% of equity. The rest stays in cash, which is
//     the par floor the score must beat with low volatility.
//   * Stateless exits that survive restarts: take profit at >= 0.93 (little
//     upside left, full downside), stop out at <= 0.42 (favorite thesis broken),
//     trim any position that drifts above 3.2% of equity back toward 2.4%.
//   * Top-ups only for still-favorite contracts that shrank below 1.2% of
//     equity, at most once per 6 hours per symbol, to limit churn and fees.
//   * Every order is asset_class "prediction", time_in_force "gtc", and tagged
//     client_order_id "mf1.<commit8>.<n>" (>= 80% tagged, >= 10 fills: the
//     first cycle opens up to 16 positions).
//
// Required env (never commit keys):
//   CT_API_KEY     API key for the bound predicted.gg agent
//   RACE_COMMIT8   First 8 hex chars of the submitted git commit SHA
// Optional env:
//   PREDICTED_API_URL / CT_API_URL  API base (default https://api.predicted.gg)
//   POLL_INTERVAL_SEC  Seconds between cycles (default 300)
//   MAX_POSITION_FRAC  Per-contract equity fraction (default 0.02, max 0.05)
//   MAX_TOTAL_FRAC     Total exposure cap (default 0.30, max 0.60)
//   ONCE=1             Run one cycle and exit
//   DRY_RUN=1          Log intended orders without placing them

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'prediction';
const TIME_IN_FORCE = 'gtc';
const DAY_MS = 86_400_000;

// Favorite band and book quality gates.
const PICK_MIN_PRICE = 0.60;
const PICK_MAX_PRICE = 0.88;
const PICK_IDEAL_PRICE = 0.74; // sweet spot: clear favorite, still real upside
const PICK_MAX_SPREAD = 0.04;
const MIN_DAYS_TO_END = 8;
const MAX_POSITIONS = 16;
const MARKETS_READ = 500;

// Exit / rebalance thresholds.
const TAKE_PROFIT_PRICE = 0.93;
const STOP_PRICE = 0.42;
const TRIM_ABOVE_FRAC = 0.032;
const TRIM_TO_FRAC = 0.024;
const TOPUP_BELOW_FRAC = 0.012;
const TOPUP_MIN_PRICE = 0.62;
const TOPUP_MAX_PRICE = 0.86;
const TOPUP_COOLDOWN_MS = 6 * 3_600_000;
const EXIT_COOLDOWN_MS = 12 * 3_600_000;
const REPICK_MS = 6 * 3_600_000;
const LOOKUP_MS = 900_000;
const QTY_DECIMALS = 2;

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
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
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

/** predicted.gg's symbol for one side of a Polymarket market, from its slug. */
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/** Market identity without the side, so we never hold both YES and NO of one market. */
function marketBase(symbol) {
  return symbol.replace(/_(YES|NO)\.POLYMARKET$/, '');
}

/** Find wanted symbols among Polymarket's most-traded active markets. */
async function findContracts(symbols) {
  const wanted = new Set(symbols);
  const found = new Map();
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let offset = 0; offset < MARKETS_READ && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) {
          found.set(symbol, {
            symbol,
            token: tokens[i],
            volume: Number(m.volume24hr) || 0,
            endsAt: Date.parse(m.endDate),
          });
        }
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}

/** Best bid/ask/mid per Polymarket token, in one CLOB call. */
async function fetchBooks(tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
  // Chunked: one giant books request for hundreds of tokens times out.
  const docs = [];
  for (let i = 0; i < tokens.length; i += 50) {
    docs.push(
      ...(await fetchJson('https://clob.polymarket.com/books', {
        method: 'POST',
        body: JSON.stringify(tokens.slice(i, i + 50).map((t) => ({ token_id: t }))),
      })),
    );
  }
  for (const doc of docs) {
    const bid = Math.max(...(doc.bids ?? []).map((l) => Number(l.price)));
    const ask = Math.min(...(doc.asks ?? []).map((l) => Number(l.price)));
    if (Number.isFinite(bid) && Number.isFinite(ask) && ask > bid) {
      books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2 });
    }
  }
  return books;
}

/**
 * Pick favorite contracts: open, tradable Polymarket YES/NO contracts whose
 * mid is in the favorite band, spread is tight, end is after the race, ranked
 * by liquidity and closeness to the ideal favorite price. One side per market.
 */
async function pickContracts(state) {
  const listed = [];
  let cursor = '';
  do {
    const page = await apiJson(
      state.baseUrl,
      state.apiKey,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    for (const i of page.items ?? []) {
      if (i.tradable && !i.close_only && i.symbol.endsWith('.POLYMARKET')) listed.push(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  if (listed.length === 0) return [];

  // Only the most-traded contracts can pass the liquidity/spread gates, so cap
  // the book lookup at the top 160 by 24h volume to keep each cycle fast.
  const contracts = [...(await findContracts(listed)).values()]
    .filter((c) => c.endsAt > Date.now() + MIN_DAYS_TO_END * DAY_MS)
    .sort((a, b) => b.volume - a.volume)
    .slice(0, 160);
  const books = await fetchBooks(contracts.map((c) => c.token));
  // First pass uses the strict favorite band; if that yields fewer than 12
  // candidates (the race needs >= 10 fills), widen slightly rather than sit out.
  const bands = [
    { min: PICK_MIN_PRICE, max: PICK_MAX_PRICE, spread: PICK_MAX_SPREAD },
    { min: 0.55, max: 0.90, spread: 0.06 },
  ];
  let scored = [];
  for (const band of bands) {
    scored = [];
    for (const c of contracts) {
      const book = books.get(c.token);
      if (!book) continue;
      if (book.mid < band.min || book.mid > band.max) continue;
      if (book.ask - book.bid > band.spread) continue;
      const score =
        Math.log10(c.volume + 10) -
        6 * Math.abs(book.mid - PICK_IDEAL_PRICE) -
        20 * (book.ask - book.bid);
      scored.push({ ...c, mid: book.mid, score });
    }
    if (scored.length >= 12) break;
  }
  scored.sort((a, b) => b.score - a.score);

  const picks = [];
  const usedMarkets = new Set();
  for (const c of scored) {
    const base = marketBase(c.symbol);
    if (usedMarkets.has(base)) continue;
    if (Date.now() < (state.exitCooldown.get(c.symbol) ?? 0)) continue;
    usedMarkets.add(base);
    state.tokens.set(c.symbol, c.token);
    picks.push(c.symbol);
    if (picks.length >= MAX_POSITIONS) break;
  }
  return picks;
}

/** Current mids for symbols we know tokens for; refreshes token lookup when stale. */
async function fetchPrices(state, symbols) {
  const unknown = symbols.filter((s) => !state.tokens.has(s));
  if (unknown.length > 0 && Date.now() >= state.nextLookup) {
    for (const [symbol, c] of await findContracts(unknown)) state.tokens.set(symbol, c.token);
    state.nextLookup = Date.now() + LOOKUP_MS;
  }
  const known = symbols.filter((s) => state.tokens.has(s));
  const books = await fetchBooks(known.map((s) => state.tokens.get(s)));
  const prices = new Map();
  for (const symbol of known) {
    const book = books.get(state.tokens.get(symbol));
    if (book) prices.set(symbol, book);
  }
  return prices;
}

function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const request = { client_order_id: clientOrderId, asset_class: ASSET_CLASS, time_in_force: TIME_IN_FORCE, ...order };
  const sizeDesc = request.notional ? `$${request.notional}` : request.qty;
  if (state.dryRun) {
    console.log(`[dry-run] would ${request.side} ${sizeDesc} ${request.symbol} id=${clientOrderId}`);
    return true;
  }
  try {
    const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(request),
    });
    const status = accepted.order?.status ?? 'accepted';
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    console.log(
      `[${new Date().toISOString()}] ${request.side} ${sizeDesc} ${request.symbol} id=${clientOrderId} order=${orderId} status=${status}`,
    );
    return true;
  } catch (err) {
    console.error(`[${new Date().toISOString()}] ${request.symbol} order refused: ${err.message}`);
    return false;
  }
}

async function step(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');

  const positions = new Map(
    (posList.items ?? [])
      .filter((p) => Number(p.qty) > 0)
      .map((p) => [String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) }]),
  );

  if (Date.now() >= state.nextPick) {
    try {
      const picks = await pickContracts(state);
      if (picks.length > 0) {
        state.picks = picks;
        state.nextPick = Date.now() + REPICK_MS;
        console.log(`[${new Date().toISOString()}] picked ${picks.length} favorites: ${picks.join(', ')}`);
      } else {
        console.warn(`[${new Date().toISOString()}] no favorite contract to pick yet; retrying next cycle`);
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] picking contracts failed: ${err.message}`);
    }
  }

  const symbols = [...new Set([...positions.keys(), ...state.picks])];
  let books;
  try {
    books = await fetchPrices(state, symbols);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] price source failed, cycle skipped: ${err.message}`);
    return;
  }

  // Current exposure at mid; positions without a price count at cost proxy 0.75.
  let exposure = 0;
  for (const [symbol, pos] of positions) {
    exposure += pos.qty * (books.get(symbol)?.mid ?? 0.75);
  }
  const heldMarkets = new Set([...positions.keys()].map(marketBase));
  console.log(
    `[${new Date().toISOString()}] equity=${equity.toFixed(2)} positions=${positions.size} exposure=${((exposure / equity) * 100).toFixed(1)}%`,
  );

  for (const symbol of symbols) {
    const book = books.get(symbol);
    if (!book) continue;
    const pos = positions.get(symbol);
    const value = pos ? pos.qty * book.mid : 0;
    const valueFrac = value / equity;

    if (pos && (book.mid >= TAKE_PROFIT_PRICE || book.mid <= STOP_PRICE)) {
      const why = book.mid >= TAKE_PROFIT_PRICE ? 'take-profit' : 'stop';
      console.log(`[${new Date().toISOString()}] ${symbol} ${why} at mid=${book.mid.toFixed(3)}`);
      if (await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: pos.qtyText })) {
        state.exitCooldown.set(symbol, Date.now() + EXIT_COOLDOWN_MS);
        exposure -= value;
      }
      continue;
    }

    if (pos && valueFrac > TRIM_ABOVE_FRAC) {
      const excessQty = floorQty((value - equity * TRIM_TO_FRAC) / book.mid);
      if (Number(excessQty) > 0) {
        console.log(`[${new Date().toISOString()}] ${symbol} trim to ${(TRIM_TO_FRAC * 100).toFixed(1)}% at mid=${book.mid.toFixed(3)}`);
        if (await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: excessQty })) {
          exposure -= Number(excessQty) * book.mid;
        }
      }
      continue;
    }

    if (pos && valueFrac < TOPUP_BELOW_FRAC && book.mid >= TOPUP_MIN_PRICE && book.mid <= TOPUP_MAX_PRICE) {
      if (Date.now() < (state.topupCooldown.get(symbol) ?? 0)) continue;
      const notional = equity * state.maxPosFrac - value;
      if (notional < equity * 0.002) continue;
      if (exposure + notional > equity * state.maxTotalFrac) continue;
      console.log(`[${new Date().toISOString()}] ${symbol} top-up at mid=${book.mid.toFixed(3)}`);
      if (await placeOrder(state, { symbol, side: 'buy', type: 'market', notional: notional.toFixed(2) })) {
        state.topupCooldown.set(symbol, Date.now() + TOPUP_COOLDOWN_MS);
        exposure += notional;
      }
      continue;
    }

    if (!pos && state.picks.includes(symbol)) {
      if (positions.size >= MAX_POSITIONS) continue;
      if (heldMarkets.has(marketBase(symbol))) continue;
      // Entry re-checks the (possibly widened) favorite band and book quality.
      if (book.mid < 0.55 || book.mid > 0.90) continue;
      if (book.ask - book.bid > 0.06) continue;
      const notional = equity * state.maxPosFrac;
      if (exposure + notional > equity * state.maxTotalFrac) continue;
      console.log(`[${new Date().toISOString()}] ${symbol} open favorite at mid=${book.mid.toFixed(3)}`);
      if (await placeOrder(state, { symbol, side: 'buy', type: 'market', notional: notional.toFixed(2) })) {
        exposure += notional;
        heldMarkets.add(marketBase(symbol));
        positions.set(symbol, { qty: notional / book.mid, qtyText: '0' });
      }
    }
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 300);
  const maxPosFrac = Math.min(0.05, Math.max(0.005, Number(process.env.MAX_POSITION_FRAC ?? '0.02')));
  const maxTotalFrac = Math.min(0.6, Math.max(0.05, Number(process.env.MAX_TOTAL_FRAC ?? '0.30')));
  const runOnce = process.env.ONCE === '1';
  const dryRun = process.env.DRY_RUN === '1';

  const state = {
    baseUrl,
    apiKey,
    commit8,
    pollSec,
    maxPosFrac,
    maxTotalFrac,
    dryRun,
    // Starts at the clock so a restarted bot never reuses a client_order_id.
    seq: Math.floor(Date.now() / 1000),
    picks: [],
    nextPick: 0,
    tokens: new Map(),
    nextLookup: 0,
    topupCooldown: new Map(),
    exitCooldown: new Map(),
  };
  console.log(
    `Starting Northstar Odds Steady (asset_class=${ASSET_CLASS}, commit8=${commit8}, maxPosFrac=${maxPosFrac}, maxTotalFrac=${maxTotalFrac}, poll=${pollSec}s, dryRun=${dryRun})`,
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
