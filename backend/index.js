require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');

const { HoldingsModel } = require('./model/HoldingsModel');
const { PositionsModel } = require('./model/PositionsModel');
const { OrdersModel } = require('./model/OrdersModel');
const { TradeModel } = require('./model/TradeModel');
const { WalletModel } = require('./model/WalletModel');
const { WatchlistModel } = require('./model/WatchlistModel');
const { FundTransactionModel } = require('./model/FundTransactionModel');
const { PriceAlertModel } = require('./model/PriceAlertModel');
const { BasketModel } = require('./model/BasketModel');
const { CorporateActionModel } = require('./model/CorporateActionModel');
const marketDataService  = require('./marketDataService');
const tokenService       = require('./tokenService');
const dhanAutoRenew      = require('./dhanAutoRenew');
const emailAlertService  = require('./emailAlertService');
let ioInstance = null; // set after io is created
const candleDataService = require('./candleDataService');
const { ChatModel } = require('./model/ChatModel');
const { PLRecordModel } = require('./model/PLRecordModel');
const { OptionPositionsModel } = require('./model/OptionPositionsModel');
const { ClosedPositionModel } = require('./model/ClosedPositionModel');
const dhanDataService = require('./dhanDataService');
const dhanAuthService = require('./dhanAuthService');
const { DhanFeedService } = require('./dhanFeedService');
const rules = require('./marketRules');
const orderEngine = require('./orderEngine');
const cacheMemory = require('./cacheMemoryService');
const { calcCharges } = require('./chargesService');

const PORT = process.env.PORT || 8080;
const MONGO_URI = process.env.DATABASE_URL || process.env.MONGO_URL;

const compression = require('compression');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
});
ioInstance = io;
orderEngine.init(io);

app.use(compression());
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Health check — Railway pings this to verify the service is up
app.get('/', (req, res) => res.json({ status: 'ok', service: 'Zerodha Kite API', version: '1.0.0' }));

// Dedicated health endpoint referenced by backend/railway.json healthcheckPath.
// Reports DB connectivity so Railway can detect a broken Mongo connection.
app.get('/health', (req, res) => {
    const dbStatus = mongoose.connection.readyState === 1 ? 'ok' : 'error';
    res.json({ status: 'ok', db: dbStatus, service: 'Zerodha Kite API', version: '1.0.0' });
});

if (MONGO_URI) {
    mongoose.connect(MONGO_URI, {
        serverSelectionTimeoutMS: 5000,
        connectTimeoutMS: 5000,
    })
        .then(async () => {
            console.log('Connected to MongoDB');
            await tokenService.loadTokenFromDB();
            dhanAutoRenew.startAutoRenewCron();
        })
        .catch(err => {
            console.error('Error connecting to MongoDB:', err);
            dhanAutoRenew.startAutoRenewCron();
        });
} else {
    console.warn('⚠️ DATABASE_URL not set, starting auto-renew cron directly.');
    dhanAutoRenew.startAutoRenewCron();
}

// Merge live market price into a DB document — the stored `ltp` is only a
// snapshot from the last BUY/SELL and goes stale immediately, which was
// causing P&L to flicker to a wrong value on every refresh before the next
// socket tick corrected it.
function withLiveLtp(doc) {
    const raw = (doc && typeof doc.toObject === 'function') ? doc.toObject() : (doc || {});
    const live = marketDataService.getStockPrice(raw.stockSymbol);
    return {
        ...raw,
        ltp: live?.ltp ?? raw.ltp,
        // Day's change (today's price move, NOT the holding's overall P&L) —
        // needed for the Holdings screen's "LTP (day %)" row and the
        // aggregate "Day's P&L" footer, same numbers real Kite shows.
        change: live?.change ?? 0,
        changePercent: live?.changePercent ?? 0,
    };
}

// ============ HOLDINGS (Served from RAM Cache) ============
app.get('/allHoldings', async (req, res) => {
    try {
        const allHoldings = await cacheMemory.getHoldings();
        res.status(200).json(allHoldings.map(withLiveLtp));
    } catch (err) {
        res.status(500).json({ message: 'Error fetching holdings', error: err.message });
    }
});

// ============ POSITIONS (Served from RAM Cache) ============
// Live LTP + realised (today's matched round-trips) + unrealised (mark-to-
// market on the still-open quantity) for one equity position.
async function enrichEquityPosition(doc) {
    const p = withLiveLtp(doc);
    const unrealizedPnl = Math.round((p.ltp - p.avgPrice) * p.quantity * 100) / 100;
    const realizedPnl   = await computeRealizedPnlToday(p.stockSymbol, p.productType);
    return { ...p, unrealizedPnl, realizedPnl, pnl: Math.round((unrealizedPnl + realizedPnl) * 100) / 100 };
}

app.get('/allPositions', async (req, res) => {
    try {
        const allPositions = await cacheMemory.getPositions();
        res.status(200).json(await Promise.all(allPositions.map(enrichEquityPosition)));
    } catch (err) {
        res.status(500).json({ message: 'Error fetching positions', error: err.message });
    }
});

// Positions-screen "Total P&L" — realised P&L from EVERY symbol traded today
// (including ones already fully squared off and removed from Positions/
// OptionPositions) plus unrealised mark-to-market on whatever is still open.
app.get('/positions/dayPnl', async (req, res) => {
    try {
        const [equityPositions, optionPositionsRaw, totalRealizedPnl] = await Promise.all([
            cacheMemory.getPositions(),
            cacheMemory.getOptionPositions(),
            computeTotalRealizedPnlToday(),
        ]);
        const equity  = await Promise.all(equityPositions.map(enrichEquityPosition));
        const options = await enrichOptionPositions(optionPositionsRaw);
        const totalUnrealizedPnl = Math.round(
            (equity.reduce((s, p) => s + p.unrealizedPnl, 0) + options.reduce((s, p) => s + p.unrealizedPnl, 0)) * 100
        ) / 100;
        const totalPnl = Math.round((totalRealizedPnl + totalUnrealizedPnl) * 100) / 100;
        res.status(200).json({ totalRealizedPnl, totalUnrealizedPnl, totalPnl });
    } catch (err) {
        res.status(500).json({ message: 'Error computing day P&L', error: err.message });
    }
});

// Today's squared-off positions for the Positions screen — frozen P&L
// (booked at close time), with a live reference LTP merged in for display
// only (never used to recompute pnl). Scoped to today's dateStr so the
// screen naturally starts fresh each trading day without deleting history —
// the ClosedPositionModel rows themselves are kept forever for the trade
// book / overall P&L reports.
app.get('/closedPositions', async (req, res) => {
    try {
        const { dateStr } = istDayRange();
        const closed = await ClosedPositionModel.find({ dateStr: req.query.date || dateStr })
            .sort({ closedAt: -1 }).lean();
        const withLtp = await Promise.all(closed.map(async (c) => {
            if (c.kind === 'option' && c.underlyingSymbol) {
                const liveLtp = await getLiveOptionLTP(c.underlyingSymbol, c.strikePrice, c.optionType, c.expiry);
                return { ...c, ltp: liveLtp ?? c.exitPrice };
            }
            const live = marketDataService.getStockPrice(c.symbol);
            return { ...c, ltp: live?.ltp ?? c.exitPrice };
        }));
        res.status(200).json(withLtp);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching closed positions', error: err.message });
    }
});

// Square off (fully or partially close) an equity MIS/NRML position at the
// current live LTP — the long-press "Square off" action in the app.
app.post('/positions/:id/squareoff', async (req, res) => {
    if (!isMarketOpen()) {
        return res.status(400).json({
            message: 'Market is closed',
            detail: 'NSE trading hours: Mon–Fri, 9:15 AM – 3:30 PM IST.',
            marketClosed: true,
        });
    }
    try {
        const position = await PositionsModel.findById(req.params.id);
        if (!position) return res.status(404).json({ message: 'Position not found' });

        const isShort = position.quantity < 0;
        const side = isShort ? 'BUY' : 'SELL'; // cover a short, exit a long
        const requestedQty = req.body?.quantity ? Number(req.body.quantity) : Math.abs(position.quantity);
        const quantity = Math.min(requestedQty, Math.abs(position.quantity));

        const liveLtp = marketDataService.getStockPrice(position.stockSymbol)?.ltp ?? position.ltp;

        const result = await orderEngine.placeOrder({
            stockSymbol: position.stockSymbol, quantity, price: liveLtp,
            type: 'MARKET', side, productType: position.productType,
        });
        res.status(201).json({ message: 'Position squared off', order: result.order, trade: result.trade });
    } catch (err) {
        if (err instanceof orderEngine.OrderRejectedError) return res.status(400).json({ message: err.message });
        res.status(500).json({ message: 'Error squaring off position', error: err.message });
    }
});

// ============ ORDERS ============
// Orders "vanish" at every new trading day: the API only returns orders
// placed today (IST); the daily prep job deletes older ones from the DB.
app.get('/allOrders', async (req, res) => {
    try {
        const { start } = istDayRange();
        const allOrders = await OrdersModel.find({ createdAt: { $gte: start } }).sort({ createdAt: -1 });
        res.status(200).json(allOrders);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching orders', error: err.message });
    }
});

// NSE market hours: Mon–Fri 09:15 IST start, excluding NSE holidays — single
// source of truth lives in marketRules.js (was duplicated inline before).
// Default (no arg) is the cash-equity close of 15:30; F&O routes pass 'FO'
// for the 15:40 close (extended 2026-08-03 alongside the new CAS auction).
const isMarketOpen = rules.isMarketOpen;

// Today's date boundaries in IST (works regardless of server timezone)
function istDayRange(d = new Date()) {
    const ist = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const dateStr = `${ist.getFullYear()}-${String(ist.getMonth() + 1).padStart(2, '0')}-${String(ist.getDate()).padStart(2, '0')}`;
    return {
        start: new Date(`${dateStr}T00:00:00.000+05:30`),
        end:   new Date(`${dateStr}T23:59:59.999+05:30`),
        dateStr,
    };
}

// A PositionsModel/OptionPositionsModel document only holds the still-OPEN
// net quantity — it has no memory of round-trips already closed earlier
// today. "Realised" P&L for the position screen has to come from FIFO-
// matching today's actual BUY/SELL trade log for that exact symbol.
async function computeRealizedPnlToday(stockSymbol, productType) {
    const { start, end } = istDayRange();
    const trades = await TradeModel.find({
        stockSymbol, productType, createdAt: { $gte: start, $lte: end },
    }).sort({ createdAt: 1 }).lean();

    const buyQueue = trades.filter(t => t.side === 'BUY').map(b => ({ price: b.price, remaining: b.quantity }));
    const sells = trades.filter(t => t.side === 'SELL');

    let realized = 0;
    for (const sell of sells) {
        let remainToMatch = sell.quantity;
        for (const buy of buyQueue) {
            if (remainToMatch <= 0) break;
            if (buy.remaining <= 0) continue;
            const matchQty = Math.min(remainToMatch, buy.remaining);
            realized += (sell.price - buy.price) * matchQty;
            buy.remaining -= matchQty;
            remainToMatch -= matchQty;
        }
    }
    return Math.round(realized * 100) / 100;
}

// Realised P&L for a symbol only exists while today's trades are still on
// the books — but a position document is DELETED once its quantity nets to
// zero (see applyEquityFillMIS / executeOptionOrder), so a fully squared-off
// symbol drops out of enrichEquityPosition/enrichOptionPositions entirely.
// The Positions-screen "Total P&L" has to include those closed round-trips
// too, so it's computed from the full trade log for today — independent of
// which positions are still open — rather than summed off currently-open
// position docs.
async function computeTotalRealizedPnlToday() {
    const { start, end } = istDayRange();
    const trades = await TradeModel.find({ createdAt: { $gte: start, $lte: end } })
        .select('stockSymbol productType').lean();

    const seen = new Set();
    let total = 0;
    for (const t of trades) {
        const key = `${t.stockSymbol}|${t.productType}`;
        if (seen.has(key)) continue;
        seen.add(key);
        total += await computeRealizedPnlToday(t.stockSymbol, t.productType);
    }
    return Math.round(total * 100) / 100;
}

// Frozen snapshot for the Positions screen's "squared off" section — see
// orderEngine.recordClosedEquityPosition for the equity-side counterpart.
async function recordClosedOptionPosition({ symbol, productType, quantity, lots, avgPrice, exitPrice, pnl, underlyingSymbol, strikePrice, optionType, expiry }) {
    try {
        await new ClosedPositionModel({
            kind: 'option', symbol, productType, quantity, lots, avgPrice, exitPrice,
            pnl: Math.round(pnl * 100) / 100, dateStr: istDayRange().dateStr,
            underlyingSymbol, strikePrice, optionType, expiry,
        }).save();
    } catch (e) { console.error('[Index] recordClosedOptionPosition error:', e.message); }
}

// Places MARKET orders instantly; LIMIT/SL/SL-M rest as PENDING and are
// picked up by orderEngine.evaluatePendingOrders() on the next market tick —
// a real resting order book instead of "everything fills immediately".
app.post('/newOrder', async (req, res) => {
    const { stockSymbol, qty: quantity, price, mode: type, triggerPrice, side, productType, exchange } = req.body;

    if (!stockSymbol || !quantity || !price) {
        return res.status(400).json({ message: 'Missing required fields: stockSymbol, qty, price' });
    }
    // `!quantity`/`!price` above only reject 0/null/undefined — a negative
    // quantity is truthy and sails through. For SELL orders that's a real
    // exploit: applyEquityFillCNC's `quantity > holding.quantity` oversell
    // guard is trivially satisfied by a negative number, and `holding.quantity
    // -= quantity` then *adds* shares for free (checkFunds is also skipped
    // entirely for non-BUY sides, so there's no funds gate to catch it either).
    if (!Number.isFinite(Number(quantity)) || Number(quantity) <= 0 || !Number.isFinite(Number(price)) || Number(price) <= 0) {
        return res.status(400).json({ message: 'qty and price must be positive numbers' });
    }

    if (!isMarketOpen()) {
        return res.status(400).json({
            message: 'Market is closed',
            detail: 'NSE trading hours: Mon–Fri, 9:15 AM – 3:30 PM IST.',
            marketClosed: true,
        });
    }

    try {
        marketDataService.trackSymbol(stockSymbol);
        const orderType = ['MARKET', 'LIMIT', 'SL', 'SLM'].includes(type) ? type : 'MARKET';

        const result = await orderEngine.placeOrder({
            stockSymbol, quantity, price, triggerPrice,
            type: orderType, side: side || 'BUY',
            productType: productType || 'CNC', exchange,
        });

        if (result.immediate) {
            res.status(201).json({
                message: 'Order executed successfully',
                order: result.order,
                trade: result.trade,
            });
        } else {
            res.status(201).json({
                message: `${orderType} order placed — resting until triggered`,
                order: result.order,
            });
        }
    } catch (err) {
        if (err instanceof orderEngine.OrderRejectedError) {
            return res.status(400).json({ message: err.message });
        }
        res.status(500).json({ message: 'Error creating order', error: err.message });
    }
});

// Modify a resting PENDING order's price/qty/trigger
app.patch('/orders/:id', async (req, res) => {
    try {
        const order = await OrdersModel.findById(req.params.id);
        if (!order) return res.status(404).json({ message: 'Order not found' });
        if (order.status !== 'PENDING') {
            return res.status(400).json({ message: `Cannot modify a ${order.status.toLowerCase()} order` });
        }
        const { qty, price, triggerPrice } = req.body;
        if (qty != null) order.quantity = Number(qty);
        if (price != null) {
            if (!rules.isValidTick(Number(price))) {
                return res.status(400).json({ message: `Price must be in multiples of ₹${rules.TICK_SIZE}` });
            }
            order.price = Number(price);
        }
        if (triggerPrice != null) order.triggerPrice = Number(triggerPrice);
        order.slTriggered = false; // re-arm SL if trigger/price changed
        await order.save();
        io.emit('orderModified', { order: order.toObject() });
        res.json({ message: 'Order modified', order });
    } catch (err) {
        res.status(500).json({ message: 'Error modifying order', error: err.message });
    }
});

// ============ BASKET ORDERS ============
// Bundle multiple legs and place them together. Each leg still goes through
// the normal order engine — MARKET legs fill immediately, LIMIT/SL/SL-M legs
// rest as PENDING, exactly like placing them one at a time.
app.get('/baskets', async (req, res) => {
    try {
        res.json(await BasketModel.find({}).sort({ createdAt: -1 }));
    } catch (err) {
        res.status(500).json({ message: 'Error fetching baskets', error: err.message });
    }
});

app.post('/baskets', async (req, res) => {
    const { name, legs } = req.body;
    if (!name || !Array.isArray(legs) || legs.length === 0) {
        return res.status(400).json({ message: 'name and a non-empty legs array are required' });
    }
    try {
        const basket = new BasketModel({
            name,
            legs: legs.map(l => ({
                stockSymbol: String(l.stockSymbol).toUpperCase(),
                quantity: Number(l.quantity), price: Number(l.price),
                triggerPrice: l.triggerPrice ? Number(l.triggerPrice) : null,
                type: l.type || 'MARKET', side: l.side, productType: l.productType || 'CNC',
                exchange: l.exchange || 'NSE',
            })),
        });
        await basket.save();
        res.status(201).json(basket);
    } catch (err) {
        res.status(500).json({ message: 'Error creating basket', error: err.message });
    }
});

app.delete('/baskets/:id', async (req, res) => {
    try {
        await BasketModel.findByIdAndDelete(req.params.id);
        res.json({ message: 'Basket deleted' });
    } catch (err) {
        res.status(500).json({ message: 'Error deleting basket', error: err.message });
    }
});

app.post('/baskets/:id/execute', async (req, res) => {
    if (!isMarketOpen()) {
        return res.status(400).json({ message: 'Market is closed', marketClosed: true });
    }
    try {
        const basket = await BasketModel.findById(req.params.id);
        if (!basket) return res.status(404).json({ message: 'Basket not found' });
        if (basket.executed) return res.status(400).json({ message: 'Basket already executed' });

        const results = [];
        for (const leg of basket.legs) {
            try {
                marketDataService.trackSymbol(leg.stockSymbol);
                const result = await orderEngine.placeOrder({
                    stockSymbol: leg.stockSymbol, quantity: leg.quantity, price: leg.price,
                    triggerPrice: leg.triggerPrice, type: leg.type, side: leg.side,
                    productType: leg.productType, exchange: leg.exchange,
                });
                results.push({ stockSymbol: leg.stockSymbol, status: 'ok', immediate: result.immediate, orderId: result.order._id });
            } catch (e) {
                results.push({ stockSymbol: leg.stockSymbol, status: 'failed', error: e.message });
            }
        }
        basket.executed = true;
        basket.executedAt = new Date();
        await basket.save();
        res.json({ message: 'Basket executed', results });
    } catch (err) {
        res.status(500).json({ message: 'Error executing basket', error: err.message });
    }
});

// ============ COVER ORDERS ============
// A Cover Order is always a MARKET entry paired with a compulsory SL-M exit
// leg — the whole point is extra intraday leverage in exchange for a
// guaranteed stop-loss. If the entry order can't fill, no SL leg is created.
const COVER_ORDER_LEVERAGE = 20; // approximation — real Kite CO margin is exchange-published and varies by scrip

app.post('/newCoverOrder', async (req, res) => {
    const { stockSymbol, quantity, price, stopLossTriggerPrice, side, exchange } = req.body;
    if (!stockSymbol || !quantity || !price || !stopLossTriggerPrice || !side) {
        return res.status(400).json({ message: 'Missing required fields: stockSymbol, quantity, price, stopLossTriggerPrice, side' });
    }
    // Same class of bug as /newOrder: `!quantity`/`!price` don't catch
    // negative values, which would corrupt the margin/notional math below.
    if (!Number.isFinite(Number(quantity)) || Number(quantity) <= 0 || !Number.isFinite(Number(price)) || Number(price) <= 0) {
        return res.status(400).json({ message: 'quantity and price must be positive numbers' });
    }
    if (!isMarketOpen()) {
        return res.status(400).json({ message: 'Market is closed', marketClosed: true, detail: 'NSE trading hours: Mon–Fri, 9:15 AM – 3:30 PM IST.' });
    }

    try {
        marketDataService.trackSymbol(stockSymbol);
        const ltp = marketDataService.getStockPrice(stockSymbol.toUpperCase())?.ltp ?? Number(price);
        const notional = Number(quantity) * ltp;
        const required = notional / COVER_ORDER_LEVERAGE;
        const wallet = await WalletModel.findOne({});
        if (!wallet || wallet.availableMargin < required) {
            return res.status(400).json({ message: 'Insufficient funds for cover order', required, available: wallet?.availableMargin ?? 0 });
        }

        // Main leg — always MARKET, always MIS (cover orders are intraday-only)
        const mainResult = await orderEngine.placeOrder({
            stockSymbol, quantity, price: ltp, type: 'MARKET', side,
            productType: 'MIS', exchange,
        });
        mainResult.order.isCoverOrder = true;
        await mainResult.order.save();

        // Compulsory SL-M exit leg, opposite side, rests until the stop is hit
        const slSide = side === 'BUY' ? 'SELL' : 'BUY';
        const slOrder = new OrdersModel({
            stockSymbol: stockSymbol.toUpperCase(), quantity: Number(quantity),
            price: Number(stopLossTriggerPrice), triggerPrice: Number(stopLossTriggerPrice),
            type: 'SLM', side: slSide, productType: 'MIS', exchange: exchange || 'NSE',
            status: 'PENDING', isCoverOrder: true, linkedOrderId: mainResult.order._id,
        });
        await slOrder.save();
        mainResult.order.linkedOrderId = slOrder._id;
        await mainResult.order.save();

        io.emit('coverOrderPlaced', { mainOrder: mainResult.order, slOrder });
        res.status(201).json({ message: 'Cover order placed', mainOrder: mainResult.order, slOrder, trade: mainResult.trade });
    } catch (err) {
        if (err instanceof orderEngine.OrderRejectedError) return res.status(400).json({ message: err.message });
        res.status(500).json({ message: 'Error placing cover order', error: err.message });
    }
});

// ============ TRADES ============
app.get('/trades', async (req, res) => {
    try {
        const trades = await TradeModel.find({}).sort({ createdAt: -1 });
        res.status(200).json(trades);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching trades', error: err.message });
    }
});

// ============ P&L STATEMENT ============
app.get('/pnl', async (req, res) => {
    try {
        const { segment, from, to } = req.query;

        // Build date filter
        const dateFilter = {};
        if (from) dateFilter.$gte = new Date(from + 'T00:00:00.000Z');
        if (to) {
            const toDate = new Date(to + 'T23:59:59.999Z');
            dateFilter.$lte = toDate;
        }

        // Map segment name to productType(s)
        const segmentProductTypeMap = {
            equity:       ['CNC'],
            fno:          ['NRML'],
            'futures & options': ['NRML'],
            currency:     ['CNC'],
            commodity:    ['NRML'],
            mtf:          ['MIS'],
            mutualfunds:  ['CNC'],
        };

        const tradeQuery = {};
        if (Object.keys(dateFilter).length > 0) tradeQuery.createdAt = dateFilter;

        const segKey = (segment || '').toLowerCase().replace(/\s+/g, '');
        if (segKey && segKey !== 'combined') {
            const mapped = segmentProductTypeMap[segKey];
            if (mapped) tradeQuery.productType = { $in: mapped };
        }

        const trades = await TradeModel.find(tradeQuery).sort({ createdAt: 1 });

        // Group trades by stockSymbol
        const tradesBySymbol = {};
        trades.forEach(trade => {
            if (!tradesBySymbol[trade.stockSymbol]) {
                tradesBySymbol[trade.stockSymbol] = { buys: [], sells: [], charges: 0 };
            }
            if (trade.side === 'BUY') {
                tradesBySymbol[trade.stockSymbol].buys.push(trade);
            } else {
                tradesBySymbol[trade.stockSymbol].sells.push(trade);
            }
            tradesBySymbol[trade.stockSymbol].charges += (trade.charges || 0);
        });

        let totalRealizedPL = 0;
        let totalCharges = 0;
        const tradeDetails = [];

        Object.entries(tradesBySymbol).forEach(([symbol, { buys, sells, charges }]) => {
            const totalBuyQty   = buys.reduce((s, t) => s + t.quantity, 0);
            const totalSellQty  = sells.reduce((s, t) => s + t.quantity, 0);
            const totalBuyValue = buys.reduce((s, t) => s + t.totalValue, 0);
            const totalSellValue= sells.reduce((s, t) => s + t.totalValue, 0);

            const buyAvg  = totalBuyQty  > 0 ? totalBuyValue  / totalBuyQty  : 0;
            const sellAvg = totalSellQty > 0 ? totalSellValue / totalSellQty : 0;

            // FIFO-matched realized P&L
            const matchedQty  = Math.min(totalBuyQty, totalSellQty);
            const realizedPL  = matchedQty > 0 ? (sellAvg - buyAvg) * matchedQty : 0;
            const realizedPct = buyAvg > 0 && matchedQty > 0
                ? parseFloat(((sellAvg - buyAvg) / buyAvg * 100).toFixed(2))
                : 0;

            totalRealizedPL += realizedPL;
            totalCharges    += charges;

            // Last trade timestamp
            const allTrades = [...buys, ...sells].sort(
                (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
            );

            if (totalBuyQty > 0 || totalSellQty > 0) {
                tradeDetails.push({
                    stockSymbol:  symbol,
                    quantity:     Math.max(totalBuyQty, totalSellQty),
                    buyQty:       totalBuyQty,
                    sellQty:      totalSellQty,
                    buyAvg:       parseFloat(buyAvg.toFixed(2)),
                    sellAvg:      parseFloat(sellAvg.toFixed(2)),
                    buyValue:     parseFloat(totalBuyValue.toFixed(2)),
                    sellValue:    parseFloat(totalSellValue.toFixed(2)),
                    realizedPL:   parseFloat(realizedPL.toFixed(2)),
                    realizedPct,
                    charges:      parseFloat(charges.toFixed(2)),
                    lastTrade:    allTrades[0]?.createdAt || new Date(),
                });
            }
        });

        // Unrealized P&L from current holdings
        let holdingsQuery = {};
        if (segKey === 'equity') holdingsQuery = { productType: { $in: ['CNC'] } };
        else if (segKey === 'mtf')  holdingsQuery = { productType: 'MIS' };

        const holdings = (await HoldingsModel.find(holdingsQuery)).map(withLiveLtp);
        const totalInvestment = holdings.reduce((s, h) => s + h.avgPrice * h.quantity, 0);
        const currentValue    = holdings.reduce((s, h) => s + h.ltp    * h.quantity, 0);
        const unrealizedPL    = parseFloat((currentValue - totalInvestment).toFixed(2));

        const otherCreditsDebits = 0; // placeholder — extend with a ledger model as needed
        const netRealizedPL = parseFloat((totalRealizedPL - totalCharges + otherCreditsDebits).toFixed(2));

        // Sort by lastTrade desc
        tradeDetails.sort((a, b) => new Date(b.lastTrade) - new Date(a.lastTrade));

        res.status(200).json({
            summary: {
                realizedPL:        parseFloat(totalRealizedPL.toFixed(2)),
                unrealizedPL,
                chargesAndTaxes:   parseFloat(totalCharges.toFixed(2)),
                otherCreditsDebits,
                netRealizedPL,
            },
            trades:      tradeDetails,
            totalTrades: tradeDetails.length,
            lastUpdated: new Date().toISOString().slice(0, 10),
            segment:     segment || 'combined',
            from:        from  || null,
            to:          to    || null,
        });
    } catch (err) {
        res.status(500).json({ message: 'Error fetching P&L data', error: err.message });
    }
});

// ============ P&L RECORDS (from imported trade log) ============

// Helper: detect segment from symbol name
function detectSegment(symbol) {
    const s = symbol.toUpperCase();
    if (s.startsWith('SENSEX') || s.startsWith('BANKNIFTY') || s.startsWith('NIFTY')) return 'fno';
    if (s.includes('USD') || s.includes('EUR') || s.includes('GBP')) return 'currency';
    return 'equity';
}

// GET /pnl/records — filtered PLRecord query
app.get('/pnl/records', async (req, res) => {
    try {
        const { segment, from, to, page = 1, limit = 50 } = req.query;
        const query = {};
        if (from) query.tradeDate = { ...query.tradeDate, $gte: new Date(from) };
        if (to)   query.tradeDate = { ...query.tradeDate, $lte: new Date(to + 'T23:59:59.999Z') };
        const segKey = (segment || '').toLowerCase();
        if (segKey && segKey !== 'combined') query.segment = segKey;

        const skip = (Number(page) - 1) * Number(limit);
        const [records, total] = await Promise.all([
            PLRecordModel.find(query).sort({ tradeDate: -1 }).skip(skip).limit(Number(limit)),
            PLRecordModel.countDocuments(query),
        ]);

        // Aggregate summary
        const agg = await PLRecordModel.aggregate([
            { $match: query },
            { $group: {
                _id: null,
                totalRealizedPL:  { $sum: '$realizedPL' },
                totalCharges:     { $sum: '$charges' },
                totalNetPL:       { $sum: '$netPL' },
                winningTrades:    { $sum: { $cond: [{ $gt: ['$realizedPL', 0] }, 1, 0] } },
                losingTrades:     { $sum: { $cond: [{ $lt: ['$realizedPL', 0] }, 1, 0] } },
            }},
        ]);

        const summary = agg[0] || { totalRealizedPL: 0, totalCharges: 0, totalNetPL: 0, winningTrades: 0, losingTrades: 0 };

        // Unrealized from holdings. Holdings are equity (CNC) positions, so
        // only the equity / combined segments carry an unrealized leg —
        // other segments (fno, currency, commodity, …) have none.
        let unrealizedPL = 0;
        if (segKey === '' || segKey === 'combined' || segKey === 'equity') {
            const holdings = (await HoldingsModel.find(
                segKey === 'equity' ? { productType: 'CNC' } : {}
            )).map(withLiveLtp);
            unrealizedPL = holdings.reduce((s, h) => s + (h.ltp - h.avgPrice) * h.quantity, 0);
        }

        const otherCreditsDebits = 0;
        const netRealizedPL = parseFloat((summary.totalRealizedPL - summary.totalCharges + otherCreditsDebits).toFixed(2));

        res.status(200).json({
            summary: {
                realizedPL:        parseFloat((summary.totalRealizedPL || 0).toFixed(2)),
                unrealizedPL:      parseFloat(unrealizedPL.toFixed(2)),
                chargesAndTaxes:   parseFloat((summary.totalCharges || 0).toFixed(2)),
                otherCreditsDebits,
                netRealizedPL,
                winningTrades:     summary.winningTrades || 0,
                losingTrades:      summary.losingTrades  || 0,
            },
            trades: records.map(r => ({
                stockSymbol:   r.symbol,
                tradeDate:     r.tradeDate,
                quantity:      r.quantity,
                buyValue:      r.buyValue,
                sellValue:     r.sellValue,
                realizedPL:    r.realizedPL,
                realizedPct:   r.realizedPLPct,
                charges:       r.charges,
                netPL:         r.netPL,
                buyAvg:        r.quantity > 0 ? parseFloat((r.buyValue  / r.quantity).toFixed(2)) : 0,
                sellAvg:       r.quantity > 0 ? parseFloat((r.sellValue / r.quantity).toFixed(2)) : 0,
            })),
            totalTrades:  total,
            page:         Number(page),
            totalPages:   Math.ceil(total / Number(limit)),
            lastUpdated:  new Date().toISOString().slice(0, 10),
        });
    } catch (err) {
        res.status(500).json({ message: 'Error fetching P&L records', error: err.message });
    }
});

// POST /pnl/seed — insert imported trade-log records (idempotent via upsert)
app.post('/pnl/seed', async (req, res) => {
    try {
        const { records, clear } = req.body;
        if (!Array.isArray(records) || records.length === 0) {
            return res.status(400).json({ message: 'records array is required' });
        }

        if (clear) {
            await PLRecordModel.deleteMany({ source: 'import' });
        }

        const docs = records.map(r => ({
            tradeDate:     new Date(r.tradeDate),
            symbol:        String(r.symbol).toUpperCase(),
            quantity:      Number(r.quantity),
            buyValue:      Number(r.buyValue),
            sellValue:     Number(r.sellValue),
            realizedPL:    Number(r.realizedPL),
            charges:       Number(r.charges),
            netPL:         Number(r.netPL),
            realizedPLPct: Number(r.realizedPLPct),
            segment:       detectSegment(String(r.symbol)),
            source:        'import',
        }));

        const result = await PLRecordModel.insertMany(docs, { ordered: false });
        res.status(201).json({ message: `Seeded ${result.length} records successfully` });
    } catch (err) {
        res.status(500).json({ message: 'Error seeding P&L records', error: err.message });
    }
});

// GET /pnl/summary — quick aggregate summary from PLRecords
app.get('/pnl/summary', async (req, res) => {
    try {
        const { from, to } = req.query;
        const match = {};
        if (from) match.tradeDate = { $gte: new Date(from) };
        if (to)   match.tradeDate = { ...match.tradeDate, $lte: new Date(to + 'T23:59:59.999Z') };

        const [agg] = await PLRecordModel.aggregate([
            { $match: match },
            { $group: {
                _id: null,
                totalRealizedPL:  { $sum: '$realizedPL' },
                totalCharges:     { $sum: '$charges' },
                totalNetPL:       { $sum: '$netPL' },
                totalTrades:      { $sum: 1 },
                winningTrades:    { $sum: { $cond: [{ $gt: ['$realizedPL', 0] }, 1, 0] } },
                losingTrades:     { $sum: { $cond: [{ $lt: ['$realizedPL', 0] }, 1, 0] } },
            }},
        ]);
        res.status(200).json(agg || { totalRealizedPL: 0, totalCharges: 0, totalNetPL: 0, totalTrades: 0, winningTrades: 0, losingTrades: 0 });
    } catch (err) {
        res.status(500).json({ message: 'Error fetching summary', error: err.message });
    }
});

// ============ P&L CHARGES BREAKDOWN ============
app.get('/pnl/charges', async (req, res) => {
    try {
        const { from, to, segment } = req.query;

        // Real per-component charges aggregated from the seeded trade sheet (PLRecords)
        const query = {};
        if (from) query.tradeDate = { ...query.tradeDate, $gte: new Date(from) };
        if (to)   query.tradeDate = { ...query.tradeDate, $lte: new Date(to + 'T23:59:59.999Z') };
        const segKey = (segment || '').toLowerCase();
        if (segKey && segKey !== 'combined') query.segment = segKey;

        const agg = await PLRecordModel.aggregate([
            { $match: query },
            { $group: {
                _id: null,
                brokerage:       { $sum: '$brokerage' },
                stt:             { $sum: '$stt' },
                exchangeCharges: { $sum: '$exchangeCharges' },
                gst:             { $sum: '$gst' },
                sebiCharges:     { $sum: '$sebiCharges' },
                stampDuty:       { $sum: '$stampDuty' },
                charges:         { $sum: '$charges' },
                turnover:        { $sum: { $add: ['$buyValue', '$sellValue'] } },
                trades:          { $sum: 1 },
            }},
        ]);

        const a = agg[0] || { brokerage:0, stt:0, exchangeCharges:0, gst:0, sebiCharges:0, stampDuty:0, charges:0, turnover:0, trades:0 };
        const r2 = (n) => parseFloat((n || 0).toFixed(2));

        // Total of real components; fall back to stored `charges` sum if components are empty
        const componentSum = a.brokerage + a.stt + a.exchangeCharges + a.gst + a.sebiCharges + a.stampDuty;
        const total = componentSum > 0 ? componentSum : a.charges;

        res.status(200).json({
            breakdown: [
                { label: 'Brokerage',        amount: r2(a.brokerage)       },
                { label: 'STT/CTT',          amount: r2(a.stt)             },
                { label: 'Exchange charges', amount: r2(a.exchangeCharges) },
                { label: 'GST',              amount: r2(a.gst)             },
                { label: 'SEBI charges',     amount: r2(a.sebiCharges)     },
                { label: 'Stamp duty',       amount: r2(a.stampDuty)       },
            ],
            total:    r2(total),
            turnover: r2(a.turnover),
            trades:   a.trades,
        });
    } catch (err) {
        res.status(500).json({ message: 'Error fetching charges breakdown', error: err.message });
    }
});

// ============ P&L MONTHLY BREAKDOWN ============
app.get('/pnl/monthly-breakdown', async (req, res) => {
    try {
        const { from, to, segment, initialBalance = '34000000' } = req.query;

        const match = {};
        if (from) match.tradeDate = { $gte: new Date(from) };
        if (to)   match.tradeDate = { ...match.tradeDate, $lte: new Date(to + 'T23:59:59.999Z') };
        const segKey = (segment || '').toLowerCase();
        if (segKey && segKey !== 'combined') match.segment = segKey;

        const agg = await PLRecordModel.aggregate([
            { $match: match },
            { $group: {
                _id: { year: { $year: '$tradeDate' }, month: { $month: '$tradeDate' } },
                realizedPL:  { $sum: '$realizedPL' },
                charges:     { $sum: '$charges' },
                netPL:       { $sum: '$netPL' },
                turnover:    { $sum: { $add: ['$buyValue', '$sellValue'] } },
                tradeCount:  { $sum: 1 },
                winTrades:   { $sum: { $cond: [{ $gt: ['$realizedPL', 0] }, 1, 0] } },
                lossTrades:  { $sum: { $cond: [{ $lt: ['$realizedPL', 0] }, 1, 0] } },
            }},
            { $sort: { '_id.year': 1, '_id.month': 1 } },
        ]);

        let runningBalance = Number(initialBalance);
        const months = agg.map(m => {
            const openingBalance = parseFloat(runningBalance.toFixed(2));
            const realizedPL     = parseFloat((m.realizedPL || 0).toFixed(2));
            const charges        = parseFloat((m.charges    || 0).toFixed(2));
            const netPL          = parseFloat((m.netPL      || 0).toFixed(2));
            const closingBalance = parseFloat((openingBalance + netPL).toFixed(2));
            runningBalance = closingBalance;

            return {
                month:           `${m._id.year}-${String(m._id.month).padStart(2, '0')}`,
                openingBalance,
                realizedPL,
                charges,
                netPL,
                closingBalance,
                turnover:    parseFloat((m.turnover    || 0).toFixed(2)),
                tradeCount:  m.tradeCount,
                winTrades:   m.winTrades,
                lossTrades:  m.lossTrades,
            };
        });

        const totalNetPL     = parseFloat(months.reduce((s, m) => s + m.netPL, 0).toFixed(2));
        const totalCharges   = parseFloat(months.reduce((s, m) => s + m.charges, 0).toFixed(2));
        const totalRealizedPL= parseFloat(months.reduce((s, m) => s + m.realizedPL, 0).toFixed(2));
        const totalTrades    = months.reduce((s, m) => s + m.tradeCount, 0);
        const totalTurnover  = parseFloat(months.reduce((s, m) => s + m.turnover, 0).toFixed(2));

        res.json({
            months,
            initialBalance: Number(initialBalance),
            finalBalance:   parseFloat(runningBalance.toFixed(2)),
            totals: { totalNetPL, totalCharges, totalRealizedPL, totalTrades, totalTurnover },
        });
    } catch (err) {
        res.status(500).json({ message: 'Error fetching monthly breakdown', error: err.message });
    }
});

// ============ TAX P&L ============
// POST /tax-pnl/seed-equity — adds sample CNC equity trades for STCG/LTCG demo
// SECURITY: restricted to development only — destructive (deletes all CNC trades)
app.post('/tax-pnl/seed-equity', async (req, res) => {
    if (process.env.NODE_ENV === 'production') {
        return res.status(403).json({ message: 'Seed endpoint disabled in production' });
    }
    try {
        // Remove old equity trades first
        await TradeModel.deleteMany({ productType: 'CNC' });

        const equityTrades = [
            // STCG trades (held < 365 days) — FY 2025-26
            { sym: 'RELIANCE', qty: 50, buyPrice: 2450.00, sellPrice: 2780.50, buyDate: '2025-06-10', sellDate: '2025-12-15', charges: 320 },
            { sym: 'INFY',     qty: 100, buyPrice: 1380.00, sellPrice: 1520.00, buyDate: '2025-08-05', sellDate: '2026-01-20', charges: 410 },
            { sym: 'TCS',      qty: 30,  buyPrice: 3900.00, sellPrice: 4210.00, buyDate: '2025-09-12', sellDate: '2026-03-08', charges: 290 },
            { sym: 'HDFCBANK', qty: 80,  buyPrice: 1620.00, sellPrice: 1480.00, buyDate: '2025-10-01', sellDate: '2026-02-14', charges: 360 },
            { sym: 'WIPRO',    qty: 200, buyPrice: 420.00,  sellPrice: 510.00,  buyDate: '2025-11-20', sellDate: '2026-04-15', charges: 280 },
            { sym: 'BAJFINANCE',qty:20,  buyPrice: 6800.00, sellPrice: 7350.00, buyDate: '2025-07-18', sellDate: '2026-01-05', charges: 410 },
            { sym: 'SBIN',     qty: 150, buyPrice: 780.00,  sellPrice: 710.00,  buyDate: '2025-12-01', sellDate: '2026-04-10', charges: 260 },
            { sym: 'MARUTI',   qty: 15,  buyPrice: 10200.00,sellPrice: 11500.00,buyDate: '2026-01-08', sellDate: '2026-05-25', charges: 330 },

            // LTCG trades (held >= 365 days) — bought before Apr 2025
            { sym: 'ASIANPAINT',qty:40,  buyPrice: 2850.00, sellPrice: 3200.00, buyDate: '2024-03-15', sellDate: '2025-06-20', charges: 380 },
            { sym: 'ITC',      qty: 500, buyPrice: 430.00,  sellPrice: 480.00,  buyDate: '2024-01-10', sellDate: '2025-08-30', charges: 460 },
            { sym: 'TITAN',    qty: 25,  buyPrice: 3200.00, sellPrice: 3650.00, buyDate: '2023-11-05', sellDate: '2025-05-12', charges: 310 },
            { sym: 'NESTLEIND',qty:10,   buyPrice: 22000.00,sellPrice: 24500.00,buyDate: '2024-02-20', sellDate: '2025-07-18', charges: 290 },
            { sym: 'DRREDDY',  qty: 30,  buyPrice: 5400.00, sellPrice: 5100.00, buyDate: '2024-04-08', sellDate: '2025-09-22', charges: 420 },
            { sym: 'SUNPHARMA',qty:60,   buyPrice: 1050.00, sellPrice: 1380.00, buyDate: '2023-12-01', sellDate: '2025-06-05', charges: 340 },
        ];

        const docs = [];
        equityTrades.forEach(t => {
            const buyTime  = new Date(t.buyDate  + 'T09:15:00.000Z');
            const sellTime = new Date(t.sellDate + 'T15:20:00.000Z');
            docs.push({
                stockSymbol: t.sym, quantity: t.qty, price: t.buyPrice,
                side: 'BUY', productType: 'CNC',
                charges: parseFloat((t.charges * 0.3).toFixed(2)),
                totalValue: parseFloat((t.qty * t.buyPrice).toFixed(2)),
                createdAt: buyTime, updatedAt: buyTime,
            });
            docs.push({
                stockSymbol: t.sym, quantity: t.qty, price: t.sellPrice,
                side: 'SELL', productType: 'CNC',
                charges: parseFloat((t.charges * 0.7).toFixed(2)),
                totalValue: parseFloat((t.qty * t.sellPrice).toFixed(2)),
                createdAt: sellTime, updatedAt: sellTime,
            });
        });

        await TradeModel.insertMany(docs, { timestamps: false });
        res.json({ message: `Seeded ${docs.length} equity trade documents`, count: docs.length });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// GET /tax-pnl — STCG/LTCG/F&O/Speculative breakdown
app.get('/tax-pnl', async (req, res) => {
    try {
        const { fy = '2025-26' } = req.query;
        // Validate FY format: must be YYYY-YY (e.g. 2025-26)
        if (!/^\d{4}-\d{2}$/.test(fy)) {
            return res.status(400).json({ message: 'Invalid fy format. Use YYYY-YY (e.g. 2025-26)' });
        }
        const [startYear] = fy.split('-').map(Number);
        if (startYear < 2000 || startYear > 2100) {
            return res.status(400).json({ message: 'FY year out of range' });
        }
        const fyFrom = new Date(`${startYear}-04-01T00:00:00.000Z`);
        const fyTo   = new Date(`${startYear + 1}-03-31T23:59:59.999Z`);

        // Tax rates by FY (changed post-Budget July 2024 for FY 2024-25+)
        const TAX_RATES = startYear >= 2024
            ? { stcg: 20, ltcg: 12.5, ltcgExempt: 125000 }
            : { stcg: 15, ltcg: 10,   ltcgExempt: 100000 };

        // All SELL trades within FY (these are realization events)
        const sells = await TradeModel.find({
            side: 'SELL',
            createdAt: { $gte: fyFrom, $lte: fyTo },
        }).lean().sort({ createdAt: 1 });

        // All BUY trades (need full history for FIFO lot matching)
        const allBuys = await TradeModel.find({ side: 'BUY' }).lean().sort({ createdAt: 1 });

        // Group buys by symbol → FIFO queue
        const buyQueues = {};
        allBuys.forEach(b => {
            if (!buyQueues[b.stockSymbol]) buyQueues[b.stockSymbol] = [];
            buyQueues[b.stockSymbol].push({
                date:  new Date(b.createdAt),
                price: b.price,
                qty:   b.quantity,
                remaining: b.quantity,
                productType: b.productType,
                charges: b.charges || 0,
            });
        });

        // Helper: F&O symbol?
        const isFnO = (sym, pt) => pt === 'NRML' && /^(NIFTY|BANKNIFTY|SENSEX|FINNIFTY|MIDCPNIFTY|\w+\d+(CE|PE|FUT))/.test(sym);

        const tradeLots = [];  // individual matched lots
        const summaries = {
            stcg:        { realizedPL: 0, charges: 0, trades: 0 },
            ltcg:        { realizedPL: 0, charges: 0, trades: 0 },
            fno:         { realizedPL: 0, charges: 0, trades: 0 },
            speculative: { realizedPL: 0, charges: 0, trades: 0 },
        };

        for (const sell of sells) {
            const sym   = sell.stockSymbol;
            const queue = buyQueues[sym];
            if (!queue || queue.length === 0) continue;

            let remainToMatch = sell.quantity;
            const sellDate    = new Date(sell.createdAt);

            while (remainToMatch > 0 && queue.length > 0) {
                const buy = queue[0];
                if (buy.remaining <= 0) { queue.shift(); continue; }

                const matchQty = Math.min(remainToMatch, buy.remaining);
                buy.remaining -= matchQty;
                remainToMatch -= matchQty;

                const buyDate     = buy.date;
                const holdingDays = Math.floor((sellDate - buyDate) / 86400000);
                const pnlAmt      = parseFloat(((sell.price - buy.price) * matchQty).toFixed(2));
                const charges     = parseFloat(((buy.charges + sell.charges) * (matchQty / sell.quantity)).toFixed(2));

                // Categorize — use both buy and sell productType for accuracy
                const effectivePT = (sell.productType === 'MIS' || buy.productType === 'MIS') ? 'MIS' : sell.productType;
                let category;
                if (effectivePT === 'MIS') {
                    category = 'speculative';
                } else if (isFnO(sym, sell.productType) || isFnO(sym, buy.productType)) {
                    category = 'fno';
                } else if (holdingDays >= 365) {
                    category = 'ltcg';
                } else {
                    category = 'stcg';
                }

                summaries[category].realizedPL += pnlAmt;
                summaries[category].charges    += charges;
                summaries[category].trades     += 1;

                tradeLots.push({
                    stockSymbol:  sym,
                    category,
                    buyDate:      buyDate.toISOString().slice(0, 10),
                    sellDate:     sellDate.toISOString().slice(0, 10),
                    holdingDays,
                    qty:          matchQty,
                    buyPrice:     buy.price,
                    sellPrice:    sell.price,
                    buyValue:     parseFloat((buy.price * matchQty).toFixed(2)),
                    sellValue:    parseFloat((sell.price * matchQty).toFixed(2)),
                    realizedPL:   pnlAmt,
                    charges:      parseFloat(charges.toFixed(2)),
                    netPL:        parseFloat((pnlAmt - charges).toFixed(2)),
                    productType:  sell.productType,
                });

                if (buy.remaining <= 0) queue.shift();
            }
            // FIFO warning: sell qty exceeded available buy history
            if (remainToMatch > 0) {
                console.warn(`[tax-pnl] Unmatched sell qty ${remainToMatch} for ${sym} — missing buy history or short position`);
            }
        }

        // Round summaries
        Object.keys(summaries).forEach(k => {
            summaries[k].realizedPL = parseFloat(summaries[k].realizedPL.toFixed(2));
            summaries[k].charges    = parseFloat(summaries[k].charges.toFixed(2));
            summaries[k].netPL      = parseFloat((summaries[k].realizedPL - summaries[k].charges).toFixed(2));
        });

        // Tax computation — rates determined by TAX_RATES selected above based on FY
        const { stcg: STCG_RATE, ltcg: LTCG_RATE, ltcgExempt: LTCG_EXEMPT } = TAX_RATES;

        const stcgTaxable = Math.max(0, summaries.stcg.realizedPL);
        const ltcgTaxable = Math.max(0, summaries.ltcg.realizedPL - LTCG_EXEMPT);

        const taxEstimate = {
            stcg: {
                rate: STCG_RATE,
                taxable: stcgTaxable,
                tax:     parseFloat((stcgTaxable * STCG_RATE / 100).toFixed(2)),
                note:    `${STCG_RATE}% on equity gains held < 12 months`,
            },
            ltcg: {
                rate:     LTCG_RATE,
                taxable:  ltcgTaxable,
                tax:      parseFloat((ltcgTaxable * LTCG_RATE / 100).toFixed(2)),
                exemption: LTCG_EXEMPT,
                note:     `${LTCG_RATE}% on equity gains held > 12 months (₹${(LTCG_EXEMPT/100000).toFixed(2)}L exempt)`,
            },
            fno: {
                note: 'Taxed as non-speculative business income at slab rate',
                taxable: summaries.fno.realizedPL,
            },
            speculative: {
                note: 'Taxed as speculative business income at slab rate',
                taxable: summaries.speculative.realizedPL,
            },
            totalDirectTax: parseFloat(
                ((stcgTaxable * STCG_RATE / 100) + (ltcgTaxable * LTCG_RATE / 100)).toFixed(2)
            ),
        };

        tradeLots.sort((a, b) => new Date(b.sellDate) - new Date(a.sellDate));

        res.json({
            fy,
            fyFrom: fyFrom.toISOString().slice(0, 10),
            fyTo:   fyTo.toISOString().slice(0, 10),
            summaries,
            taxEstimate,
            trades: tradeLots,
            totalTrades: tradeLots.length,
        });
    } catch (err) {
        console.error('[tax-pnl]', err);
        res.status(500).json({ message: 'Failed to compute Tax P&L. Please try again.' });
    }
});

// ============ WALLET ============
app.get('/wallet', async (req, res) => {
    try {
        // Atomic get-or-create: the previous find-then-conditionally-create
        // pattern had a TOCTOU window — two concurrent requests hitting an
        // empty wallet collection could both pass `!wallet` before either
        // saved, creating two wallet documents (every other route's blind
        // `findOne({})` would then non-deterministically pick either one).
        // `findOneAndUpdate` + upsert does the check-and-create in one
        // atomic op instead of two round trips.
        let wallet = await WalletModel.findOneAndUpdate(
            {},
            { $setOnInsert: { balance: 100000, usedMargin: 0, blockedMargin: 0, availableMargin: 100000 } },
            { upsert: true, new: true }
        );
        // Blocked margin (funds reserved by resting PENDING orders) is
        // recomputed fresh on every read so it can never drift.
        wallet = await orderEngine.recomputeBlockedMargin(wallet);
        res.status(200).json(wallet);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching wallet', error: err.message });
    }
});

// ============ FUND TRANSACTIONS ============
app.get('/funds', async (req, res) => {
    try {
        const fundTxs = await FundTransactionModel.find({}).sort({ createdAt: -1 });
        res.status(200).json(fundTxs);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching fund transactions', error: err.message });
    }
});

app.post('/funds/deposit', async (req, res) => {
    const { amount, method, upiApp } = req.body;
    if (!amount || amount <= 0) {
        return res.status(400).json({ message: 'Invalid amount' });
    }

    try {
        // Atomic get-or-create — see /wallet route for why the previous
        // find-then-conditionally-create pattern was a TOCTOU risk.
        let wallet = await WalletModel.findOneAndUpdate(
            {},
            { $setOnInsert: { balance: 100000, usedMargin: 0, blockedMargin: 0, availableMargin: 100000 } },
            { upsert: true, new: true }
        );

        wallet.balance += Number(amount);
        // Must include blockedMargin like every other wallet-write path
        // (recomputeBlockedMargin, executeOrder, etc.) — omitting it here
        // silently "unblocked" funds already reserved by resting pending
        // orders every time a user deposited or withdrew.
        wallet.availableMargin = Math.max(0, wallet.balance - wallet.usedMargin - (wallet.misMargin || 0) - (wallet.optionMargin || 0) - (wallet.blockedMargin || 0));
        await wallet.save();

        const txn = new FundTransactionModel({
            type: 'DEPOSIT',
            amount: Number(amount),
            status: 'SUCCESS',
            method: (method || 'NETBANKING').toUpperCase() === 'UPI' ? 'UPI' : 'NETBANKING',
            upiApp: upiApp || null,
            reference: `UTR${Date.now()}${Math.floor(Math.random() * 1000)}`,
        });
        await txn.save();
        cacheMemory.invalidateWallet();

        io.emit('walletUpdated', { wallet: wallet.toObject(), transaction: txn });
        res.status(200).json({ message: 'Deposit successful', wallet, transaction: txn });
    } catch (err) {
        res.status(500).json({ message: 'Error processing deposit', error: err.message });
    }
});

app.post('/funds/withdraw', async (req, res) => {
    const { amount } = req.body;
    if (!amount || amount <= 0) {
        return res.status(400).json({ message: 'Invalid amount' });
    }

    try {
        let wallet = await WalletModel.findOne({});
        if (!wallet) {
            return res.status(400).json({ message: 'No wallet found. Add funds first.' });
        }

        if (wallet.availableMargin < Number(amount)) {
            return res.status(400).json({ message: 'Insufficient available balance' });
        }

        wallet.balance -= Number(amount);
        // Same fix as /funds/deposit — must include blockedMargin.
        wallet.availableMargin = Math.max(0, wallet.balance - wallet.usedMargin - (wallet.misMargin || 0) - (wallet.optionMargin || 0) - (wallet.blockedMargin || 0));
        await wallet.save();
        cacheMemory.invalidateWallet();

        const txn = new FundTransactionModel({
            type: 'WITHDRAW',
            amount: Number(amount),
            status: 'SUCCESS',
            method: 'BANK',
            reference: `WDR${Date.now()}${Math.floor(Math.random() * 1000)}`,
        });
        await txn.save();

        io.emit('walletUpdated', { wallet: wallet.toObject(), transaction: txn });
        res.status(200).json({ message: 'Withdrawal successful', wallet, transaction: txn });
    } catch (err) {
        res.status(500).json({ message: 'Error processing withdrawal', error: err.message });
    }
});

// ============ WATCHLIST (Served from RAM Cache) ============
app.get('/watchlists', async (req, res) => {
    try {
        const watchlists = await cacheMemory.getWatchlists();
        res.status(200).json(watchlists);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching watchlists', error: err.message });
    }
});

app.post('/watchlists', async (req, res) => {
    const { name } = req.body;
    if (!name) {
        return res.status(400).json({ message: 'Watchlist name is required' });
    }

    try {
        const watchlist = new WatchlistModel({ name, stocks: [] });
        await watchlist.save();
        cacheMemory.invalidateWatchlists();
        res.status(201).json(watchlist);
    } catch (err) {
        res.status(500).json({ message: 'Error creating watchlist', error: err.message });
    }
});

app.post('/watchlists/:id/stock', async (req, res) => {
    const { id } = req.params;
    const { stockSymbol } = req.body;

    if (!stockSymbol) {
        return res.status(400).json({ message: 'stockSymbol is required' });
    }

    try {
        const watchlist = await WatchlistModel.findById(id);
        if (!watchlist) {
            return res.status(404).json({ message: 'Watchlist not found' });
        }

        const symbol = stockSymbol.toUpperCase();
        if (!watchlist.stocks.includes(symbol)) {
            watchlist.stocks.push(symbol);
            await watchlist.save();
            cacheMemory.invalidateWatchlists();
        }

        // Start streaming live prices for this symbol right away
        if (marketDataService.trackSymbol(symbol)) {
            marketDataService.fetchAllStockPrices().catch(() => {});
        }

        res.status(200).json(watchlist);
    } catch (err) {
        res.status(500).json({ message: 'Error adding stock to watchlist', error: err.message });
    }
});

app.delete('/watchlists/:id/stock/:symbol', async (req, res) => {
    const { id, symbol } = req.params;

    try {
        const watchlist = await WatchlistModel.findById(id);
        if (!watchlist) {
            return res.status(404).json({ message: 'Watchlist not found' });
        }

        watchlist.stocks = watchlist.stocks.filter(s => s !== symbol.toUpperCase());
        await watchlist.save();
        cacheMemory.invalidateWatchlists();

        res.status(200).json(watchlist);
    } catch (err) {
        res.status(500).json({ message: 'Error removing stock from watchlist', error: err.message });
    }
});

app.delete('/watchlists/:id', async (req, res) => {
    const { id } = req.params;

    try {
        await WatchlistModel.findByIdAndDelete(id);
        cacheMemory.invalidateWatchlists();
        res.status(200).json({ message: 'Watchlist deleted' });
    } catch (err) {
        res.status(500).json({ message: 'Error deleting watchlist', error: err.message });
    }
});

// ============ STOCK SEARCH ============
const NSE_STOCKS = [
    { symbol: "RELIANCE", name: "Reliance Industries Ltd", sector: "Oil & Gas" },
    { symbol: "TCS", name: "Tata Consultancy Services Ltd", sector: "IT" },
    { symbol: "HDFCBANK", name: "HDFC Bank Ltd", sector: "Banking" },
    { symbol: "INFY", name: "Infosys Ltd", sector: "IT" },
    { symbol: "ICICIBANK", name: "ICICI Bank Ltd", sector: "Banking" },
    { symbol: "HINDUNILVR", name: "Hindustan Unilever Ltd", sector: "FMCG" },
    { symbol: "KOTAKBANK", name: "Kotak Mahindra Bank Ltd", sector: "Banking" },
    { symbol: "SBIN", name: "State Bank of India", sector: "Banking" },
    { symbol: "BHARTIARTL", name: "Bharti Airtel Ltd", sector: "Telecom" },
    { symbol: "ITC", name: "ITC Ltd", sector: "FMCG" },
    { symbol: "LT", name: "Larsen & Toubro Ltd", sector: "Construction" },
    { symbol: "WIPRO", name: "Wipro Ltd", sector: "IT" },
    { symbol: "AXISBANK", name: "Axis Bank Ltd", sector: "Banking" },
    { symbol: "SUNPHARMA", name: "Sun Pharmaceutical Industries Ltd", sector: "Pharma" },
    { symbol: "M&M", name: "Mahindra & Mahindra Ltd", sector: "Automobile" },
    { symbol: "TITAN", name: "Titan Company Ltd", sector: "Consumer" },
    { symbol: "ADANIENT", name: "Adani Enterprises Ltd", sector: "Diversified" },
    { symbol: "ADANIPORTS", name: "Adani Ports and Special Economic Zone Ltd", sector: "Infrastructure" },
    { symbol: "NTPC", name: "NTPC Ltd", sector: "Power" },
    { symbol: "MARUTI", name: "Maruti Suzuki India Ltd", sector: "Automobile" },
    { symbol: "POWERGRID", name: "Power Grid Corporation of India Ltd", sector: "Power" },
    { symbol: "TATAMOTORS", name: "Tata Motors Ltd", sector: "Automobile" },
    { symbol: "HCLTECH", name: "HCL Technologies Ltd", sector: "IT" },
    { symbol: "TATASTEEL", name: "Tata Steel Ltd", sector: "Metal" },
    { symbol: "ULTRACEMCO", name: "UltraTech Cement Ltd", sector: "Cement" },
    { symbol: "ASIANPAINT", name: "Asian Paints Ltd", sector: "Consumer" },
    { symbol: "BAJFINANCE", name: "Bajaj Finance Ltd", sector: "Finance" },
    { symbol: "NESTLEIND", name: "Nestle India Ltd", sector: "FMCG" },
    { symbol: "ONGC", name: "Oil & Natural Gas Corporation Ltd", sector: "Oil & Gas" },
    { symbol: "JSWSTEEL", name: "JSW Steel Ltd", sector: "Metal" },
    { symbol: "TECHM", name: "Tech Mahindra Ltd", sector: "IT" },
    { symbol: "DIVISLAB", name: "Divi's Laboratories Ltd", sector: "Pharma" },
    { symbol: "CIPLA", name: "Cipla Ltd", sector: "Pharma" },
    { symbol: "DRREDDY", name: "Dr. Reddy's Laboratories Ltd", sector: "Pharma" },
    { symbol: "GRASIM", name: "Grasim Industries Ltd", sector: "Cement" },
    { symbol: "HDFCLIFE", name: "HDFC Life Insurance Company Ltd", sector: "Insurance" },
    { symbol: "SBILIFE", name: "SBI Life Insurance Company Ltd", sector: "Insurance" },
    { symbol: "BPCL", name: "Bharat Petroleum Corporation Ltd", sector: "Oil & Gas" },
    { symbol: "BAJAJFINSV", name: "Bajaj Finserv Ltd", sector: "Finance" },
    { symbol: "TATAPOWER", name: "Tata Power Company Ltd", sector: "Power" },
    { symbol: "KPITTECH", name: "KPIT Technologies Ltd", sector: "IT" },
    { symbol: "COALINDIA", name: "Coal India Ltd", sector: "Mining" },
    { symbol: "EICHERMOT", name: "Eicher Motors Ltd", sector: "Automobile" },
    { symbol: "BRITANNIA", name: "Britannia Industries Ltd", sector: "FMCG" },
    { symbol: "HEROMOTOCO", name: "Hero MotoCorp Ltd", sector: "Automobile" },
    { symbol: "HINDALCO", name: "Hindalco Industries Ltd", sector: "Metal" },
    { symbol: "APOLLOHOSP", name: "Apollo Hospitals Enterprise Ltd", sector: "Healthcare" },
    { symbol: "INDUSINDBK", name: "IndusInd Bank Ltd", sector: "Banking" },
    { symbol: "BAJAJ-AUTO", name: "Bajaj Auto Ltd", sector: "Automobile" },
    { symbol: "SHREECEM", name: "Shree Cement Ltd", sector: "Cement" },
];

// Searches the full NSE equity universe (Dhan scrip master ≈ 2000+ symbols),
// falling back to the curated list if the scrip master hasn't loaded.
app.get('/market/search', (req, res) => {
    const { q } = req.query;
    if (!q) {
        return res.status(400).json({ message: 'Search query (q) is required' });
    }

    const query = q.toUpperCase();
    const curated = NSE_STOCKS.filter(stock =>
        stock.symbol.includes(query) || stock.name.toUpperCase().includes(query)
    );

    const scripHits = dhanDataService.searchScrips(query, 25)
        .filter(hit => !curated.some(c => c.symbol === hit.symbol))
        .map(hit => ({ symbol: hit.symbol, name: hit.name, sector: null }));

    res.status(200).json([...curated, ...scripHits].slice(0, 25));
});

app.get('/market/stocks', (req, res) => {
    res.status(200).json(NSE_STOCKS);
});

// ============ PRICE ALERTS ============
app.get('/alerts', async (req, res) => {
    try {
        const alerts = await PriceAlertModel.find({});
        res.status(200).json(alerts);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching alerts', error: err.message });
    }
});

// Plain price alerts AND GTT orders both live here — GTT is just an alert
// with gtt:true plus order details, evaluated by orderEngine.evaluateAlerts()
// on every market tick and turned into a real order when triggered.
app.post('/alerts', async (req, res) => {
    const {
        stockSymbol, targetPrice, condition,
        gtt, side, quantity, limitPrice, productType,
        triggerType, ocoTargetPrice, ocoCondition,
    } = req.body;
    if (!stockSymbol || !targetPrice || !condition) {
        return res.status(400).json({ message: 'Missing required fields: stockSymbol, targetPrice, condition' });
    }
    if (gtt && (!side || !quantity || !limitPrice)) {
        return res.status(400).json({ message: 'GTT orders require side, quantity, and limitPrice' });
    }
    if (triggerType === 'oco' && (!ocoTargetPrice || !ocoCondition)) {
        return res.status(400).json({ message: 'OCO GTTs require ocoTargetPrice and ocoCondition' });
    }

    try {
        const alert = new PriceAlertModel({
            stockSymbol: stockSymbol.toUpperCase(),
            targetPrice: Number(targetPrice),
            condition,
            gtt: !!gtt,
            side: gtt ? side : null,
            quantity: gtt ? Number(quantity) : null,
            limitPrice: gtt ? Number(limitPrice) : null,
            productType: gtt ? (productType || 'CNC') : 'CNC',
            triggerType: triggerType === 'oco' ? 'oco' : 'single',
            ocoTargetPrice: triggerType === 'oco' ? Number(ocoTargetPrice) : null,
            ocoCondition: triggerType === 'oco' ? ocoCondition : null,
        });
        await alert.save();
        orderEngine.notifyNewActiveAlert();
        res.status(201).json(alert);
    } catch (err) {
        res.status(500).json({ message: 'Error creating alert', error: err.message });
    }
});

app.delete('/alerts/:id', async (req, res) => {
    try {
        await PriceAlertModel.findByIdAndDelete(req.params.id);
        res.status(200).json({ message: 'Alert deleted' });
    } catch (err) {
        res.status(500).json({ message: 'Error deleting alert', error: err.message });
    }
});

// ============ CORPORATE ACTIONS (dividend / split / bonus) ============
// No free live NSE corporate-actions feed exists, so this is a curated
// calendar (seeded below) that gets applied to matching holdings once its
// ex-date passes — same day-prep job that handles T1/MIS/options settlement.
app.get('/corporate-actions', async (req, res) => {
    try {
        const actions = await CorporateActionModel.find({}).sort({ exDate: -1 });
        res.status(200).json(actions);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching corporate actions', error: err.message });
    }
});

app.post('/corporate-actions', async (req, res) => {
    const { stockSymbol, type, exDate, dividendPerShare, ratio } = req.body;
    if (!stockSymbol || !type || !exDate) {
        return res.status(400).json({ message: 'Missing required fields: stockSymbol, type, exDate' });
    }
    try {
        const action = new CorporateActionModel({
            stockSymbol: stockSymbol.toUpperCase(), type, exDate: new Date(exDate),
            dividendPerShare: dividendPerShare != null ? Number(dividendPerShare) : null,
            ratio: ratio != null ? Number(ratio) : null,
        });
        await action.save();
        res.status(201).json(action);
    } catch (err) {
        res.status(500).json({ message: 'Error creating corporate action', error: err.message });
    }
});

// Applies every due-and-unapplied corporate action to matching holdings.
// Idempotent — actions are flagged `applied` so re-running is a no-op.
async function applyDueCorporateActions() {
    const due = await CorporateActionModel.find({ applied: false, exDate: { $lte: new Date() } });
    if (due.length === 0) return 0;

    const wallet = await WalletModel.findOne({});
    let dividendCredit = 0;

    for (const action of due) {
        const holdings = await HoldingsModel.find({ stockSymbol: action.stockSymbol });
        for (const holding of holdings) {
            if (action.type === 'DIVIDEND' && action.dividendPerShare) {
                dividendCredit += action.dividendPerShare * holding.quantity;
            } else if ((action.type === 'SPLIT' || action.type === 'BONUS') && action.ratio > 1) {
                const newQty = Math.round(holding.quantity * action.ratio);
                holding.avgPrice = Math.round((holding.avgPrice * holding.quantity / newQty) * 100) / 100;
                holding.quantity = newQty;
                // Bonus/split shares inherit the parent lot's settlement state
                holding.t1Quantity = Math.round((holding.t1Quantity || 0) * action.ratio);
                await holding.save();
            }
        }
        action.applied = true;
        action.appliedAt = new Date();
        await action.save();
    }

    if (wallet && dividendCredit !== 0) {
        wallet.balance += Math.round(dividendCredit * 100) / 100;
        wallet.availableMargin = Math.max(0, wallet.balance - wallet.usedMargin - (wallet.misMargin || 0) - (wallet.optionMargin || 0) - (wallet.blockedMargin || 0));
        await wallet.save();
    }
    if (ioInstance) ioInstance.emit('corporateActionsApplied', { count: due.length, dividendCredit });
    return due.length;
}

app.post('/corporate-actions/apply', async (req, res) => {
    try {
        const count = await applyDueCorporateActions();
        res.json({ message: `Applied ${count} corporate action(s)` });
    } catch (err) {
        res.status(500).json({ message: 'Error applying corporate actions', error: err.message });
    }
});

// ============ SEED DATA (optional, one-time) ============
app.post('/seed', async (req, res) => {
    try {
        // Seed wallet with consistent financial picture:
        // Opening balance ₹97.33 Lakh (Nov 1) → additional ₹1.20 Cr deposit →
        // total ₹2.174 Cr → ₹1.99 Cr used for stock holdings (~-38% today)
        // Remaining liquid cash: ₹2.174 Cr − ₹1.99 Cr = ~₹18.16 Lakh
        // `balance` is total contributed capital (deposits + realized P&L) —
        // every other place in this file computes `availableMargin = balance
        // - usedMargin`, so `balance` must include the money currently
        // parked in holdings, not just the leftover liquid slice. It must
        // equal usedMargin + the liquid cash we want available.
        const LIQUID_CASH = 1816247.35;  // ~₹18.16 Lakh — spendable cash
        const USED_MARGIN = 19949322;    // ₹1.99 Cr — cost of equity holdings
        const TOTAL_BALANCE = LIQUID_CASH + USED_MARGIN; // ~₹2.174 Cr total capital

        let wallet = await WalletModel.findOne({});
        if (!wallet) {
            wallet = new WalletModel({
                balance: TOTAL_BALANCE,
                usedMargin: USED_MARGIN,
                misMargin: 0,
                optionMargin: 0,
                availableMargin: LIQUID_CASH,
            });
            await wallet.save();
        }
        // Always update wallet to correct demo values. misMargin/optionMargin
        // reset to 0 too — this route doesn't clear open MIS/option
        // positions, but the seeded holdings basket has none, so any nonzero
        // value left over here would be stale data from a prior session that
        // the next equity/option fill's formula-based recompute would then
        // silently bake into availableMargin.
        wallet.balance = TOTAL_BALANCE;
        wallet.usedMargin = USED_MARGIN;
        wallet.misMargin = 0;
        wallet.optionMargin = 0;
        wallet.availableMargin = LIQUID_CASH;
        await wallet.save();

        // Fund transactions showing the capital journey — clear & reseed
        await FundTransactionModel.deleteMany({});
        const fundDocs = [
            { type: 'DEPOSIT',  amount: 9765569.35, status: 'SUCCESS', createdAt: new Date('2025-11-01T09:15:00.000Z'), updatedAt: new Date('2025-11-01T09:15:00.000Z') },  // ~₹97.66 Lakh — Nov 1 opening balance
            { type: 'DEPOSIT',  amount: 12000000,   status: 'SUCCESS', createdAt: new Date('2025-06-01T09:15:00.000Z'), updatedAt: new Date('2025-06-01T09:15:00.000Z') },  // ₹1.20 Cr — additional capital for stock purchases
            { type: 'WITHDRAW', amount: 19949322,   status: 'SUCCESS', createdAt: new Date('2025-08-15T10:00:00.000Z'), updatedAt: new Date('2025-08-15T10:00:00.000Z') }, // ₹1.99 Cr — deployed into stock holdings
        ];
        await FundTransactionModel.collection.insertMany(fundDocs);
        console.log('[Seed] Fund transactions: ~₹97.66 Lakh opening + ₹1.20 Cr deposit − ₹1.99 Cr stock purchase');

        // Seed a default watchlist
        let watchlist = await WatchlistModel.findOne({ name: 'Nifty 50' });
        if (!watchlist) {
            watchlist = new WatchlistModel({
                name: 'Nifty 50',
                stocks: ['INFY', 'TCS', 'ONGC', 'RELIANCE', 'WIPRO', 'KPITTECH', 'M&M', 'HDFCBANK', 'SBIN'],
            });
            await watchlist.save();
        }

        // Seed realistic stock holdings — always refresh for consistent demo
        await HoldingsModel.deleteMany({});
        
        const base = new Date();
        const daysAgo = (d) => new Date(base.getTime() - d * 86400000);

        // Scaled-down basket: ~₹1.99 Cr invested, ~-38% overall (₹75.8L loss)
        // — same 16-stock story as before, quantities and LTPs scaled so the
        // total lands in the requested ₹2 Cr invested / 33-40% loss band.
        const fallbackPrices = {
            'UPL': 468.78, 'WIPRO': 431.28, 'AWL': 328.15, 'BANDHANBNK': 178.14,
            'NYKAA': 150.01, 'HINDUNILVR': 2109.51, 'KOTAKBANK': 1593.85,
            'IEX': 131.26, 'LTIM': 4687.79, 'DIVISLAB': 3281.45, 'TECHM': 1125.07,
            'INFY': 1458.32, 'HDFCBANK': 1427.29, 'TATAMOTORS': 924.15,
            'SBIN': 403.34, 'ITC': 194.92
        };

        // 100% Authentic Indian Market History. Target: ~-38% Overall.
        // (`pct` is solved so ltp*(1+pct) reproduces the original avgPrice
        // targets in the comments, after `ltp` itself was scaled down below.)
        const basket = [
            { symbol: 'UPL',        pct: 0.8132, qty: 3050, daysAgo: 283 }, // Buy @ ₹850
            { symbol: 'WIPRO',      pct: 0.6694, qty: 2600, daysAgo: 248 }, // Buy @ ₹720
            { symbol: 'AWL',        pct: 1.5903, qty: 1750, daysAgo: 232 }, // Buy @ ₹850
            { symbol: 'BANDHANBNK', pct: 3.0980, qty: 1750, daysAgo: 317 }, // Buy @ ₹730
            { symbol: 'NYKAA',      pct: 1.7332, qty: 3050, daysAgo: 304 }, // Buy @ ₹410
            { symbol: 'HINDUNILVR', pct: 0.3511, qty: 500,  daysAgo: 219 }, // Buy @ ₹2850
            { symbol: 'KOTAKBANK',  pct: 0.3803, qty: 650,  daysAgo: 195 }, // Buy @ ₹2200
            { symbol: 'IEX',        pct: 1.2855, qty: 3500, daysAgo: 258 }, // Buy @ ₹300
            { symbol: 'LTIM',       pct: 0.5999, qty: 150,  daysAgo: 162 }, // Buy @ ₹7500
            { symbol: 'DIVISLAB',   pct: 0.6456, qty: 150,  daysAgo: 209 }, // Buy @ ₹5400
            { symbol: 'TECHM',      pct: 0.5999, qty: 650,  daysAgo: 293 }, // Buy @ ₹1800
            { symbol: 'INFY',       pct: 0.3371, qty: 850,  daysAgo: 227 }, // Buy @ ₹1950
            { symbol: 'HDFCBANK',   pct: 0.2261, qty: 1100, daysAgo: 156 }, // Buy @ ₹1750
            // Profit Anchors (Bought in June/July 2025 — down-trend survivors)
            { symbol: 'TATAMOTORS', pct: -0.3508, qty: 450,  daysAgo: 385 }, // Buy @ ₹600
            { symbol: 'SBIN',       pct: -0.2562, qty: 850,  daysAgo: 378 }, // Buy @ ₹300
            { symbol: 'ITC',        pct: -0.1791, qty: 2200, daysAgo: 338 }, // Buy @ ₹160
        ];

        const holdingsDocs = basket.map(({ symbol, pct, qty, daysAgo: days }) => {
            const ltp = fallbackPrices[symbol];
            const avgPrice = Math.round(ltp * (1 + pct) * 100) / 100;
            return {
                stockSymbol: symbol,
                quantity: qty,
                avgPrice,
                ltp,
                productType: 'CNC',
                createdAt: daysAgo(days),
                updatedAt: daysAgo(0),
            };
        });

        // Use raw collection insert to preserve custom createdAt dates
        await HoldingsModel.collection.insertMany(holdingsDocs);
        console.log(`[Seed] Inserted ${holdingsDocs.length} holdings`);

        // Seed sample positions if empty
        const positionsCount = await PositionsModel.countDocuments({});
        if (positionsCount === 0) {
            const samplePositions = [
                { stockSymbol: 'EVEREADY', quantity: 2, avgPrice: 316.27, ltp: 312.35, productType: 'MIS', isIntraday: true },
                { stockSymbol: 'JUBLFOOD', quantity: 1, avgPrice: 3124.75, ltp: 3082.65, productType: 'MIS', isIntraday: true },
            ];
            await PositionsModel.insertMany(samplePositions);
        }

        // Seed trade history if empty (drives P&L screen)
        const tradesCount = await TradeModel.countDocuments({});
        if (tradesCount === 0) {
            const base = new Date();
            const daysAgo = (d) => new Date(base.getTime() - d * 86400000);

            const sampleTrades = [
                // Open holdings (BUY only — unrealized)
                { stockSymbol: 'BHARTIARTL', quantity: 2, price: 538.05, side: 'BUY', productType: 'CNC', totalValue: 1076.10, charges: 0.54, createdAt: daysAgo(45) },
                { stockSymbol: 'HDFCBANK',   quantity: 2, price: 1383.40, side: 'BUY', productType: 'CNC', totalValue: 2766.80, charges: 1.38, createdAt: daysAgo(38) },
                { stockSymbol: 'HINDUNILVR', quantity: 1, price: 2335.85, side: 'BUY', productType: 'CNC', totalValue: 2335.85, charges: 1.17, createdAt: daysAgo(32) },
                { stockSymbol: 'INFY',       quantity: 1, price: 1350.50, side: 'BUY', productType: 'CNC', totalValue: 1350.50, charges: 0.68, createdAt: daysAgo(28) },
                { stockSymbol: 'ITC',        quantity: 5, price: 202.00,  side: 'BUY', productType: 'CNC', totalValue: 1010.00, charges: 0.51, createdAt: daysAgo(25) },
                { stockSymbol: 'KPITTECH',   quantity: 5, price: 250.30,  side: 'BUY', productType: 'CNC', totalValue: 1251.50, charges: 0.63, createdAt: daysAgo(21) },
                { stockSymbol: 'SBIN',       quantity: 4, price: 324.35,  side: 'BUY', productType: 'CNC', totalValue: 1297.40, charges: 0.65, createdAt: daysAgo(18) },
                { stockSymbol: 'TATAPOWER',  quantity: 5, price: 104.20,  side: 'BUY', productType: 'CNC', totalValue: 521.00,  charges: 0.26, createdAt: daysAgo(15) },
                { stockSymbol: 'TCS',        quantity: 1, price: 3041.70, side: 'BUY', productType: 'CNC', totalValue: 3041.70, charges: 1.52, createdAt: daysAgo(12) },
                { stockSymbol: 'WIPRO',      quantity: 4, price: 489.30,  side: 'BUY', productType: 'CNC', totalValue: 1957.20, charges: 0.98, createdAt: daysAgo(10) },
                { stockSymbol: 'RELIANCE',   quantity: 1, price: 2193.70, side: 'BUY', productType: 'CNC', totalValue: 2193.70, charges: 1.10, createdAt: daysAgo(8)  },
                // Realized trades (BUY + SELL round trips)
                { stockSymbol: 'TATAMOTORS', quantity: 3, price: 780.00,  side: 'BUY',  productType: 'CNC', totalValue: 2340.00, charges: 1.17, createdAt: daysAgo(60) },
                { stockSymbol: 'TATAMOTORS', quantity: 3, price: 850.00,  side: 'SELL', productType: 'CNC', totalValue: 2550.00, charges: 1.28, createdAt: daysAgo(50) },
                { stockSymbol: 'HCLTECH',    quantity: 2, price: 1200.00, side: 'BUY',  productType: 'CNC', totalValue: 2400.00, charges: 1.20, createdAt: daysAgo(55) },
                { stockSymbol: 'HCLTECH',    quantity: 2, price: 1380.00, side: 'SELL', productType: 'CNC', totalValue: 2760.00, charges: 1.38, createdAt: daysAgo(42) },
                { stockSymbol: 'AXISBANK',   quantity: 5, price: 920.00,  side: 'BUY',  productType: 'CNC', totalValue: 4600.00, charges: 2.30, createdAt: daysAgo(70) },
                { stockSymbol: 'AXISBANK',   quantity: 5, price: 985.00,  side: 'SELL', productType: 'CNC', totalValue: 4925.00, charges: 2.46, createdAt: daysAgo(62) },
                { stockSymbol: 'SUNPHARMA',  quantity: 2, price: 1050.00, side: 'BUY',  productType: 'CNC', totalValue: 2100.00, charges: 1.05, createdAt: daysAgo(90) },
                { stockSymbol: 'SUNPHARMA',  quantity: 2, price: 1140.00, side: 'SELL', productType: 'CNC', totalValue: 2280.00, charges: 1.14, createdAt: daysAgo(75) },
                { stockSymbol: 'NTPC',       quantity: 10, price: 220.00, side: 'BUY',  productType: 'CNC', totalValue: 2200.00, charges: 1.10, createdAt: daysAgo(30) },
                { stockSymbol: 'NTPC',       quantity: 10, price: 195.00, side: 'SELL', productType: 'CNC', totalValue: 1950.00, charges: 0.98, createdAt: daysAgo(20) },
                // Intraday MIS trades
                { stockSymbol: 'EVEREADY',   quantity: 2, price: 316.27, side: 'BUY',  productType: 'MIS', totalValue: 632.54,  charges: 0.32, createdAt: daysAgo(5) },
                { stockSymbol: 'JUBLFOOD',   quantity: 1, price: 3124.75, side: 'BUY', productType: 'MIS', totalValue: 3124.75, charges: 1.56, createdAt: daysAgo(3) },
            ];

            await TradeModel.insertMany(
                sampleTrades.map(t => ({ ...t, orderId: new mongoose.Types.ObjectId() }))
            );
        }

        // Seed a curated corporate-action calendar if empty — one already-due
        // dividend + bonus (demonstrates /corporate-actions/apply immediately)
        // and one future dividend (shows up as pending).
        const corpActionsCount = await CorporateActionModel.countDocuments({});
        if (corpActionsCount === 0) {
            await CorporateActionModel.insertMany([
                { stockSymbol: 'ITC',   type: 'DIVIDEND', exDate: daysAgo(10), dividendPerShare: 6.5 },
                { stockSymbol: 'WIPRO', type: 'BONUS',    exDate: daysAgo(5),  ratio: 2 },
                { stockSymbol: 'HDFCBANK', type: 'DIVIDEND', exDate: new Date(base.getTime() + 15 * 86400000), dividendPerShare: 19 },
            ]);
        }

        res.status(200).json({ message: 'Seed data loaded successfully' });
    } catch (err) {
        res.status(500).json({ message: 'Error seeding data', error: err.message });
    }
});

// ============ LIVE MARKET DATA ============
app.get('/market/live', (req, res) => {
    const prices = marketDataService.getStockPrices();
    res.status(200).json({
        prices,
        lastUpdated: marketDataService.getLastUpdated(),
    });
});

app.get('/market/indexes', (req, res) => {
    const indexes = marketDataService.getIndexData();
    res.status(200).json({
        indexes,
        lastUpdated: marketDataService.getLastUpdated(),
    });
});

app.get('/market/movers', (req, res) => {
    const movers = marketDataService.getMarketMovers();
    res.status(200).json(movers);
});

// ============ IPOs (live from NSE) ============
const axiosLib = require('axios');
let _ipoCache = { at: 0, data: null };

// Curated fallback list if the live source is unreachable
const IPO_FALLBACK = [
    { id: 'f1', company: 'Swiggy Ltd', symbol: 'SWIGGY', type: 'MAIN', price: null, priceRange: '₹340 – ₹371', lot: 40, minAmt: '₹14,840', dates: '23 Jun – 25 Jun 2026', listingDate: '30 Jun 2026', status: 'UPCOMING', subscribed: null, gmp: '+₹22', category: 'Technology' },
    { id: 'f2', company: 'CMR Green Technologies Ltd', symbol: 'CMRGREEN', type: 'MAIN', price: null, priceRange: '₹182 – ₹192', lot: 78, minAmt: '₹14,976', dates: '3 Jun – 5 Jun 2026', listingDate: '10 Jun 2026', status: 'CLOSED', subscribed: '8.7x', gmp: '-₹3', category: 'Green Energy' },
];

function normalizeNseIpo(row, idx, status) {
    const price = (row.issuePrice || '').replace(/Rs\.?\s*/gi, '₹').replace(/\s*to\s*/i, ' – ').trim();
    const isRange = /–|-/.test(price);
    const lot = Number(row.lotSize || row.minBidQuantity || 0) || null;
    return {
        id: `nse-${status}-${idx}`,
        company: row.companyName || row.symbol,
        symbol: row.symbol || '',
        type: (row.series === 'SME' || /SME/i.test(row.series || '')) ? 'SME' : 'MAIN',
        price: isRange ? null : (price || null),
        priceRange: isRange ? price : null,
        lot,
        minAmt: null,
        dates: [row.issueStartDate, row.issueEndDate].filter(Boolean).join(' – '),
        listingDate: row.listingDate || null,
        status: /forth|upcom/i.test(row.status || '') ? 'UPCOMING'
              : /active/i.test(row.status || '') ? 'ONGOING'
              : (status === 'active' ? 'ONGOING' : 'UPCOMING'),
        subscribed: null,
        gmp: null,
        category: null,
    };
}

async function fetchNseIpos() {
    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
        'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.9',
    };
    const refUrl = 'https://www.nseindia.com/market-data/all-upcoming-issues-ipo';
    const prime = await axiosLib.get(refUrl, { headers, timeout: 8000 });
    const cookie = (prime.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const authed = { headers: { ...headers, Cookie: cookie, Referer: refUrl }, timeout: 8000 };

    const [activeRes, upcomingRes] = await Promise.all([
        axiosLib.get('https://www.nseindia.com/api/all-upcoming-issues?category=ipo', authed).catch(() => ({ data: [] })),
        axiosLib.get('https://www.nseindia.com/api/all-upcoming-issues?category=sme', authed).catch(() => ({ data: [] })),
    ]);

    // NSE may return a bare array or { data: [...] }
    const rows = (r) => Array.isArray(r?.data) ? r.data : (r?.data?.data || []);
    const active   = rows(activeRes).map((r, i) => normalizeNseIpo(r, i, 'active'));
    const upcoming = rows(upcomingRes).map((r, i) => normalizeNseIpo(r, i, 'upcoming'));
    // de-dupe by symbol, active wins
    const seen = new Set(active.map(a => a.symbol));
    return [...active, ...upcoming.filter(u => !seen.has(u.symbol))];
}

app.get('/market/ipos', async (req, res) => {
    try {
        // 2-minute cache so we don't hammer NSE on every screen focus
        if (_ipoCache.data && Date.now() - _ipoCache.at < 120000) {
            return res.json({ ipos: _ipoCache.data, source: 'NSE', cached: true, fetchedAt: new Date(_ipoCache.at).toISOString() });
        }
        const ipos = await fetchNseIpos();
        if (ipos.length > 0) {
            _ipoCache = { at: Date.now(), data: ipos };
            return res.json({ ipos, source: 'NSE', cached: false, fetchedAt: new Date().toISOString() });
        }
        res.json({ ipos: IPO_FALLBACK, source: 'fallback', fetchedAt: new Date().toISOString() });
    } catch (err) {
        res.json({ ipos: IPO_FALLBACK, source: 'fallback', error: err.message, fetchedAt: new Date().toISOString() });
    }
});

app.get('/market/quote/:symbol', async (req, res) => {
    const { symbol } = req.params;

    // Real BSE_EQ quote — replaces the old "NSE price minus ~0.01%" fake formula
    if ((req.query.exchange || '').toUpperCase() === 'BSE') {
        const bseQuote = await dhanDataService.fetchDhanBseQuote(symbol.toUpperCase());
        if (!bseQuote) {
            return res.status(404).json({ message: `No BSE data for symbol: ${symbol}` });
        }
        return res.status(200).json(bseQuote);
    }

    let price = marketDataService.getStockPrice(symbol);
    if (!price) {
        // Not in the tracked universe yet — pull it on demand and keep tracking it
        marketDataService.trackSymbol(symbol);
        try {
            const quotes = await dhanDataService.fetchDhanStockQuotes([symbol.toUpperCase()]);
            price = quotes[symbol.toUpperCase()] || null;
        } catch { /* fall through to 404 */ }
    }
    if (!price) {
        return res.status(404).json({ message: `No data for symbol: ${symbol}` });
    }
    res.status(200).json(price);
});

// ============ MARKET DATA STATUS ============
app.get('/market/status', (req, res) => {
    // Dhan is the only live source now (Groww/Yahoo removed), so report that
    // directly instead of liveDataService.getStats(), whose Groww/NSE numbers
    // are stale and misleading once liveDataService is out of the live path.
    res.status(200).json({
        // 'FO' (15:40 close) so the banner doesn't say "closed" while F&O is
        // still trading during the 15:30-15:40 window (extended 2026-08-03).
        isOpen: isMarketOpen('FO'),
        source: marketDataService.getDataSource(),
        lastUpdated: marketDataService.getLastUpdated(),
        liveStats: {
            source: marketDataService.getDataSource(),
            stockSource: 'DHAN_LIVE',
            indexSource: 'DHAN_LIVE',
        },
        indexCount: Object.keys(marketDataService.getIndexData()).length,
        stockCount: Object.keys(marketDataService.getStockPrices()).length,
    });
});

// ============ INDEX CANDLES ============
app.get('/market/index-candles/:indexName', async (req, res) => {
    const indexName = decodeURIComponent(req.params.indexName);
    const { interval = '1d' } = req.query;
    const validIntervals = candleDataService.SUPPORTED_INTERVALS;
    if (!validIntervals.includes(interval)) {
        return res.status(400).json({ message: `Invalid interval. Valid: ${validIntervals.join(', ')}` });
    }
    try {
        const candles = await candleDataService.generateIndexCandles(indexName, interval);
        const indexData = marketDataService.getIndexData();
        const quote = indexData[indexName] || {};
        const candleSource = candleDataService.getCandleSource('index', indexName, interval);
        res.status(200).json({ indexName, interval, candles, quote, candleSource });
    } catch (err) {
        res.status(500).json({ message: 'Error fetching index candles', error: err.message });
    }
});

// Live candles built from tick accumulator (intraday use)
app.get('/market/live-candles/:indexName', (req, res) => {
    const indexName = decodeURIComponent(req.params.indexName);
    const { interval = '5' } = req.query; // interval in minutes
    const intervalMs = parseInt(interval, 10) * 60 * 1000;
    const candles = candleDataService.getLiveCandles(indexName, intervalMs);
    const quote = marketDataService.getIndexData()[indexName] || {};
    res.status(200).json({ indexName, intervalMinutes: parseInt(interval, 10), candles, quote });
});

// ============ OPTION CHAIN ============
// Every NSE/BSE index that actually has a listed option contract.
// NIFTY IT was removed — it has no F&O contract on NSE (index-only, no chain).
const SUPPORTED_INDICES = ['NIFTY 50', 'BANK NIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTY NEXT 50', 'SENSEX', 'BANKEX'];

app.get('/market/optionchain/:symbol', async (req, res) => {
    const rawSymbol = decodeURIComponent(req.params.symbol).toUpperCase();
    const indexName = SUPPORTED_INDICES.find(n => n === rawSymbol || n.replace(' ', '') === rawSymbol.replace(' ', ''));
    if (!indexName) {
        return res.status(400).json({ message: `Unsupported index. Supported: ${SUPPORTED_INDICES.join(', ')}` });
    }
    try {
        // Real NFO chain from Dhan (LTP, OI, IV, greeks); simulated fallback
        const chain = await marketDataService.getOptionChain(indexName, req.query.expiry || null);
        res.status(200).json(chain);
    } catch (err) {
        res.status(500).json({ message: 'Error fetching option chain', error: err.message });
    }
});

// ============ CANCEL ORDER ============
app.delete('/orders/:id', async (req, res) => {
    try {
        const order = await OrdersModel.findById(req.params.id);
        if (!order) {
            return res.status(404).json({ message: 'Order not found' });
        }
        if (order.status === 'EXECUTED') {
            return res.status(400).json({ message: 'Cannot cancel an executed order' });
        }
        order.status = 'CANCELLED';
        await order.save();
        const wallet = await orderEngine.recomputeBlockedMargin();
        io.emit('orderCancelled', { order: order.toObject(), wallet: wallet?.toObject() });
        res.status(200).json({ message: 'Order cancelled', order });
    } catch (err) {
        res.status(500).json({ message: 'Error cancelling order', error: err.message });
    }
});

// ============ CANDLE DATA ============
app.get('/market/candles/:symbol', async (req, res) => {
    const { symbol } = req.params;
    const { interval } = req.query;
    const candleInterval = interval || '1d';

    const validIntervals = candleDataService.SUPPORTED_INTERVALS;
    if (!validIntervals.includes(candleInterval)) {
        return res.status(400).json({ message: `Invalid interval. Valid values: ${validIntervals.join(', ')}` });
    }

    try {
        const candles = await candleDataService.generateCandles(symbol, candleInterval);
        const candleSource = candleDataService.getCandleSource('stock', symbol, candleInterval);
        res.status(200).json({ symbol: symbol.toUpperCase(), interval: candleInterval, candles, candleSource });
    } catch (err) {
        res.status(500).json({ message: 'Error fetching candles', error: err.message });
    }
});

// ============ CHAT ============
app.get('/chat/history', async (req, res) => {
    try {
        const messages = await ChatModel.find({}).sort({ createdAt: -1 }).limit(100);
        res.status(200).json(messages.reverse());
    } catch (err) {
        res.status(500).json({ message: 'Error fetching chat', error: err.message });
    }
});

// ============ HISTORICAL STOCK DATA ============
app.get('/market/history/:symbol', async (req, res) => {
    const { symbol } = req.params;
    const { days } = req.query;
    const numDays = parseInt(days) || 30;
    try {
        const candles = await candleDataService.generateCandles(symbol, '1d');
        const limited = candles.slice(-Math.min(numDays, candles.length));
        res.status(200).json({ symbol: symbol.toUpperCase(), candles: limited });
    } catch (err) {
        res.status(500).json({ message: 'Error fetching history', error: err.message });
    }
});

// ============ SOCKET.IO ============
io.on('connection', async (socket) => {
    console.log('Client connected:', socket.id);

    // Push market data immediately so the client doesn't wait 30s
    socket.emit('marketData', {
        prices: marketDataService.getStockPrices(),
        indexes: marketDataService.getIndexData(),
        movers: marketDataService.getMarketMovers(),
        lastUpdated: marketDataService.getLastUpdated(),
    });

    // Push holdings, positions, wallet instantly on connect so every screen
    // auto-populates without needing a manual pull-to-refresh.
    try {
        const [holdings, positions, wallet] = await Promise.all([
            HoldingsModel.find({}),
            PositionsModel.find({}),
            WalletModel.findOne({}),
        ]);
        socket.emit('initialData', {
            holdings: holdings.map(withLiveLtp),
            positions: positions.map(withLiveLtp),
            wallet: wallet?.toObject(),
        });
    } catch (e) { /* non-fatal */ }

    socket.on('subscribe', (symbols) => {
        if (Array.isArray(symbols)) {
            socket.join(symbols.map(s => s.toUpperCase()));
        }
    });

    // Live Chat
    socket.on('chatMessage', async (data) => {
        const { username, message, room } = data;
        if (!message || !message.trim()) return;
        const chatMsg = new ChatModel({
            username: username || 'Trader',
            message: message.trim(),
            room: room || 'general',
        });
        await chatMsg.save();
        io.emit('chatMessage', chatMsg);
    });

    socket.on('disconnect', () => {
        console.log('Client disconnected:', socket.id);
    });
});

// ─── Smart market-hours detection (defined at top of file) ───────────────────

// ─── Broadcast helpers ────────────────────────────────────────────────────────
function emitMarketData() {
    const indexes = marketDataService.getIndexData();
    for (const [name, d] of Object.entries(indexes)) {
        if (d.ltp > 0) candleDataService.recordTick(name, d.ltp);
    }
    const prices = marketDataService.getStockPrices();
    for (const [symbol, d] of Object.entries(prices)) {
        if (d.ltp > 0) candleDataService.recordTick(symbol, d.ltp);
    }
    const data = {
        prices,
        indexes,
        movers:      marketDataService.getMarketMovers(),
        lastUpdated: marketDataService.getLastUpdated(),
        source:      marketDataService.getDataSource(),
    };
    io.emit('marketData', data);
}

// ─── Dhan Live WebSocket Feed Manager ──────────────────────────────────────────
let dhanFeed = null;
let lastMarketDataEmit = 0;
let pendingMarketDataEmit = null;

function scheduleMarketDataEmit() {
    const now = Date.now();
    // Throttle bulk marketData emits to 250ms to prevent browser DOM lag while maintaining sub-second freshness
    if (now - lastMarketDataEmit >= 250) {
        lastMarketDataEmit = now;
        emitMarketData();
    } else if (!pendingMarketDataEmit) {
        pendingMarketDataEmit = setTimeout(() => {
            pendingMarketDataEmit = null;
            lastMarketDataEmit = Date.now();
            emitMarketData();
        }, 250 - (now - lastMarketDataEmit));
    }
}

function initDhanLiveFeed() {
    if (!dhanDataService.isConfigured()) {
        console.log('[DhanFeed] Credentials not configured — staying on REST polling fallback');
        return;
    }

    try {
        dhanFeed = new DhanFeedService({
            clientId: process.env.DHAN_CLIENT_ID,
            accessToken: process.env.DHAN_ACCESS_TOKEN,

            onTick: (tick) => {
                const updated = marketDataService.updatePriceTick(tick);
                if (!updated) return;

                // 1. Instant sub-50ms volatile emission for individual symbol ticks
                io.volatile.emit('priceTick', {
                    symbol: updated.symbol,
                    isIndex: updated.isIndex,
                    ltp: updated.ltp,
                    change: updated.change,
                    changePercent: updated.changePercent,
                    at: Date.now(),
                });

                // 2. Throttled bulk marketData emit (250ms frame) for existing UI components
                scheduleMarketDataEmit();
            },

            onStatus: ({ status }) => {
                console.log(`[DhanFeed] Status: ${status}`);
            },
        });

        dhanFeed.connect();

        // Subscribe all major indices
        const indexSubscriptions = Object.entries(dhanDataService.INDEX_SECURITY_IDS || {}).map(([, id]) => ({
            segment: 'IDX_I',
            securityId: id,
        }));
        dhanFeed.subscribeTicker(indexSubscriptions);

        // Subscribe all tracked stocks (deduplicated by securityId)
        const tracked = marketDataService.getTrackedSymbols();
        const stockSubscriptions = [];
        const seenSecIds = new Set();
        for (const sym of tracked) {
            const secId = dhanDataService.getSecurityId(sym);
            if (secId && !seenSecIds.has(secId)) {
                seenSecIds.add(secId);
                stockSubscriptions.push({ segment: 'NSE_EQ', securityId: secId });
            }
        }
        if (stockSubscriptions.length > 0) {
            dhanFeed.subscribeTicker(stockSubscriptions);
            console.log(`[DhanFeed] Subscribed ${stockSubscriptions.length} stocks + ${indexSubscriptions.length} indices to WebSocket stream`);
        }

        // Dynamically subscribe any symbol added during runtime
        marketDataService.onTrackSymbol((newSym) => {
            const secId = dhanDataService.getSecurityId(newSym);
            if (secId && dhanFeed && dhanFeed.isConnected()) {
                dhanFeed.subscribeTicker([{ segment: 'NSE_EQ', securityId: secId }]);
                console.log(`[DhanFeed] Dynamically subscribed ${newSym} (SecId: ${secId})`);
            }
        });

        // When token is auto-refreshed, reconnect live feed seamlessly
        dhanAuthService.onTokenUpdated((newToken) => {
            if (dhanFeed) {
                console.log('[DhanAuth] Reconnecting DhanFeed with fresh token...');
                dhanFeed.reconnectWithToken(newToken);
            }
        });
    } catch (err) {
        console.error('[DhanFeed] Failed to initialize live feed:', err.message);
    }
}

// Both intervals below guard against overlapping runs the same way the
// _pnlTickBusy-guarded interval further down already does. `setInterval`
// fires on wall-clock schedule regardless of whether the previous async
// invocation has resolved — without a busy flag, a slow upstream call (Dhan/
// Yahoo) taking longer than the interval period would let two invocations
// of fastTickBroadcast run concurrently, and `evaluatePendingOrders()` could
// then pick up and execute the same resting order twice before the first
// execution's `orderDoc.status = 'EXECUTED'` save commits — a double-fill.
let _fullBroadcastBusy = false;
let _fastTickBusy = false;

// Slow OHLC snapshot — one batched Dhan /marketfeed/quote (stocks + indices)
// for OHLC/previousClose/52W. Runs on boot (seed) and every 15s. The WebSocket
// feed handles real-time LTP movement between these.
async function broadcastMarketData() {
    if (_fullBroadcastBusy) return;
    _fullBroadcastBusy = true;
    try {
        // When WebSocket feed is connected, prices and quotes stream live continuously.
        // Don't hammer Dhan's HTTP /marketfeed/quote endpoint which rate-limits/times out during trading hours.
        if (!dhanFeed || !dhanFeed.isConnected()) {
            await marketDataService.fetchAllStockPrices();
        }
        emitMarketData();
        console.log(`[Broadcast] full | source: ${marketDataService.getDataSource()} | ${new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`);
    } catch (e) {
        console.warn('[Broadcast] Error in broadcastMarketData:', e.message);
    } finally {
        _fullBroadcastBusy = false;
    }
}

// Fast LTP tick loop — when WebSocket feed is connected and healthy, ticks
// arrive continuously via push with sub-100ms latency. If WebSocket drops,
// this seamlessly acts as fallback REST polling every 1s.
async function fastTickBroadcast() {
    if (!isMarketOpen('FO') || _fastTickBusy) return;
    _fastTickBusy = true;
    try {
        // Fallback REST poll only if WebSocket is not connected
        if (!dhanFeed || !dhanFeed.isConnected()) {
            await marketDataService.fastRefresh();
            emitMarketData();
        }

        // Order-engine ticks: fill resting LIMIT/SL/SL-M orders, fire GTT/alerts,
        // and square off MIS positions at 3:20 PM
        try {
            await orderEngine.evaluatePendingOrders();
            await orderEngine.evaluateAlerts();
            await orderEngine.checkSameDayMisSquareOff();
        } catch (e) {
            console.error('[OrderEngine] tick error:', e.message);
        }
    } finally {
        _fastTickBusy = false;
    }
}

// Sync wallet.usedMargin with actual holdings on startup
(async () => {
    try {
        const [holdings, wallet] = await Promise.all([HoldingsModel.find({}), WalletModel.findOne({})]);
        if (wallet && holdings.length > 0) {
            const actualUsed = holdings.reduce((s, h) => s + h.avgPrice * h.quantity, 0);
            wallet.usedMargin      = Math.round(actualUsed);
            wallet.availableMargin = Math.max(0, wallet.balance - wallet.usedMargin - (wallet.misMargin || 0) - (wallet.optionMargin || 0) - (wallet.blockedMargin || 0));
            await wallet.save();
            console.log(`[Wallet] Synced usedMargin = ₹${wallet.usedMargin.toLocaleString('en-IN')} from ${holdings.length} holdings`);
        }
    } catch (e) { console.error('[Wallet] Sync error:', e.message); }
})();

// ─── New trading day preparation ─────────────────────────────────────────────
// Runs once per IST day (on startup + 8:45 AM IST cron), like a broker's BOD job:
//  1. Archives every not-yet-archived trade's realised P&L into the
//     permanent P&L books (PLRecordModel) — trade history + its P&L survive
//     forever, independent of what gets cleared below
//  2. Clears yesterday's orders (the Executed screen starts fresh each day)
//  3. Squares off leftover MIS (intraday) positions at LTP, realizing P&L
//  4. Settles expired option positions at LTP, releasing margin
const cron = require('node-cron');

// Tiny key-value state doc to remember the last prep date across restarts
const AppStateModel = mongoose.model('AppState', new mongoose.Schema({
    key:   { type: String, unique: true },
    value: { type: String },
}, { timestamps: true }));

// TradeModel is the permanent, never-deleted trade log — but the P&L
// reports (/pnl/records, monthly-breakdown, statement download) read from
// PLRecordModel, which historically only held seeded/imported data and was
// never fed from trades actually placed live through the app. This rolls
// every not-yet-archived trade into a permanent per-symbol/day PLRecord
// (FIFO-matched, same method as computeRealizedPnlToday) so live trading
// shows up in the P&L books forever — independent of orders/positions being
// cleared for the new day. `archived` on TradeModel makes this idempotent:
// re-running day-prep (or a multi-day gap) never re-sums the same trade.
function classifySegment(symbol) {
    return /CE$|PE$|FUT$/.test(symbol) ? 'fno' : 'equity';
}

async function archivePastTradesToPLRecords(beforeDate) {
    const trades = await TradeModel.find({ archived: { $ne: true }, createdAt: { $lt: beforeDate } })
        .sort({ createdAt: 1 }).lean();
    if (trades.length === 0) return 0;

    const groups = new Map(); // "day|symbol|productType" -> trades[]
    for (const t of trades) {
        const day = rules.istDateStr(t.createdAt);
        const key = `${day}|${t.stockSymbol}|${t.productType}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(t);
    }

    const docs = [];
    for (const [key, group] of groups) {
        const [day, symbol] = key.split('|');
        const buys  = group.filter(t => t.side === 'BUY');
        const sells = group.filter(t => t.side === 'SELL');
        const buyValue  = buys.reduce((s, t) => s + t.quantity * t.price, 0);
        const sellValue = sells.reduce((s, t) => s + t.quantity * t.price, 0);
        const charges   = Math.round(group.reduce((s, t) => s + (t.charges || 0), 0) * 100) / 100;

        const buyQueue = buys.map(b => ({ price: b.price, remaining: b.quantity }));
        let realizedPL = 0;
        for (const sell of sells) {
            let remain = sell.quantity;
            for (const buy of buyQueue) {
                if (remain <= 0) break;
                if (buy.remaining <= 0) continue;
                const m = Math.min(remain, buy.remaining);
                realizedPL += (sell.price - buy.price) * m;
                buy.remaining -= m;
                remain -= m;
            }
        }
        realizedPL = Math.round(realizedPL * 100) / 100;
        const netPL = Math.round((realizedPL - charges) * 100) / 100;
        const quantity = sells.reduce((s, t) => s + t.quantity, 0) || buys.reduce((s, t) => s + t.quantity, 0);
        const realizedPLPct = buyValue > 0 ? Math.round((realizedPL / buyValue) * 10000) / 100 : 0;

        docs.push({
            tradeDate: new Date(`${day}T09:15:00.000Z`),
            symbol, quantity, buyValue, sellValue, realizedPL, charges, netPL, realizedPLPct,
            segment: classifySegment(symbol), source: 'live',
        });
    }

    await PLRecordModel.insertMany(docs);
    await TradeModel.updateMany({ _id: { $in: trades.map(t => t._id) } }, { $set: { archived: true } });
    return docs.length;
}

async function prepareNewTradingDay(force = false) {
    try {
        const { start, dateStr } = istDayRange();
        const state = await AppStateModel.findOne({ key: 'lastTradingDayPrep' });
        if (!force && state?.value === dateStr) return; // already prepared today

        // 1. Roll every not-yet-archived trade into the permanent P&L books
        // BEFORE anything gets cleared — orders/positions are transient, but
        // the trade history + its realised P&L must survive forever.
        const archivedCount = await archivePastTradesToPLRecords(start);

        // 2. Yesterday's orders vanish (DAY validity — unfilled orders expire at EOD)
        const oldOrders = await OrdersModel.deleteMany({ createdAt: { $lt: start } });

        // 3. Safety-net square-off for any MIS position that somehow survived
        // past the same-day 3:20 PM auto square-off (e.g. server was down).
        const misSquaredOff = await orderEngine.squareOffAllMIS('Day-prep safety-net square-off');

        // 3.5. T1 settlement — quantity bought yesterday-or-earlier is now
        // fully settled into demat and sellable.
        const t1Result = await HoldingsModel.updateMany(
            { t1Date: { $lt: start } },
            { $set: { t1Quantity: 0 } }
        );

        const wallet = await WalletModel.findOne({});

        // 4. Settle expired option positions at their last premium
        const optionPositions = await OptionPositionsModel.find({ expiry: { $lt: dateStr } });
        for (const pos of optionPositions) {
            const ltp = (await getLiveOptionLTP(pos.underlyingSymbol, pos.strikePrice, pos.optionType, pos.expiry)) ?? pos.ltp;
            const sellValue = ltp * pos.quantity;
            const costBasis = pos.avgPremium * pos.quantity;
            await new TradeModel({
                stockSymbol: pos.symbol, quantity: pos.quantity, price: ltp,
                side: 'SELL', productType: 'NRML',
                charges: Math.round(sellValue * 0.001 * 100) / 100, totalValue: sellValue,
            }).save();
            if (wallet) {
                // Release from `optionMargin`, not `usedMargin` — see the
                // WalletSchema comment for why these are now tracked
                // separately.
                wallet.optionMargin = Math.max(0, (wallet.optionMargin || 0) - costBasis);
                wallet.balance     += sellValue - costBasis;
            }
            await recordClosedOptionPosition({
                symbol: pos.symbol, productType: pos.productType || 'NRML', quantity: pos.quantity,
                lots: pos.lots, avgPrice: pos.avgPremium, exitPrice: ltp, pnl: sellValue - costBasis,
                underlyingSymbol: pos.underlyingSymbol, strikePrice: pos.strikePrice, optionType: pos.optionType, expiry: pos.expiry,
            });
            await OptionPositionsModel.deleteOne({ _id: pos._id });
        }

        if (wallet) {
            wallet.availableMargin = Math.max(0, wallet.balance - wallet.usedMargin - (wallet.misMargin || 0) - (wallet.optionMargin || 0) - (wallet.blockedMargin || 0));
            await wallet.save();
        }
        await orderEngine.recomputeBlockedMargin();

        // 5. Apply any corporate actions (dividend/split/bonus) whose ex-date has passed
        const corpActionsApplied = await applyDueCorporateActions();

        await AppStateModel.updateOne(
            { key: 'lastTradingDayPrep' },
            { $set: { value: dateStr } },
            { upsert: true }
        );

        // New session → yesterday's close changed; refresh the candle-derived
        // reference closes that anchor Day's-P&L (fire-and-forget, throttled).
        marketDataService.seedReferenceCloses(marketDataService.getTrackedSymbols()).catch(() => {});

        console.log(`[DayPrep] ${dateStr} ready | trade groups archived to P&L: ${archivedCount} | orders cleared: ${oldOrders.deletedCount} | MIS squared off: ${misSquaredOff} | options settled: ${optionPositions.length} | T1 rolled: ${t1Result.modifiedCount} | corp actions: ${corpActionsApplied}`);
    } catch (e) {
        console.error('[DayPrep] error:', e.message);
    }
}

// 8:45 AM IST every weekday, before market open
cron.schedule('45 8 * * 1-5', () => prepareNewTradingDay(), { timezone: 'Asia/Kolkata' });

// Manual trigger for testing / ops
app.post('/admin/prepare-day', async (req, res) => {
    await prepareNewTradingDay(true);
    res.json({ message: 'Trading day prepared' });
});

// Track every symbol the user already owns or watches so live prices cover them
async function trackPortfolioSymbols() {
    try {
        const [holdings, positions, watchlists] = await Promise.all([
            cacheMemory.getHoldings(),
            cacheMemory.getPositions(),
            cacheMemory.getWatchlists(),
        ]);
        holdings.forEach(h => marketDataService.trackSymbol(h.stockSymbol));
        positions.forEach(p => marketDataService.trackSymbol(p.stockSymbol));
        watchlists.forEach(w => (w.stocks || []).forEach(s => marketDataService.trackSymbol(s)));
    } catch (e) { console.error('[Track] error:', e.message); }
}

// Seed once on boot (so data exists before market open / right after a
// restart), then the 1s tick is the ONLY refresh — a full Dhan snapshot every
// second during market hours. No 30s hard-refresh cycle, no Groww/Yahoo.
(async () => {
    await mongoose.connection.asPromise().catch(() => {});
    // 1. Restore closing snapshot + prime RAM cache in parallel for fast cold starts
    await Promise.all([
        marketDataService.restoreMarketSnapshot(),
        cacheMemory.primeAll(),
    ]);
    await trackPortfolioSymbols();
    // 2. Establish live LTP anchors + start WebSocket feed immediately without waiting
    //    for 56 historical daily-candle calls to complete.
    await marketDataService.fastRefresh();
    await broadcastMarketData();
    initDhanLiveFeed();
    prepareNewTradingDay().catch(e => console.error('[DayPrep] error:', e.message));
    // 3. Refresh authoritative daily-candle previous closes in the background
    //    after a short delay so live LTP/snapshot + WebSocket connect without 429s.
    setTimeout(() => {
        marketDataService.seedReferenceCloses(marketDataService.getTrackedSymbols()).catch(() => {});
    }, 2000).unref();
})();

async function handleShutdown(signal) {
    console.log(`[Server] Received ${signal} — persisting current market closing snapshot...`);
    await marketDataService.persistCurrentMarketState().catch(() => {});
    process.exit(0);
}
// A stray async error (e.g. from a feed socket during token renewal) must not
// take the API + socket.io server down for every connected client.
process.on('unhandledRejection', (reason) => {
    console.error('[Process] Unhandled rejection:', reason && reason.message ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
    console.error('[Process] Uncaught exception:', err && err.stack ? err.stack : err);
});

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));
// Dhan-only, two-tier (no Groww/Yahoo):
//  • fast tick every 1s → LTP endpoint (light, safely sustains 1 req/s) for
//    live price movement + the order engine.
//  • snapshot every 15s → the heavier /marketfeed/quote endpoint (OHLC,
//    previousClose, 52W). Kept slow because quote rate-limits/429s if polled
//    every second and prevClose is constant intraday while high/low only
//    extend gradually. 4 quote calls/min stays well within Dhan's limit.
setInterval(fastTickBroadcast, 1000);
setInterval(broadcastMarketData, 15000);

// Real-time position P&L push: every 1s during market hours, recomputed from
// already-cached prices (no extra Dhan calls) so both equity and option open
// positions re-price continuously without the client ever polling for it.
let _pnlTickBusy = false;
let _cachedRealizedPnlToday = 0;
let _lastRealizedPnlCheck = 0;

setInterval(async () => {
    // 'FO' (15:40 close) — this loop re-prices both equity and option positions.
    if (!isMarketOpen('FO') || _pnlTickBusy) return;
    _pnlTickBusy = true;
    try {
        const now = Date.now();
        // Cache total realized PnL for 30s to avoid expensive trade log scans every second
        if (now - _lastRealizedPnlCheck > 30000) {
            _cachedRealizedPnlToday = await computeTotalRealizedPnlToday().catch(() => _cachedRealizedPnlToday);
            _lastRealizedPnlCheck = now;
        }

        const { dateStr } = istDayRange();
        const [equityPositions, optionPositionsRaw, closedRaw] = await Promise.all([
            PositionsModel.find({}),
            OptionPositionsModel.find({}),
            ClosedPositionModel.find({ dateStr }).sort({ closedAt: -1 }).lean(),
        ]);

        if (equityPositions.length === 0 && optionPositionsRaw.length === 0 && closedRaw.length === 0) {
            io.emit('positionsTick', { positions: [], optionPositions: [], closedPositions: [], totalPnl: _cachedRealizedPnlToday, totalRealizedPnl: _cachedRealizedPnlToday, at: now });
            return;
        }

        const equity = equityPositions.length > 0 ? await Promise.all(equityPositions.map(enrichEquityPosition)) : [];
        const options = optionPositionsRaw.length > 0 ? await enrichOptionPositions(optionPositionsRaw) : [];

        const closed = await Promise.all(closedRaw.map(async (c) => {
            if (c.kind === 'option' && c.underlyingSymbol) {
                const liveLtp = await getLiveOptionLTP(c.underlyingSymbol, c.strikePrice, c.optionType, c.expiry);
                return { ...c, ltp: liveLtp ?? c.exitPrice };
            }
            const live = marketDataService.getStockPrice(c.symbol);
            return { ...c, ltp: live?.ltp ?? c.exitPrice };
        }));

        const totalUnrealizedPnl = equity.reduce((s, p) => s + p.unrealizedPnl, 0) + options.reduce((s, p) => s + p.unrealizedPnl, 0);
        const totalPnl = Math.round((_cachedRealizedPnlToday + totalUnrealizedPnl) * 100) / 100;
        io.emit('positionsTick', { positions: equity, optionPositions: options, closedPositions: closed, totalPnl, totalRealizedPnl: _cachedRealizedPnlToday, at: now });
    } catch { /* next tick */ }
    finally { _pnlTickBusy = false; }
}, 2000);

// ============ DAY POSITIONS (today's F&O trades grouped by symbol) ============
app.get('/positions/day', async (req, res) => {
    try {
        // Today's F&O + intraday trades (IST trading day)
        const { start: startUTC, end: endUTC } = istDayRange();

        const trades = await TradeModel.find({
            createdAt:   { $gte: startUTC, $lte: endUTC },
            productType: { $in: ['NRML', 'MIS'] },
        }).sort({ stockSymbol: 1, createdAt: 1 });

        const map = {};
        trades.forEach(t => {
            if (!map[t.stockSymbol]) {
                map[t.stockSymbol] = {
                    stockSymbol: t.stockSymbol,
                    productType: t.productType,
                    buys:  [],
                    sells: [],
                };
            }
            (t.side === 'BUY' ? map[t.stockSymbol].buys : map[t.stockSymbol].sells).push(t);
        });

        const positions = Object.values(map).map(p => {
            const buyQty    = p.buys.reduce((s, t) => s + t.quantity, 0);
            const sellQty   = p.sells.reduce((s, t) => s + t.quantity, 0);
            const buyValue  = p.buys.reduce((s, t) => s + t.totalValue, 0);
            const sellValue = p.sells.reduce((s, t) => s + t.totalValue, 0);
            const avgBuy    = buyQty  > 0 ? buyValue  / buyQty  : 0;
            const avgSell   = sellQty > 0 ? sellValue / sellQty : 0;
            const matchedQty = Math.min(buyQty, sellQty);
            const realizedPnl = matchedQty > 0 ? (avgSell - avgBuy) * matchedQty : 0;
            const lastSell   = p.sells.length ? p.sells[p.sells.length - 1].price : 0;
            const lastBuy    = p.buys.length  ? p.buys[p.buys.length  - 1].price : 0;

            // Live mark-to-market price; option contracts often aren't in the
            // live feed, so fall back to the last traded price for this contract.
            const live = marketDataService.getStockPrice(p.stockSymbol);
            const ltp  = (live && live.ltp) || lastSell || lastBuy || 0;

            // Net open quantity carries unrealized (mark-to-market) P&L.
            const netQty = buyQty - sellQty;
            let unrealizedPnl = 0;
            if (netQty > 0)      unrealizedPnl = (ltp - avgBuy)  * netQty;   // long open
            else if (netQty < 0) unrealizedPnl = (avgSell - ltp) * (-netQty); // short open

            const totalPnl = realizedPnl + unrealizedPnl;

            return {
                stockSymbol:  p.stockSymbol,
                productType:  p.productType,
                quantity:     buyQty,            // total lots bought (for display)
                netQty,                          // 0 = fully squared off
                avgPrice:     parseFloat(avgBuy.toFixed(2)),
                sellAvg:      parseFloat(avgSell.toFixed(2)),
                ltp:          parseFloat(ltp.toFixed(2)),
                buyQty, sellQty,
                realizedPnl:   parseFloat(realizedPnl.toFixed(2)),
                unrealizedPnl: parseFloat(unrealizedPnl.toFixed(2)),
                pnl:          parseFloat(totalPnl.toFixed(2)),  // realized + unrealized
                isSquaredOff: netQty === 0,
            };
        });

        // Sort positions: biggest losses first
        positions.sort((a, b) => a.pnl - b.pnl);

        // Exact total P&L (no rounding loss from intermediate steps)
        const totalPnl = parseFloat(positions.reduce((s, p) => s + p.pnl, 0).toFixed(2));

        // Individual trades sorted chronologically (for trade log view)
        const tradeLog = await TradeModel.find({
            createdAt:   { $gte: startUTC, $lte: endUTC },
            productType: { $in: ['NRML', 'MIS'] },
        }).sort({ createdAt: 1 }).lean();

        const formattedTrades = tradeLog.map(t => ({
            _id:         t._id,
            stockSymbol: t.stockSymbol,
            side:        t.side,
            quantity:    t.quantity,
            price:       t.price,
            totalValue:  t.totalValue,
            productType: t.productType,
            time:        t.createdAt,
            charges:     t.charges || 0,
        }));

        res.json({ positions, totalPnl, count: positions.length, trades: formattedTrades });
    } catch (err) {
        res.status(500).json({ message: 'Error fetching day positions', error: err.message });
    }
});

// ============ OPTIONS PAPER TRADING ============
// NSE/BSE contract lot sizes, effective Jan 2026 revision
const OPTION_LOT_SIZES = {
    'NIFTY 50':      75,
    'BANK NIFTY':    30,
    'SENSEX':        20,
    'FINNIFTY':      65,
    'MIDCPNIFTY':    120,
    'NIFTY NEXT 50': 25,
    'BANKEX':        30,
};

function buildOptionSymbol(underlying, expiry, strike, optionType) {
    const d   = new Date(expiry + 'T12:00:00');
    const mon = d.toLocaleDateString('en-US', { month: 'short' }).toUpperCase();
    const yr  = String(d.getFullYear()).slice(2);
    return `${underlying.replace(/\s+/g, '')}${yr}${mon}${strike}${optionType}`;
}

// Live premium from the Dhan option chain (falls back to synthetic pricing)
async function getLiveOptionLTP(underlyingSymbol, strikePrice, optionType, expiry) {
    return marketDataService.getOptionLTP(underlyingSymbol, strikePrice, optionType, expiry);
}

// Enrich open option positions with live LTP + mark-to-market P&L
async function enrichOptionPositions(positions) {
    return Promise.all(positions.map(async pos => {
        const liveLTP = await getLiveOptionLTP(pos.underlyingSymbol, pos.strikePrice, pos.optionType, pos.expiry);
        const ltp     = liveLTP ?? pos.ltp;
        // Mark-to-market on the quantity still open (sign-correct for shorts:
        // quantity < 0 for a written option, so a falling premium profits).
        const unrealizedPnl = Math.round(pos.quantity * (ltp - pos.avgPremium) * 100) / 100;
        const realizedPnl   = await computeRealizedPnlToday(pos.symbol, pos.productType || 'NRML');
        const pnl     = Math.round((realizedPnl + unrealizedPnl) * 100) / 100;
        const pnlPct  = pos.avgPremium > 0 ? (unrealizedPnl / (Math.abs(pos.quantity) * pos.avgPremium)) * 100 : 0;
        return {
            ...pos.toObject(),
            ltp,
            realizedPnl,
            unrealizedPnl,
            pnl,
            pnlPct: Math.round(pnlPct * 100) / 100,
        };
    }));
}

app.get('/optionPositions', async (req, res) => {
    try {
        const positions = await OptionPositionsModel.find({});
        res.status(200).json(await enrichOptionPositions(positions));
    } catch (err) {
        res.status(500).json({ message: 'Error fetching option positions', error: err.message });
    }
});

// Core option order execution — shared by /newOptionOrder (user-initiated)
// and /optionPositions/:id/squareoff (closes an existing position at market).
// Returns { status, body } instead of writing to a response directly so both
// callers can shape their own HTTP reply.
async function executeOptionOrder({ underlyingSymbol, strikePrice, optionType, expiry, lots, premium, action }) {
    const lotSize = OPTION_LOT_SIZES[underlyingSymbol] || 50;
    const qty     = Number(lots) * lotSize;
    const prem    = Number(premium);
    const total   = qty * prem;
    const symbol  = buildOptionSymbol(underlyingSymbol, expiry, strikePrice, optionType);
    const charges = calcCharges({ segment: 'options', side: action, turnover: total });
    const underlyingPrice = marketDataService.getStockPrice(underlyingSymbol)?.ltp
        ?? marketDataService.getIndexData()[underlyingSymbol]?.ltp ?? 0;

    try {
        const wallet = await WalletModel.findOne({});
        let position = await OptionPositionsModel.findOne({ underlyingSymbol, strikePrice: Number(strikePrice), optionType, expiry });
        let realizedPnl = 0;
        let marginDelta = 0; // change in wallet.usedMargin

        if (action === 'BUY') {
            if (position && position.quantity < 0) {
                // Covering (part or all of) a written/short position
                const shortQty = Math.abs(position.quantity);
                const coverQty = Math.min(qty, shortQty);
                const coverPnl = (position.avgPremium - prem) * coverQty;
                realizedPnl += coverPnl;
                const releasedMargin = (rules.approxOptionWriteMargin(underlyingPrice, coverQty, position.avgPremium));
                marginDelta -= releasedMargin;

                const overflow = qty - shortQty;
                const oldAvgPremium = position.avgPremium;
                if (overflow > 0) {
                    await recordClosedOptionPosition({
                        symbol, productType: 'NRML', quantity: -shortQty, lots: -shortQty / lotSize,
                        avgPrice: oldAvgPremium, exitPrice: prem, pnl: coverPnl,
                        underlyingSymbol, strikePrice: Number(strikePrice), optionType, expiry,
                    });
                    position.quantity = overflow;
                    position.lots = overflow / lotSize;
                    position.avgPremium = prem;
                    marginDelta += overflow * prem; // new long leg costs full premium
                } else {
                    position.quantity += qty;
                    position.lots = position.quantity / lotSize;
                }
                position.ltp = prem;
                if (position.quantity === 0) {
                    await recordClosedOptionPosition({
                        symbol, productType: 'NRML', quantity: -shortQty, lots: -shortQty / lotSize,
                        avgPrice: oldAvgPremium, exitPrice: prem, pnl: coverPnl,
                        underlyingSymbol, strikePrice: Number(strikePrice), optionType, expiry,
                    });
                    await OptionPositionsModel.deleteOne({ _id: position._id });
                } else await position.save();
            } else {
                if (!wallet || wallet.availableMargin < total) {
                    return { status: 400, body: { message: 'Insufficient funds', required: total, available: wallet?.availableMargin ?? 0 } };
                }
                marginDelta += total;
                if (position) {
                    const newQty = position.quantity + qty;
                    position.avgPremium = ((position.avgPremium * position.quantity) + (prem * qty)) / newQty;
                    position.lots = newQty / lotSize;
                    position.quantity = newQty;
                    position.ltp = prem;
                } else {
                    position = new OptionPositionsModel({
                        symbol, underlyingSymbol, strikePrice: Number(strikePrice), optionType, expiry,
                        lotSize, lots: Number(lots), quantity: qty, avgPremium: prem, ltp: prem,
                    });
                }
                await position.save();
            }
        } else {
            // SELL
            if (position && position.quantity > 0) {
                const closeQty = Math.min(qty, position.quantity);
                const closePnl = (prem - position.avgPremium) * closeQty;
                realizedPnl += closePnl;
                marginDelta -= closeQty * position.avgPremium; // release premium margin held for the long

                const remainder = qty - position.quantity;
                const oldAvgPremium = position.avgPremium;
                if (remainder > 0) {
                    await recordClosedOptionPosition({
                        symbol, productType: 'NRML', quantity: closeQty, lots: closeQty / lotSize,
                        avgPrice: oldAvgPremium, exitPrice: prem, pnl: closePnl,
                        underlyingSymbol, strikePrice: Number(strikePrice), optionType, expiry,
                    });
                    await OptionPositionsModel.deleteOne({ _id: position._id });
                    position = new OptionPositionsModel({
                        symbol, underlyingSymbol, strikePrice: Number(strikePrice), optionType, expiry,
                        lotSize, lots: -remainder / lotSize, quantity: -remainder, avgPremium: prem, ltp: prem,
                    });
                    await position.save();
                    marginDelta += rules.approxOptionWriteMargin(underlyingPrice, remainder, prem);
                } else {
                    position.quantity -= qty;
                    position.lots = position.quantity / lotSize;
                    position.ltp = prem;
                    if (position.quantity === 0) {
                        await recordClosedOptionPosition({
                            symbol, productType: 'NRML', quantity: closeQty, lots: closeQty / lotSize,
                            avgPrice: oldAvgPremium, exitPrice: prem, pnl: closePnl,
                        });
                        await OptionPositionsModel.deleteOne({ _id: position._id });
                    } else await position.save();
                }
            } else {
                // Writing (shorting) a fresh or additional option contract
                const writeMargin = rules.approxOptionWriteMargin(underlyingPrice, qty, prem);
                if (!wallet || wallet.availableMargin < writeMargin) {
                    return {
                        status: 400,
                        body: { message: 'Insufficient margin to write this option', required: writeMargin, available: wallet?.availableMargin ?? 0 },
                    };
                }
                marginDelta += writeMargin;
                if (position) {
                    const newAbsQty = Math.abs(position.quantity) + qty;
                    position.avgPremium = ((position.avgPremium * Math.abs(position.quantity)) + (prem * qty)) / newAbsQty;
                    position.quantity -= qty;
                    position.lots = position.quantity / lotSize;
                } else {
                    position = new OptionPositionsModel({
                        symbol, underlyingSymbol, strikePrice: Number(strikePrice), optionType, expiry,
                        lotSize, lots: -Number(lots), quantity: -qty, avgPremium: prem, ltp: prem,
                    });
                }
                position.ltp = prem;
                await position.save();
            }
        }

        if (wallet) {
            // Tracked in its own field, not `usedMargin` — `usedMargin` is
            // recomputed *fresh from CNC holdings* on every equity fill
            // (orderEngine.js executeOrder()), which would silently wipe
            // this delta-based option margin the next time the user placed
            // any unrelated equity trade.
            wallet.optionMargin = Math.max(0, (wallet.optionMargin || 0) + marginDelta);
            if (realizedPnl !== 0 || charges.total !== 0) {
                wallet.balance += Math.round((realizedPnl - charges.total) * 100) / 100;
            }
            wallet.availableMargin = Math.max(0, wallet.balance - wallet.usedMargin - (wallet.misMargin || 0) - (wallet.optionMargin || 0) - (wallet.blockedMargin || 0));
            await wallet.save();
        }

        await new TradeModel({ stockSymbol: symbol, quantity: qty, price: prem, side: action, productType: 'NRML', charges: charges.total, totalValue: total }).save();
        await new OrdersModel({ stockSymbol: symbol, quantity: qty, price: prem, type: 'MARKET', side: action, status: 'EXECUTED', productType: 'NRML' }).save();

        io.emit('optionOrderExecuted', { action, symbol, lots: Number(lots), qty, premium: prem, total, pnl: realizedPnl, wallet: wallet?.toObject() });
        return {
            status: action === 'BUY' ? 201 : 200,
            body: { message: `Option ${action} executed`, position, wallet, pnl: realizedPnl, charges },
        };

    } catch (err) {
        return { status: 500, body: { message: 'Error processing option order', error: err.message } };
    }
}

app.post('/newOptionOrder', async (req, res) => {
    const { underlyingSymbol, strikePrice, optionType, expiry, lots, premium, action } = req.body;

    if (!underlyingSymbol || !strikePrice || !optionType || !expiry || !lots || !premium || !action) {
        return res.status(400).json({ message: 'Missing required fields: underlyingSymbol, strikePrice, optionType, expiry, lots, premium, action' });
    }
    if (!['BUY', 'SELL'].includes(action)) {
        return res.status(400).json({ message: 'action must be BUY or SELL' });
    }
    // Same class of bug as /newOrder: `!lots`/`!premium` don't catch
    // negative values, which would invert the margin/premium math downstream.
    if (!Number.isFinite(Number(lots)) || Number(lots) <= 0 || !Number.isFinite(Number(premium)) || Number(premium) <= 0) {
        return res.status(400).json({ message: 'lots and premium must be positive numbers' });
    }
    if (!isMarketOpen('FO')) {
        return res.status(400).json({
            message: 'Market is closed',
            detail: 'NSE F&O trading hours: Mon–Fri, 9:15 AM – 3:40 PM IST.',
            marketClosed: true,
        });
    }

    const result = await executeOptionOrder({ underlyingSymbol, strikePrice, optionType, expiry, lots, premium, action });
    res.status(result.status).json(result.body);
});

// Square off (fully or partially close) an existing option position at the
// current live chain premium — the long-press "Square off" action in the app.
app.post('/optionPositions/:id/squareoff', async (req, res) => {
    if (!isMarketOpen('FO')) {
        return res.status(400).json({ message: 'Market is closed', marketClosed: true });
    }
    try {
        const position = await OptionPositionsModel.findById(req.params.id);
        if (!position) return res.status(404).json({ message: 'Position not found' });

        const isShort = position.quantity < 0;
        const action  = isShort ? 'BUY' : 'SELL'; // cover a short, sell a long
        const requestedLots = req.body?.lots ? Number(req.body.lots) : Math.abs(position.lots);
        const lots = Math.min(requestedLots, Math.abs(position.lots));

        const liveLtp = await getLiveOptionLTP(position.underlyingSymbol, position.strikePrice, position.optionType, position.expiry);
        const premium = liveLtp ?? position.ltp;

        const result = await executeOptionOrder({
            underlyingSymbol: position.underlyingSymbol, strikePrice: position.strikePrice,
            optionType: position.optionType, expiry: position.expiry,
            lots, premium, action,
        });
        res.status(result.status).json(result.body);
    } catch (err) {
        res.status(500).json({ message: 'Error squaring off position', error: err.message });
    }
});

// ============ ADMIN TOKEN WEB PAGE ============
// Open http://your-server:8080/admin/token in any browser — live status, 1-click refresh, manual paste.
app.get('/admin/token', (req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>DhanHQ Token Manager — Kite</title>
  <style>
    :root {
      --primary: #387ed1;
      --primary-hover: #2968b2;
      --success: #10b981;
      --warning: #f59e0b;
      --danger: #ef4444;
      --bg: #f8fafc;
      --card-bg: #ffffff;
      --text: #0f172a;
      --text-muted: #64748b;
      --border: #e2e8f0;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      justify-content: center;
      padding: 32px 16px;
      min-height: 100vh;
    }
    .container {
      max-width: 620px;
      width: 100%;
    }
    .header {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 24px;
    }
    .logo {
      width: 44px;
      height: 44px;
      border-radius: 50%;
      background: var(--primary);
      display: flex;
      align-items: center;
      justify-content: center;
      color: #fff;
      font-weight: 800;
      font-size: 20px;
      box-shadow: 0 4px 12px rgba(56, 126, 209, 0.25);
    }
    .title-box h1 {
      font-size: 20px;
      font-weight: 700;
      color: #1e293b;
    }
    .title-box p {
      font-size: 13px;
      color: var(--text-muted);
    }
    .card {
      background: var(--card-bg);
      border-radius: 16px;
      border: 1px solid var(--border);
      padding: 24px;
      box-shadow: 0 4px 20px -2px rgba(0,0,0,0.05);
      margin-bottom: 20px;
    }
    .hero-status {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 20px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 14px;
      border-radius: 9999px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.5px;
      text-transform: uppercase;
    }
    .badge.active { background: #ecfdf5; color: #059669; border: 1px solid #a7f3d0; }
    .badge.warning { background: #fffbeb; color: #d97706; border: 1px solid #fde68a; }
    .badge.expired { background: #fef2f2; color: #dc2626; border: 1px solid #fecaca; }
    .pulse-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: currentColor;
      box-shadow: 0 0 0 0 currentColor;
      animation: pulse 2s infinite;
    }
    @keyframes pulse {
      0% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.4); }
      70% { box-shadow: 0 0 0 8px rgba(16, 185, 129, 0); }
      100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); }
    }
    .countdown-box {
      background: #f1f5f9;
      border-radius: 12px;
      padding: 16px 20px;
      margin-bottom: 20px;
      text-align: center;
    }
    .countdown-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 6px;
    }
    .countdown-timer {
      font-size: 32px;
      font-weight: 800;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: #0f172a;
      letter-spacing: -0.5px;
    }
    .progress-bar-wrap {
      width: 100%;
      height: 6px;
      background: #e2e8f0;
      border-radius: 999px;
      overflow: hidden;
      margin-top: 12px;
    }
    .progress-bar-fill {
      height: 100%;
      background: var(--success);
      width: 100%;
      transition: width 0.4s ease, background 0.4s ease;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 12px;
      margin-bottom: 24px;
    }
    @media (max-width: 500px) {
      .grid { grid-template-columns: 1fr; }
    }
    .info-tile {
      background: #f8fafc;
      border: 1px solid #f1f5f9;
      border-radius: 10px;
      padding: 12px 14px;
    }
    .info-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--text-muted);
      text-transform: uppercase;
      margin-bottom: 4px;
    }
    .info-val {
      font-size: 13px;
      font-weight: 600;
      color: #1e293b;
      word-break: break-all;
    }
    .btn-main {
      width: 100%;
      background: var(--primary);
      color: #fff;
      border: none;
      border-radius: 12px;
      padding: 14px 20px;
      font-size: 15px;
      font-weight: 700;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      transition: all 0.2s ease;
      box-shadow: 0 4px 14px rgba(56, 126, 209, 0.3);
    }
    .btn-main:hover {
      background: var(--primary-hover);
      transform: translateY(-1px);
    }
    .btn-main:active {
      transform: translateY(0);
    }
    .btn-main:disabled {
      background: #94a3b8;
      cursor: not-allowed;
      box-shadow: none;
      transform: none;
    }
    .spinner {
      width: 18px;
      height: 18px;
      border: 2px solid rgba(255,255,255,0.3);
      border-radius: 50%;
      border-top-color: #fff;
      animation: spin 0.8s linear infinite;
      display: none;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    .toast {
      margin-top: 14px;
      padding: 12px 16px;
      border-radius: 10px;
      font-size: 13px;
      display: none;
      line-height: 1.5;
    }
    .toast.success { background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; }
    .toast.error   { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; }
    .toast.info    { background: #eff6ff; color: #1e40af; border: 1px solid #bfdbfe; }
    details {
      margin-top: 24px;
      border-top: 1px solid var(--border);
      padding-top: 16px;
    }
    summary {
      font-size: 13px;
      font-weight: 600;
      color: var(--primary);
      cursor: pointer;
      user-select: none;
      margin-bottom: 14px;
    }
    summary:hover { text-decoration: underline; }
    textarea {
      width: 100%;
      border: 1.5px solid #cbd5e1;
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 12px;
      font-family: monospace;
      color: #334155;
      min-height: 80px;
      margin-bottom: 12px;
      outline: none;
    }
    textarea:focus { border-color: var(--primary); }
    .btn-secondary {
      width: 100%;
      background: #f1f5f9;
      color: #334155;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 10px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn-secondary:hover { background: #e2e8f0; }
    .cron-info {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: #059669;
      background: #ecfdf5;
      padding: 10px 14px;
      border-radius: 8px;
      margin-top: 16px;
      border: 1px solid #a7f3d0;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="logo">K</div>
      <div class="title-box">
        <h1>DhanHQ API Token Manager</h1>
        <p>Live session status & 1-click automated renewal</p>
      </div>
    </div>

    <div class="card">
      <div class="hero-status">
        <span style="font-size: 13px; font-weight: 700; color: #475569;">SESSION HEALTH</span>
        <div id="statusBadge" class="badge active">
          <div class="pulse-dot"></div>
          <span id="badgeText">CHECKING...</span>
        </div>
      </div>

      <div class="countdown-box">
        <div class="countdown-label">Time Remaining Until Expiry</div>
        <div id="countdownTimer" class="countdown-timer">--:--:--</div>
        <div class="progress-bar-wrap">
          <div id="progressBar" class="progress-bar-fill"></div>
        </div>
      </div>

      <div class="grid">
        <div class="info-tile">
          <div class="info-label">Account Holder</div>
          <div id="clientName" class="info-val">Loading...</div>
        </div>
        <div class="info-tile">
          <div class="info-label">Dhan Client ID</div>
          <div id="clientId" class="info-val">Loading...</div>
        </div>
        <div class="info-tile">
          <div class="info-label">Expires At (IST)</div>
          <div id="expiryDate" class="info-val">Loading...</div>
        </div>
        <div class="info-tile">
          <div class="info-label">Issued At</div>
          <div id="issuedDate" class="info-val">Loading...</div>
        </div>
      </div>

      <button id="refreshBtn" class="btn-main" onclick="triggerAutoRefresh()">
        <span class="spinner" id="btnSpinner"></span>
        <span id="btnIcon">⚡</span>
        <span id="btnLabel">Generate Fresh Token Now (1-Click TOTP)</span>
      </button>

      <div id="toast" class="toast"></div>

      <div class="cron-info">
        <span>⏱️</span>
        <span><strong>Automated Background Renewal:</strong> Active daily at 8:30 AM IST (unconditional) with 3 auto-retries + 3-hour fail-safe loop.</span>
      </div>

      <div class="cron-info" style="margin-top: 8px; border-left: 3px solid #3b82f6;">
        <span>📧</span>
        <span><strong>Failure Alert Emails:</strong> pathansp1234@gmail.com, Ashokwaghmode9@gmail.com
          <br><button onclick="testEmailAlert()" style="background: none; border: none; color: #2563eb; font-weight: 600; cursor: pointer; padding: 4px 0 0; font-size: 11px; text-decoration: underline;">Send Test Alert Email</button>
        </span>
      </div>

      <details>
        <summary>Emergency Manual Override (Paste Token)</summary>
        <p style="font-size: 12px; color: var(--text-muted); margin-bottom: 8px;">
          If Dhan TOTP auth is ever unreachable, generate a token at <a href="https://dhanhq.co/developers" target="_blank" style="color: var(--primary);">dhanhq.co/developers</a> and paste it below:
        </p>
        <textarea id="manualToken" placeholder="Paste eyJ... access token here"></textarea>
        <button class="btn-secondary" onclick="saveManualToken()">Save Token Manually</button>
      </details>
    </div>
  </div>

  <script>
    let expiresAtMs = 0;
    let countdownInterval = null;

    async function loadStatus() {
      try {
        const res = await fetch('/admin/token-status');
        const data = await res.json();
        updateUI(data);
      } catch (err) {
        console.error('Failed to fetch status:', err);
      }
    }

    function updateUI(data) {
      const auth = data.authService || {};
      const expDate = data.expiresAt || auth.expiryTime;
      const isExpired = data.expired || (expDate && new Date(expDate).getTime() <= Date.now());

      document.getElementById('clientId').textContent = data.clientId || auth.clientId || 'Not set';
      document.getElementById('clientName').textContent = auth.clientName || data.clientName || 'PATHAN SOHEL AYUB';

      if (expDate) {
        expiresAtMs = new Date(expDate).getTime();
        document.getElementById('expiryDate').textContent = new Date(expDate).toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata',
          dateStyle: 'medium',
          timeStyle: 'medium'
        }) + ' IST';
      } else {
        document.getElementById('expiryDate').textContent = 'Unknown';
      }

      if (data.issuedAt) {
        document.getElementById('issuedDate').textContent = new Date(data.issuedAt).toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata',
          dateStyle: 'medium',
          timeStyle: 'short'
        });
      } else {
        document.getElementById('issuedDate').textContent = 'Recent';
      }

      // Badge & Status color
      const badge = document.getElementById('statusBadge');
      const badgeText = document.getElementById('badgeText');
      const progressBar = document.getElementById('progressBar');

      if (isExpired) {
        badge.className = 'badge expired';
        badgeText.textContent = 'EXPIRED';
        progressBar.style.background = '#ef4444';
        progressBar.style.width = '0%';
        document.getElementById('countdownTimer').textContent = '00:00:00 (EXPIRED)';
      } else {
        const msLeft = Math.max(0, expiresAtMs - Date.now());
        const hoursLeft = msLeft / (1000 * 3600);
        if (hoursLeft < 2) {
          badge.className = 'badge warning';
          badgeText.textContent = 'EXPIRING SOON';
          progressBar.style.background = '#f59e0b';
        } else {
          badge.className = 'badge active';
          badgeText.textContent = 'ACTIVE & HEALTHY';
          progressBar.style.background = '#10b981';
        }
      }

      startCountdown();
    }

    function startCountdown() {
      if (countdownInterval) clearInterval(countdownInterval);
      tick();
      countdownInterval = setInterval(tick, 1000);
    }

    function tick() {
      if (!expiresAtMs) return;
      const diff = expiresAtMs - Date.now();
      const timerEl = document.getElementById('countdownTimer');
      const progressEl = document.getElementById('progressBar');

      if (diff <= 0) {
        timerEl.textContent = '00:00:00 (EXPIRED)';
        progressEl.style.width = '0%';
        progressEl.style.background = '#ef4444';
        return;
      }

      const h = Math.floor(diff / (1000 * 60 * 60));
      const m = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
      const s = Math.floor((diff % (1000 * 60)) / 1000);

      timerEl.textContent = String(h).padStart(2, '0') + 'h ' +
                            String(m).padStart(2, '0') + 'm ' +
                            String(s).padStart(2, '0') + 's';

      // 24 hour percentage
      const totalWindow = 24 * 60 * 60 * 1000;
      const pct = Math.min(100, Math.max(0, (diff / totalWindow) * 100));
      progressEl.style.width = pct.toFixed(1) + '%';
    }

    async function triggerAutoRefresh() {
      const btn = document.getElementById('refreshBtn');
      const spinner = document.getElementById('btnSpinner');
      const icon = document.getElementById('btnIcon');
      const label = document.getElementById('btnLabel');

      btn.disabled = true;
      spinner.style.display = 'inline-block';
      icon.style.display = 'none';
      label.textContent = 'Generating TOTP & Authenticating with Dhan...';
      hideToast();

      try {
        const res = await fetch('/admin/refresh-token', { method: 'POST' });
        const data = await res.json();

        if (res.ok) {
          showToast('✅ Success! Fresh 24-hour Dhan token generated and live feed reconnected.', 'success');
          await loadStatus();
        } else {
          showToast('❌ ' + (data.error || data.message || 'Generation failed'), 'error');
        }
      } catch (err) {
        showToast('❌ Network error: ' + err.message, 'error');
      } finally {
        btn.disabled = false;
        spinner.style.display = 'none';
        icon.style.display = 'inline-block';
        label.textContent = 'Generate Fresh Token Now (1-Click TOTP)';
      }
    }

    async function saveManualToken() {
      const token = document.getElementById('manualToken').value.trim();
      const clientId = document.getElementById('clientId').textContent.trim();
      if (!token) return showToast('Please paste a valid access token', 'error');

      try {
        const res = await fetch('/admin/update-token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId, accessToken: token })
        });
        const data = await res.json();
        if (res.ok) {
          showToast('✅ Manual token saved successfully!', 'success');
          document.getElementById('manualToken').value = '';
          await loadStatus();
        } else {
          showToast('❌ ' + (data.message || 'Failed to save'), 'error');
        }
      } catch (err) {
        showToast('❌ Network error: ' + err.message, 'error');
      }
    }

    async function testEmailAlert() {
      showToast('⏳ Testing alert delivery...', 'info');
      try {
        const res = await fetch('/admin/test-alert-email', { method: 'POST' });
        const data = await res.json();
        if (data.sent) {
          const via = data.provider ? ' (via ' + data.provider.toUpperCase() + ')' : '';
          showToast('✅ Test alert delivered successfully' + via + ' to ' + (data.recipients || []).join(', '), 'success');
        } else if (data.cloudBlocked) {
          showToast('⚠️ Railway blocks direct SMTP ports. Add RESEND_API_KEY or TELEGRAM_BOT_TOKEN for 100% cloud delivery over HTTPS.', 'error');
        } else {
          showToast('⚠️ Alert failed: ' + (data.error || data.reason || 'Check logs'), 'error');
        }
      } catch (err) {
        showToast('❌ Failed to trigger test email: ' + err.message, 'error');
      }
    }

    function showToast(msg, type) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.className = 'toast ' + type;
      el.style.display = 'block';
    }

    function hideToast() {
      document.getElementById('toast').style.display = 'none';
    }

    // Initial load + poll every 10 seconds for real-time freshness
    loadStatus();
    setInterval(loadStatus, 10000);
  </script>
</body>
</html>`);
});


// ============ DHAN POSTBACK (auto-receives new token from portal) ============
// Set this URL in dhanhq.co/developers → your app → Postback URL:
//   https://zerodha-backend-production-9f84.up.railway.app/dhan/token-postback
app.post('/dhan/token-postback', async (req, res) => {
    // Dhan posts various field names — handle all known variants
    const accessToken =
        req.body?.['access-token']  ||
        req.body?.accessToken       ||
        req.body?.access_token      ||
        req.body?.token;
    const clientId =
        req.body?.dhanClientId      ||
        req.body?.clientId          ||
        req.body?.client_id         ||
        process.env.DHAN_CLIENT_ID;

    if (!accessToken) {
        console.warn('[Postback] Received postback but no token found. Body:', JSON.stringify(req.body));
        return res.status(400).json({ message: 'No access token in postback body' });
    }
    try {
        const info = await tokenService.saveToken(clientId, accessToken);
        console.log(`[Postback] ✅ Token updated via Dhan postback | expires: ${info.expiresAt}`);
        res.status(200).json({ message: 'Token updated', expiresAt: info.expiresAt });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
});

// ============ ADMIN: TOKEN MANAGEMENT ============
app.post('/admin/update-token', async (req, res) => {
    const { clientId, accessToken } = req.body;
    if (!clientId || !accessToken) {
        return res.status(400).json({ message: 'clientId and accessToken are required' });
    }
    try {
        const info = await tokenService.saveToken(clientId, accessToken);
        res.json({ message: 'Token updated successfully', ...info });
    } catch (e) {
        res.status(500).json({ message: e.message });
    }
});

app.get('/admin/token-status', (req, res) => {
    res.json({
        ...tokenService.getTokenStatus(),
        authService: dhanAuthService.getStatus(),
    });
});

app.post('/admin/refresh-token', async (req, res) => {
    try {
        const result = await dhanAuthService.generateToken();
        res.json({ message: 'Token refreshed successfully via Dhan TOTP', ...result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/admin/test-alert-email', async (req, res) => {
    try {
        const result = await emailAlertService.sendTestEmail();
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============ START SERVER ============
server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server is running on port ${PORT}`);
    console.log(`Socket.IO is ready`);
});
