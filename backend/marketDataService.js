'use strict';

const _yf2 = require('yahoo-finance2');
const _YF2 = _yf2.default || _yf2;
const yahooFinance = (typeof _YF2 === 'function') ? new _YF2({ suppressNotices: ['yahooSurvey'] }) : _YF2;
const liveDataService = require('./liveDataService');
const dhanDataService = require('./dhanDataService');
const candleDataService = require('./candleDataService');
const cacheMemory = require('./cacheMemoryService');
const { isMarketOpen } = require('./marketRules');

// NSE symbols — used for Groww / Yahoo fallback
const NSE_STOCK_SYMBOLS = [
    'RELIANCE', 'TCS', 'HDFCBANK', 'INFY', 'ICICIBANK',
    'HINDUNILVR', 'KOTAKBANK', 'SBIN', 'BHARTIARTL', 'ITC',
    'LT', 'WIPRO', 'AXISBANK', 'SUNPHARMA', 'TATAMOTORS',
    'TITAN', 'ADANIENT', 'ADANIPORTS', 'NTPC', 'MARUTI',
    'POWERGRID', 'HCLTECH', 'TATASTEEL', 'ULTRACEMCO', 'ASIANPAINT',
    'BAJFINANCE', 'ONGC', 'JSWSTEEL', 'TECHM',
    'DIVISLAB', 'CIPLA', 'DRREDDY', 'GRASIM', 'HDFCLIFE',
    'SBILIFE', 'BPCL', 'BAJAJFINSV', 'TATAPOWER', 'KPITTECH',
    'COALINDIA', 'EICHERMOT', 'BRITANNIA', 'HEROMOTOCO', 'HINDALCO',
    'APOLLOHOSP', 'INDUSINDBK', 'SHREECEM', 'M&M', 'BAJAJ-AUTO',
    'UPL', 'AWL', 'BANDHANBNK', 'NYKAA', 'IEX', 'LTIM',
];

// Yahoo Finance format (fallback only)
const NSE_SYMBOLS = NSE_STOCK_SYMBOLS.map(s => s + '.NS');

// Index symbols for Yahoo Finance fallback
// Yahoo tickers verified live (yahoo-finance2 .quote()) against each index's
// real name before wiring in — NIFTY_MID_SELECT.NS, ^NSMIDCP and BSE-BANK.BO
// aren't guessable from convention alone.
const INDEX_SYMBOLS = [
    { symbol: '^NSEI',               name: 'NIFTY 50' },
    { symbol: '^NSEBANK',            name: 'BANK NIFTY' },
    { symbol: '^BSESN',              name: 'SENSEX' },
    { symbol: '^CNXIT',              name: 'NIFTY IT' },
    { symbol: 'NIFTY_FIN_SERVICE.NS',name: 'FINNIFTY' },
    { symbol: 'NIFTY_MID_SELECT.NS', name: 'MIDCPNIFTY' },
    { symbol: '^NSMIDCP',            name: 'NIFTY NEXT 50' },
    { symbol: 'BSE-BANK.BO',         name: 'BANKEX' },
];

// In-memory cache
let stockPrices = {};
let indexData   = {};
let lastUpdated = null;
let isFetching  = false;
let dataSource  = 'LOADING';

async function restoreMarketSnapshot() {
    try {
        const snap = await cacheMemory.loadMarketSnapshot();
        if (snap) {
            if (snap.stockPrices && Object.keys(snap.stockPrices).length > 0) {
                stockPrices = { ...snap.stockPrices, ...stockPrices };
                for (const [sym, data] of Object.entries(snap.stockPrices)) {
                    if (data?.previousClose > 0 && !(referenceClose[sym] > 0)) {
                        referenceClose[sym] = data.previousClose;
                    }
                }
            }
            if (snap.indexData && Object.keys(snap.indexData).length > 0) {
                indexData = { ...snap.indexData, ...indexData };
            }
            if (snap.lastUpdated) lastUpdated = snap.lastUpdated;
            dataSource = isMarketOpen('FO') ? 'DHAN_LIVE_WS' : 'MARKET_CLOSED_SNAPSHOT';
            console.log(`[Market] 🛡️ Restored market snapshot: ${Object.keys(stockPrices).length} stocks, ${Object.keys(indexData).length} indices`);
            return true;
        }
    } catch (e) {
        console.warn('[Market] Restore snapshot warning:', e.message);
    }
    return false;
}

async function persistCurrentMarketState() {
    try {
        if (Object.keys(stockPrices).length > 0) {
            await cacheMemory.saveMarketSnapshot({
                stockPrices,
                indexData,
                marketMovers: getMarketMovers(),
                lastUpdated: lastUpdated || new Date().toISOString(),
            });
        }
    } catch (e) {
        console.warn('[Market] Snapshot auto-persist warning:', e.message);
    }
}

// Auto-persist market state every 3 minutes
setInterval(() => {
    persistCurrentMarketState().catch(() => {});
}, 3 * 60 * 1000);

// Authoritative previous-session close per symbol, sourced from Dhan DAILY
// CANDLES rather than the live feed. Some symbols (seen on LTIM) get a
// wrong-instrument price and/or a stale previousClose from the live quote/LTP
// endpoints, which corrupts Day's P&L. The daily candle is the one source
// that's reliably correct for them, so we anchor change/Day-P&L to it.
// { [SYMBOL]: prevClose }
const referenceClose = {};
// Symbols whose price has been anchored by a real live Dhan tick/quote in
// this running process (as opposed to a stale persisted MongoDB closing snapshot).
const liveAnchored = new Set();
const liveIndexAnchored = new Set();

// The previous *completed* session's close from a daily-candle array. If the
// last candle is today's (still forming / just closed), the reference is the
// one before it; otherwise the last candle is already a completed session.
function prevCloseFromDaily(candles) {
    if (!Array.isArray(candles) || candles.length < 2) return null;
    const last = candles[candles.length - 1];
    if (!last?.time) return null;
    const lastDate = new Date(last.time * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const today    = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const pc = (lastDate === today ? candles[candles.length - 2] : last)?.close;
    return pc > 0 ? pc : null;
}

// Seed/refresh reference closes from Dhan daily candles at a gentle pace so we
// stay under Dhan's per-second rate limit and never trigger 429s during boot.
// Failures are non-fatal — symbols fall back to snapshot/feed previousClose.
async function seedReferenceCloses(symbols) {
    let n = 0;
    const BATCH_SIZE = 2;
    for (let i = 0; i < symbols.length; i += BATCH_SIZE) {
        const batch = symbols.slice(i, i + BATCH_SIZE);
        await Promise.all(batch.map(async (sym) => {
            try {
                const candles = await candleDataService.generateCandles(sym, '1d');
                const pc = prevCloseFromDaily(candles);
                if (pc > 0) {
                    const key = sym.toUpperCase();
                    referenceClose[key] = pc;
                    if (stockPrices[key] && stockPrices[key].ltp > 0) {
                        const chg = stockPrices[key].ltp - pc;
                        stockPrices[key].previousClose = pc;
                        stockPrices[key].change        = Math.round(chg * 100) / 100;
                        stockPrices[key].changePercent = Math.round((chg / pc) * 10000) / 100;
                    }
                    n++;
                }
            } catch { /* keep going */ }
        }));
        if (i + BATCH_SIZE < symbols.length) {
            await new Promise(r => setTimeout(r, 350));
        }
    }
    console.log(`[Market] Reference closes seeded from daily candles: ${n}/${symbols.length}`);
}

// prevClose to use for change/Day-P&L: the reliable candle-derived value when
// we have it, else whatever the live feed reported.
function refPrevClose(symbol, livePrevClose) {
    return referenceClose[symbol] > 0 ? referenceClose[symbol] : (livePrevClose || 0);
}

// Dynamic symbol universe — starts with the core basket, grows as users
// search / watchlist / trade any NSE share (scrip master covers all of NSE EQ).
const trackedSymbols = new Set(NSE_STOCK_SYMBOLS);
let _onTrackCallback = null;

function onTrackSymbol(fn) {
    _onTrackCallback = fn;
}

function trackSymbol(symbol) {
    const sym = String(symbol || '').toUpperCase().trim();
    if (!sym || trackedSymbols.has(sym)) return false;
    trackedSymbols.add(sym);
    console.log(`[Market] Now tracking ${sym} (${trackedSymbols.size} symbols)`);
    if (_onTrackCallback) {
        try { _onTrackCallback(sym); } catch (e) { /* ignore */ }
    }
    return true;
}


function getTrackedSymbols() {
    return [...trackedSymbols];
}

function yahooToNseSymbol(sym) {
    return sym.replace('.NS', '').replace('.BO', '');
}

// ─── Previous-close store ─────────────────────────────────────────────────────
// After market close Dhan's ohlc.close equals TODAY's close (same as ltp), so
// change/changePercent collapse to 0. We rebuild the real previous close from
// daily history candles, once per symbol per day.
const prevCloseStore = {};        // key -> { date, prevClose }
const prevCloseFetching = new Set();

function istDateStr() {
    const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    return `${ist.getFullYear()}-${String(ist.getMonth() + 1).padStart(2, '0')}-${String(ist.getDate()).padStart(2, '0')}`;
}

async function ensurePrevClose(key, isIndex = false) {
    const today = istDateStr();
    const hit = prevCloseStore[key];
    if (hit && hit.date === today) return hit.prevClose;
    if (prevCloseFetching.has(key)) return hit?.prevClose ?? null;

    prevCloseFetching.add(key);
    try {
        const candles = isIndex
            ? await candleDataService.generateIndexCandles(key, '1d')
            : await candleDataService.generateCandles(key, '1d');
        if (candles && candles.length >= 2) {
            const last = candles[candles.length - 1];
            const lastDate = new Date(last.time * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
            // While the market is open and today's candle is still forming, the
            // previous close is the day before it. Otherwise — market closed for
            // the day, weekend, or holiday — the LTP itself already equals the
            // last completed session's close, so "previous close" (the reference
            // for today's/last session's % change) is the one before *that*.
            const prevClose = (isMarketOpen() && lastDate !== today)
                ? last.close
                : candles[candles.length - 2].close;
            prevCloseStore[key] = { date: today, prevClose };
            return prevClose;
        }
    } catch { /* keep whatever we had */ }
    finally { prevCloseFetching.delete(key); }
    return hit?.prevClose ?? null;
}

// Repair change/changePercent on quotes where the source returned prevClose == ltp
async function repairChangeFields() {
    const stockFixes = Object.values(stockPrices)
        .filter(s => s.ltp > 0 && (!s.change || s.previousClose === s.ltp || !s.previousClose));
    const indexFixes = Object.entries(indexData)
        .filter(([, d]) => d.ltp > 0 && (!d.change || d.previousClose === d.ltp || !d.previousClose));

    // Limit concurrency — daily candles are cached 30 min, so this is cheap after warm-up
    const CONCURRENCY = 5;
    const tasks = [
        ...stockFixes.map(s => async () => {
            const pc = await ensurePrevClose(s.symbol, false);
            // Sanity: NSE circuit limit is 20% — a bigger "move" means the history
            // source tracks a different instrument (e.g. TATAMOTORS post-demerger)
            if (pc > 0 && pc !== s.ltp && Math.abs((s.ltp - pc) / pc) <= 0.2) {
                s.previousClose = pc;
                s.change        = Math.round((s.ltp - pc) * 100) / 100;
                s.changePercent = Math.round(((s.ltp - pc) / pc) * 10000) / 100;
            }
        }),
        ...indexFixes.map(([name, d]) => async () => {
            const pc = await ensurePrevClose(name, true);
            if (pc > 0 && pc !== d.ltp) {
                d.previousClose = pc;
                d.change        = Math.round((d.ltp - pc) * 100) / 100;
                d.changePercent = Math.round(((d.ltp - pc) / pc) * 10000) / 100;
            }
        }),
    ];
    for (let i = 0; i < tasks.length; i += CONCURRENCY) {
        await Promise.allSettled(tasks.slice(i, i + CONCURRENCY).map(t => t()));
    }
    if (tasks.length > 0) {
        console.log(`[Market] Repaired change%% via daily history: ${stockFixes.length} stocks, ${indexFixes.length} indices`);
    }
}

async function fetchQuote(symbol) {
    try {
        const quote = await yahooFinance.quote(symbol, {}, { validateResult: false });
        if (!quote || !quote.regularMarketPrice) return null;
        return {
            symbol:        yahooToNseSymbol(symbol),
            ltp:           quote.regularMarketPrice,
            open:          quote.regularMarketOpen || 0,
            high:          quote.regularMarketDayHigh || 0,
            low:           quote.regularMarketDayLow || 0,
            previousClose: quote.regularMarketPreviousClose || 0,
            volume:        quote.regularMarketVolume || 0,
            change:        Math.round((quote.regularMarketChange || 0) * 100) / 100,
            changePercent: Math.round((quote.regularMarketChangePercent || 0) * 100) / 100,
            high52w:       quote.fiftyTwoWeekHigh || 0,
            low52w:        quote.fiftyTwoWeekLow  || 0,
            currency:      quote.currency || 'INR',
            source:        'YAHOO_LIVE',
        };
    } catch (err) {
        console.log(`[Market] fetchQuote(${symbol}) err: ${err.message?.slice(0, 80)}`);
        return null;
    }
}

// Is a newly-fetched LTP believable?
// - If the symbol has NOT yet received a live price in this process
//   (!isLiveAnchored), the existing `oldLtp` came from a persisted snapshot
//   that may be days/weeks old or pre-split — NEVER reject a live price
//   just because the market moved >6% since that old snapshot.
// - Once live-anchored, reject single-tick >10% spikes against `oldLtp`
//   unless the new price is consistent with `prevClose` (±20%).
function isSaneTick(oldLtp, newLtp, prevClose, isLiveAnchored = true) {
    if (!(newLtp > 0)) return false;
    if (!isLiveAnchored) return true;
    if (oldLtp > 0) {
        if (Math.abs(newLtp - oldLtp) / oldLtp <= 0.10) return true;
        if (prevClose > 0 && Math.abs(newLtp - prevClose) / prevClose <= 0.20) return true;
        return false;
    }
    return true;
}

// ─── Dhan-only live snapshot ────────────────────────────────────────────────
// Single source of truth for live prices: one batched Dhan /marketfeed/quote
// call gives full OHLC + previousClose + net_change + 52W for every tracked
// stock AND index. Groww and Yahoo are no longer in the live-price path, and
// there is no separate slow "full refresh" — this runs on the 1s tick, so all
// data is fetched from Dhan every second with no hard refresh cycle.
//
// On any failure/429 we simply keep the last good in-memory values (no wipe),
// so a transient Dhan hiccup shows stale-but-correct prices rather than blanks.
async function applyDhanSnapshot() {
    if (!dhanDataService.isConfigured()) return false;

    const { stocks, indexes } = await dhanDataService.fetchDhanSnapshot(getTrackedSymbols());
    let gotStocks = false;

    for (const [sym, d] of Object.entries(stocks)) {
        if (!(d.ltp > 0)) continue;
        const prev = stockPrices[sym];
        const pc = refPrevClose(sym, d.previousClose);
        // Outlier guard — a wrong-instrument quote (seen on LTIM: ~4504 vs its
        // real ~4190) that jumps >6% off the last good price (or off the
        // reliable candle-derived prev close at cold start) is bad data; keep
        // the last good value. Genuine moves arrive as small incremental ticks.
        if (isSaneTick(prev?.ltp, d.ltp, pc || prev?.previousClose, liveAnchored.has(sym))) {
            // Recompute change/prevClose against the authoritative candle-derived
            // close so Day's P&L can't be thrown off by a stale/wrong feed close.
            if (pc > 0) {
                d.previousClose = pc;
                d.change        = Math.round((d.ltp - pc) * 100) / 100;
                d.changePercent = Math.round(((d.ltp - pc) / pc) * 10000) / 100;
            }
            stockPrices[sym] = d;
            liveAnchored.add(sym);
        }
        gotStocks = true;
    }

    for (const [name, d] of Object.entries(indexes)) {
        if (!(d.ltp > 0)) continue;
        const prev = indexData[name];
        if (isSaneTick(prev?.ltp, d.ltp, d.previousClose ?? prev?.previousClose, liveIndexAnchored.has(name))) {
            indexData[name] = d;
            liveIndexAnchored.add(name);
        }
    }

    if (gotStocks || Object.keys(indexes).length > 0) {
        dataSource  = 'DHAN_LIVE';
        lastUpdated = new Date().toISOString();
        return true;
    }
    return false;
}

// Kept for the startup seed and the add-to-watchlist path — same Dhan-only
// snapshot, just guarded against overlapping with itself.
async function fetchAllStockPrices() {
    if (isFetching) return;
    isFetching = true;
    try {
        const ok = await applyDhanSnapshot();
        if (ok) {
            console.log(`[Market] Dhan snapshot | stocks: ${Object.keys(stockPrices).length} | idx: ${Object.keys(indexData).length}`);
        }
    } catch (err) {
        console.error('[Market] fetchAllStockPrices error:', err.message);
    } finally {
        isFetching = false;
    }
}

// The 1s live tick — Dhan LTP endpoint only (light, safely sustains 1 req/s;
// the heavier /marketfeed/quote endpoint rate-limits and 429s at that rate).
// LTP is all that moves tick-to-tick; OHLC/prevClose/52W are refreshed by the
// slower snapshot below. change/changePercent are recomputed against the
// stored previousClose so Day's P&L stays consistent with the LTP.
// Rate-limit self-guard: if Dhan returned 429 recently, skip this tick.
let _fastRefresh429Until = 0;
async function fastRefresh() {
    if (!dhanDataService.isConfigured()) return;
    if (Date.now() < _fastRefresh429Until) return; // back off after 429
    try {
        const ltps = await dhanDataService.fetchDhanLTPAll(getTrackedSymbols());
        for (const [key, val] of Object.entries(ltps)) {
            if (key.startsWith('__IDX__')) {
                const name = key.replace('__IDX__', '');
                if (indexData[name] && val.ltp > 0) {
                    const pc = indexData[name].previousClose;
                    indexData[name].ltp = val.ltp;
                    if (pc > 0) {
                        const chg = val.ltp - pc;
                        indexData[name].change = Math.round(chg * 100) / 100;
                        indexData[name].changePercent = Math.round((chg / pc) * 10000) / 100;
                    }
                }
            } else if (stockPrices[key]) {
                const old = stockPrices[key];
                const pc  = refPrevClose(key, old.previousClose);
                // Outlier guard: a wrong-instrument tick (seen on LTIM) that
                // jumps >6% off the last good price (or off the reliable candle
                // prev close at cold start) is bad data — keep the last good
                // value. Genuine moves arrive as small incremental ticks.
                if (val.ltp > 0 && isSaneTick(old.ltp, val.ltp, pc || old.previousClose, liveAnchored.has(key))) {
                    const base   = pc || old.previousClose || old.ltp;
                    const change = val.ltp - base;
                    const chgPct = base > 0 ? (change / base) * 100 : 0;
                    stockPrices[key] = {
                        ...old,
                        ltp:           val.ltp,
                        previousClose: pc > 0 ? pc : old.previousClose,
                        change:        Math.round(change * 100) / 100,
                        changePercent: Math.round(chgPct  * 100) / 100,
                        source:        'DHAN_LIVE',  // data is Dhan now — don't inherit a stale source label
                    };
                    liveAnchored.add(key);
                }
            } else if (val.ltp > 0) {
                const pc = refPrevClose(key, 0);
                const change = pc > 0 ? val.ltp - pc : 0;
                stockPrices[key] = {
                    symbol: key, ltp: val.ltp,
                    previousClose: pc > 0 ? pc : undefined,
                    change: Math.round(change * 100) / 100,
                    changePercent: pc > 0 ? Math.round((change / pc) * 10000) / 100 : 0,
                    source: 'DHAN_LIVE',
                };
                liveAnchored.add(key);
            }
        }
        lastUpdated = new Date().toISOString();
    } catch (e) {
        // Keep last good prices on a transient Dhan error/429.
        // If 429, pause REST polling for 60s to avoid hammering Dhan.
        if (e.message && (e.message.includes('429') || e.message.includes('Too many'))) {
            _fastRefresh429Until = Date.now() + 60000;
            console.warn('[Market] fastRefresh 429 — pausing REST poll for 60s');
        } else {
            console.warn('[Market] fastRefresh error:', e.message);
        }
    }
}

/**
 * Real-time tick application from DhanFeedService (WebSocket push).
 * Handles sub-100ms ticks directly into memory with zero HTTP round-trip overhead.
 */
function updatePriceTick(tick) {
    if (!tick || !(tick.ltp > 0)) return null;

    const { symbol, isIndex, ltp } = tick;
    lastUpdated = new Date().toISOString();
    dataSource = 'DHAN_LIVE_WS';

    if (isIndex) {
        if (!indexData[symbol]) {
            indexData[symbol] = {
                name: symbol,
                ltp,
                previousClose: ltp,
                change: 0,
                changePercent: 0,
                source: 'DHAN_LIVE_WS',
            };
        }
        const entry = indexData[symbol];
        const pc = entry.previousClose || ltp;
        if (isSaneTick(entry.ltp, ltp, pc, liveIndexAnchored.has(symbol))) {
            entry.ltp = ltp;
            if (pc > 0) {
                const chg = ltp - pc;
                entry.change = Math.round(chg * 100) / 100;
                entry.changePercent = Math.round((chg / pc) * 10000) / 100;
            }
            entry.source = 'DHAN_LIVE_WS';
            liveIndexAnchored.add(symbol);
            candleDataService.recordTick(symbol, ltp);
            return { symbol, isIndex: true, ltp, change: entry.change, changePercent: entry.changePercent };
        }
        return null;
    }

    // Equity stock
    const key = symbol.toUpperCase();
    if (stockPrices[key]) {
        const old = stockPrices[key];
        const pc = refPrevClose(key, old.previousClose);
        if (isSaneTick(old.ltp, ltp, pc || old.previousClose, liveAnchored.has(key))) {
            const base = pc || old.previousClose || old.ltp;
            const change = ltp - base;
            const chgPct = base > 0 ? (change / base) * 100 : 0;
            stockPrices[key] = {
                ...old,
                ltp,
                previousClose: pc > 0 ? pc : old.previousClose,
                change: Math.round(change * 100) / 100,
                changePercent: Math.round(chgPct * 100) / 100,
                source: 'DHAN_LIVE_WS',
            };
            liveAnchored.add(key);
            if (tick.high && tick.high > (stockPrices[key].high || 0)) stockPrices[key].high = tick.high;
            if (tick.low && (stockPrices[key].low === 0 || tick.low < stockPrices[key].low)) stockPrices[key].low = tick.low;
            if (tick.volume && tick.volume > (stockPrices[key].volume || 0)) stockPrices[key].volume = tick.volume;

            candleDataService.recordTick(key, ltp);
            return {
                symbol: key,
                isIndex: false,
                ltp,
                change: stockPrices[key].change,
                changePercent: stockPrices[key].changePercent,
            };
        }
    } else {
        const pc = refPrevClose(key, 0);
        const change = pc > 0 ? ltp - pc : 0;
        stockPrices[key] = {
            symbol: key,
            name: dhanDataService.getSymbolName(key) || key,
            ltp,
            open: tick.open || ltp,
            high: tick.high || ltp,
            low: tick.low || ltp,
            previousClose: pc > 0 ? pc : undefined,
            change: Math.round(change * 100) / 100,
            changePercent: pc > 0 ? Math.round((change / pc) * 10000) / 100 : 0,
            source: 'DHAN_LIVE_WS',
        };
        liveAnchored.add(key);
        candleDataService.recordTick(key, ltp);
        return {
            symbol: key,
            isIndex: false,
            ltp,
            change: stockPrices[key].change,
            changePercent: stockPrices[key].changePercent,
        };
    }

    return null;
}


function getDataSource()   { return dataSource; }
function getStockPrices()  { return stockPrices; }
function getIndexData()    { return indexData; }
function getLastUpdated()  { return lastUpdated; }

function getMarketMovers() {
    const stocks = Object.values(stockPrices)
        .filter(s => s.changePercent !== 0)
        .sort((a, b) => b.changePercent - a.changePercent);
    return {
        gainers:    stocks.filter(s => s.changePercent > 0).slice(0, 5),
        losers:     stocks.filter(s => s.changePercent < 0)
                          .sort((a, b) => a.changePercent - b.changePercent).slice(0, 5),
        mostActive: [...stocks].sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, 5),
    };
}

function getStockPrice(symbol) {
    return stockPrices[symbol.toUpperCase()] || null;
}

// ─── Option chain (calculated from live index price) ─────────────────────────

// Expiry schedule per SEBI/NSE/BSE rules effective since Sep 2025:
// only NIFTY (Tue) and SENSEX (Thu) keep weekly expiries; all other index
// derivatives moved to monthly expiry on their exchange's expiry weekday.
// atmPremium = typical ATM premium for the nearest weekly/monthly expiry.
// Real, currently-listed index derivatives only (NIFTY IT has no F&O contract
// on NSE — it's tracked for its index price/chart elsewhere, just not here).
// NSE: NIFTY 50, BANK NIFTY, FINNIFTY, MIDCPNIFTY, NIFTY NEXT 50.
// BSE: SENSEX, BANKEX.
const OPTION_CONFIG = {
    'NIFTY 50':      { strikeGap: 50,  atmPremium: 120, weeklyExpiry: true,  expiryDay: 2 }, // Tuesday
    'BANK NIFTY':    { strikeGap: 100, atmPremium: 280, weeklyExpiry: false, expiryDay: 2 }, // last Tuesday
    'SENSEX':        { strikeGap: 100, atmPremium: 350, weeklyExpiry: true,  expiryDay: 4 }, // Thursday
    'FINNIFTY':       { strikeGap: 50,  atmPremium: 80,  weeklyExpiry: false, expiryDay: 4 }, // last Thursday
    'MIDCPNIFTY':    { strikeGap: 25,  atmPremium: 70,  weeklyExpiry: false, expiryDay: 4 }, // last Thursday
    'NIFTY NEXT 50': { strikeGap: 100, atmPremium: 250, weeklyExpiry: false, expiryDay: 4 }, // last Thursday
    'BANKEX':        { strikeGap: 100, atmPremium: 280, weeklyExpiry: false, expiryDay: 2 }, // last Tuesday (BSE)
};

function localDateStr(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// "Now" in IST regardless of server timezone
function istNow() {
    return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
}

function getExpiryDates(indexName) {
    const cfg = OPTION_CONFIG[indexName] || OPTION_CONFIG['NIFTY 50'];
    const expiries = [];
    const nowIst = istNow();
    // Today's expiry stays tradeable until 15:40 IST (F&O close, extended
    // from 15:30 on 2026-08-03 alongside the new cash-market closing auction)
    const includeToday = nowIst.getHours() * 60 + nowIst.getMinutes() <= 15 * 60 + 40;
    const today = new Date(nowIst);
    today.setHours(0, 0, 0, 0);

    if (cfg.weeklyExpiry) {
        const cur = new Date(today);
        if (!includeToday) cur.setDate(cur.getDate() + 1);
        while (expiries.length < 5) {
            if (cur.getDay() === cfg.expiryDay) expiries.push(localDateStr(cur));
            cur.setDate(cur.getDate() + 1);
        }
    } else {
        for (let m = 0; m < 5 && expiries.length < 4; m++) {
            const month = new Date(today.getFullYear(), today.getMonth() + m + 1, 0);
            while (month.getDay() !== cfg.expiryDay) month.setDate(month.getDate() - 1);
            if (month > today || (month.getTime() === today.getTime() && includeToday)) {
                expiries.push(localDateStr(month));
            }
        }
    }
    return expiries;
}

// Days until expiry (fractional), floored at expiry-day close
function daysToExpiry(expiry) {
    if (!expiry) return 7;
    const end = new Date(expiry + 'T15:40:00');
    const diff = (end - istNow()) / 86400000;
    return Math.max(0.02, diff);
}

function calcOptionPrice(type, indexPrice, strike, atmPremium, strikeGap, dte) {
    const intrinsic = type === 'CE' ? Math.max(0, indexPrice - strike) : Math.max(0, strike - indexPrice);
    const stepsFromATM = Math.abs(strike - indexPrice) / strikeGap;
    const decay = Math.exp(-stepsFromATM * 0.25);
    // Time value scales with sqrt(time) like Black-Scholes ATM premium;
    // atmPremium is calibrated to a ~7-day expiry.
    const timeScale = Math.sqrt((dte ?? 7) / 7);
    const timeValue = Math.max(0.5, atmPremium * decay * timeScale);
    const noise = (Math.random() - 0.5) * (timeValue * 0.1);
    return Math.max(0.05, Math.round((intrinsic + timeValue + noise) * 100) / 100);
}

function generateOptionChainForIndex(indexName, expiry) {
    const idxEntry = indexData[indexName];
    const indexPrice = idxEntry ? idxEntry.ltp : 24000;
    const cfg = OPTION_CONFIG[indexName] || OPTION_CONFIG['NIFTY 50'];
    const { strikeGap, atmPremium } = cfg;
    const expiries = getExpiryDates(indexName);
    // Default to the nearest expiry; accept any explicit expiry (needed for
    // settlement pricing of past-dated contracts and Dhan expiry dates)
    const resolvedExpiry = expiry || expiries[0];
    const dte = daysToExpiry(resolvedExpiry);
    const atmStrike = Math.round(indexPrice / strikeGap) * strikeGap;
    const rows = [];

    for (let i = -12; i <= 12; i++) {
        const strike = atmStrike + i * strikeGap;
        const stepsFromATM = Math.abs(i);
        const iv = Math.round((14 + stepsFromATM * 0.4 + Math.random() * 1.5) * 100) / 100;
        const ceLtp = calcOptionPrice('CE', indexPrice, strike, atmPremium, strikeGap, dte);
        const peLtp = calcOptionPrice('PE', indexPrice, strike, atmPremium, strikeGap, dte);
        const oiBase = Math.round((5000000 - stepsFromATM * 200000) * (0.8 + Math.random() * 0.4));
        rows.push({
            strike,
            isATM: i === 0,
            ce: {
                oi: Math.max(100000, oiBase + Math.floor(Math.random() * 500000)),
                oiChange: Math.floor((Math.random() - 0.3) * 300000),
                volume: Math.floor(Math.random() * 150000) + 10000,
                iv, ltp: ceLtp,
                change: Math.round((Math.random() - 0.5) * ceLtp * 0.3 * 100) / 100,
                delta: Math.max(0, Math.min(1, Math.round((0.5 - i * 0.07) * 100) / 100)),
            },
            pe: {
                oi: Math.max(100000, oiBase + Math.floor(Math.random() * 500000)),
                oiChange: Math.floor((Math.random() - 0.3) * 300000),
                volume: Math.floor(Math.random() * 150000) + 10000,
                iv, ltp: peLtp,
                change: Math.round((Math.random() - 0.5) * peLtp * 0.3 * 100) / 100,
                delta: Math.max(-1, Math.min(0, Math.round((-0.5 + i * 0.07) * 100) / 100)),
            },
        });
    }

    return {
        indexName, indexPrice,
        expiry: resolvedExpiry,
        daysToExpiry: Math.round(dte * 100) / 100,
        indexChange:        idxEntry?.change ?? 0,
        indexChangePercent: idxEntry?.changePercent ?? 0,
        expiries,
        atmStrike, rows,
        lastUpdated: new Date().toISOString(),
    };
}

// ─── Live option chain (Dhan primary, synthetic fallback) ────────────────────
// Dhan's option-chain API is rate-limited (~1 req / 3s per underlying), so
// results are cached for 3s and concurrent callers share one in-flight request.
const optionChainCache = {};      // `${index}|${expiry}` -> { at, data }
const expiryListCache  = {};      // index -> { at, list }
const chainInflight    = new Map();

async function getOptionExpiries(indexName) {
    const hit = expiryListCache[indexName];
    if (hit && Date.now() - hit.at < 10 * 60e3) return hit.list;

    const secId = dhanDataService.INDEX_SECURITY_IDS[indexName];
    if (secId) {
        const list = await dhanDataService.fetchDhanExpiryList(secId);
        if (list && list.length > 0) {
            expiryListCache[indexName] = { at: Date.now(), list };
            return list;
        }
    }
    return getExpiryDates(indexName); // calculated fallback
}

async function getOptionChain(indexName, expiry) {
    const expiries = await getOptionExpiries(indexName);
    const resolvedExpiry = expiry && expiries.includes(expiry) ? expiry : expiries[0];
    const key = `${indexName}|${resolvedExpiry}`;

    const hit = optionChainCache[key];
    if (hit && Date.now() - hit.at < 3000) return hit.data;
    // Market closed and we already have a snapshot for this key — nothing
    // can have actually traded, so skip the Dhan round-trip entirely rather
    // than burning an API call (and any transient variance in what it
    // returns) just to re-serve data that should be sitting perfectly still.
    if (hit && !isMarketOpen('FO')) return hit.data;
    if (chainInflight.has(key)) return chainInflight.get(key);

    const p = (async () => {
        let data = null;
        const secId = dhanDataService.INDEX_SECURITY_IDS[indexName];
        if (secId) {
            const dhan = await dhanDataService.fetchDhanOptionChain(secId, resolvedExpiry);
            if (dhan && dhan.rows.length > 0) {
                const cfg = OPTION_CONFIG[indexName] || OPTION_CONFIG['NIFTY 50'];
                const indexPrice = dhan.underlyingPrice || indexData[indexName]?.ltp || 0;
                const atmStrike = Math.round(indexPrice / cfg.strikeGap) * cfg.strikeGap;
                const rows = dhan.rows.map(r => ({ ...r, isATM: r.strike === atmStrike }));
                // Window to ±15 strikes around ATM — full NFO chains are huge
                let atmIdx = rows.findIndex(r => r.strike >= atmStrike);
                if (atmIdx < 0) atmIdx = Math.floor(rows.length / 2);
                const windowed = rows.slice(Math.max(0, atmIdx - 15), Math.min(rows.length, atmIdx + 16));
                data = {
                    indexName, indexPrice,
                    expiry: resolvedExpiry,
                    daysToExpiry: Math.round(daysToExpiry(resolvedExpiry) * 100) / 100,
                    indexChange:        indexData[indexName]?.change ?? 0,
                    indexChangePercent: indexData[indexName]?.changePercent ?? 0,
                    expiries,
                    atmStrike,
                    rows: windowed,
                    source: 'DHAN_LIVE',
                    lastUpdated: new Date().toISOString(),
                };
            }
        }
        if (!data) {
            // Outside market hours (or when Dhan has nothing), reuse whatever
            // was last generated for this key instead of rolling fresh
            // Math.random() IV/OI/volume/change every time the 3s cache
            // expires — otherwise the chain visibly "updates" every few
            // seconds with pure noise even while the market is closed and
            // nothing has actually moved. Only regenerate when there's truly
            // no prior snapshot yet, or the market is genuinely open (real
            // Dhan data merely gapped for one cycle).
            if (!isMarketOpen('FO') && optionChainCache[key]?.data) {
                data = optionChainCache[key].data;
            } else {
                data = generateOptionChainForIndex(indexName, resolvedExpiry);
                data.expiries = expiries;
                data.source = 'SIMULATED';
            }
        }
        optionChainCache[key] = { at: Date.now(), data };
        return data;
    })().finally(() => chainInflight.delete(key));

    chainInflight.set(key, p);
    return p;
}

// Live premium for one contract — served from the shared chain cache
async function getOptionLTP(indexName, strikePrice, optionType, expiry) {
    try {
        const chain = await getOptionChain(indexName, expiry);
        const row = chain?.rows?.find(r => r.strike === Number(strikePrice));
        return row ? (optionType === 'CE' ? row.ce.ltp : row.pe.ltp) : null;
    } catch { return null; }
}

module.exports = {
    fetchAllStockPrices,
    fastRefresh,
    updatePriceTick,
    seedReferenceCloses,
    getOptionChain,
    getOptionExpiries,
    getOptionLTP,
    getStockPrices,
    getIndexData,
    getLastUpdated,
    getMarketMovers,
    getStockPrice,
    getDataSource,
    generateOptionChainForIndex,
    getExpiryDates,
    trackSymbol,
    onTrackSymbol,
    getTrackedSymbols,
    restoreMarketSnapshot,
    persistCurrentMarketState,
    NSE_SYMBOLS,
    NSE_STOCK_SYMBOLS,
    INDEX_SYMBOLS,
};

