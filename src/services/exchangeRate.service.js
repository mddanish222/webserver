const { getCollections } = require('../config/db');

const UPSTREAM_RATES_URL = 'https://api.frankfurter.dev/v2/rates?base=USD';
const SNAPSHOT_DOC_ID = 'USD_LATEST';
const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const MANUAL_COOLDOWN_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;

const SUPPORTED_CURRENCY_CODES = new Set([
    'INR', 'USD', 'EUR', 'GBP', 'JPY', 'AED', 'CAD', 'AUD',
    'SAR', 'QAR', 'KWD', 'OMR', 'BHD',
    'BDT', 'PKR', 'NPR', 'LKR',
    'SGD', 'MYR', 'NZD', 'KRW', 'CNY', 'IDR', 'PHP', 'THB', 'VND',
    'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'TRY',
    'EGP', 'ZAR', 'NGN', 'KES', 'BRL', 'MXN'
]);

let inFlightSyncPromise = null;
let schedulerHandle = null;

/**
 * Computes Easter Sunday UTC (month 0-based, day) using the Gregorian algorithm
 * so Good Friday and Easter Monday FX market holidays are skipped accurately.
 */
function getEasterSundayUtc(year) {
    const a = year % 19;
    const b = Math.floor(year / 100);
    const c = year % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
    const day = ((h + l - 7 * m + 114) % 31) + 1;
    return Date.UTC(year, month, day);
}

/**
 * Returns true on Saturdays, Sundays, and global fixed/Easter FX market holidays (UTC).
 */
function isMarketClosedDay(now = new Date()) {
    const dayOfWeek = now.getUTCDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) {
        return true;
    }

    const month = now.getUTCMonth() + 1;
    const day = now.getUTCDate();
    if ((month === 1 && day === 1) || (month === 12 && (day === 25 || day === 26))) {
        return true;
    }

    const year = now.getUTCFullYear();
    const easterMs = getEasterSundayUtc(year);
    const todayUtcMs = Date.UTC(year, now.getUTCMonth(), day);
    const goodFridayMs = easterMs - 2 * 24 * 60 * 60 * 1000;
    const easterMondayMs = easterMs + 1 * 24 * 60 * 60 * 1000;
    return todayUtcMs === goodFridayMs || todayUtcMs === easterMondayMs;
}

/**
 * Advances the next scheduled upstream check to the next open weekday 00:05 UTC when closed.
 */
function computeNextCheckAfter(nowMs = Date.now()) {
    const candidateMs = nowMs + TWELVE_HOURS_MS;
    const candidate = new Date(candidateMs);
    if (!isMarketClosedDay(candidate)) {
        return candidateMs;
    }

    let cursor = new Date(Date.UTC(
        candidate.getUTCFullYear(),
        candidate.getUTCMonth(),
        candidate.getUTCDate(),
        0, 5, 0, 0
    ));
    while (cursor.getTime() <= nowMs || isMarketClosedDay(cursor)) {
        cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
    }
    return cursor.getTime();
}

function hasUsableRates(doc) {
    return Boolean(doc && doc.rates && Object.keys(doc.rates).length >= 25);
}

function sanitizeSnapshotForClient(doc) {
    if (!doc || !doc.rates) {
        return null;
    }
    return {
        base: 'USD',
        rateDate: String(doc.rateDate || ''),
        updatedAt: Number(doc.fetchedAt || doc.lastCheckedAt || Date.now()),
        rates: doc.rates
    };
}

async function performSync(force = false) {
    const { exchangeRatesCollection } = getCollections();
    if (!exchangeRatesCollection) {
        return null;
    }

    const existing = await exchangeRatesCollection.findOne({ _id: SNAPSHOT_DOC_ID });
    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    const existingValid = hasUsableRates(existing);

    // Never fetch upstream on weekends/holidays once a valid snapshot is stored in DB.
    if (existingValid && isMarketClosedDay(nowDate)) {
        const nextCheckAfter = computeNextCheckAfter(nowMs);
        if ((existing.nextCheckAfter || 0) < nextCheckAfter) {
            await exchangeRatesCollection.updateOne(
                { _id: SNAPSHOT_DOC_ID },
                { $set: { nextCheckAfter, lastCheckedAt: nowMs } }
            ).catch(() => {});
        }
        return sanitizeSnapshotForClient(existing);
    }

    if (existingValid && !force && nowMs < (existing.nextCheckAfter || 0)) {
        return sanitizeSnapshotForClient(existing);
    }

    if (existingValid && force && (nowMs - (existing.lastAttemptAt || 0)) < MANUAL_COOLDOWN_MS) {
        return sanitizeSnapshotForClient(existing);
    }

    try {
        const headers = {
            'Accept': 'application/json',
            'User-Agent': 'FinanceBackendService/1.0'
        };
        if (existingValid && existing.etag) {
            headers['If-None-Match'] = existing.etag;
        }

        const response = await fetch(UPSTREAM_RATES_URL, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });

        const nextCheckAfter = computeNextCheckAfter(nowMs);

        if (response.status === 304 && existingValid) {
            await exchangeRatesCollection.updateOne(
                { _id: SNAPSHOT_DOC_ID },
                { $set: { lastCheckedAt: nowMs, lastAttemptAt: nowMs, nextCheckAfter } }
            );
            return sanitizeSnapshotForClient(existing);
        }

        if (!response.ok) {
            throw new Error(`Upstream HTTP ${response.status}`);
        }

        const payload = await response.json();
        if (!Array.isArray(payload) || payload.length === 0) {
            throw new Error('Upstream returned empty rate list');
        }

        const mergedRates = existingValid ? { ...existing.rates, USD: 1 } : { USD: 1 };
        let latestRateDate = '';

        for (const entry of payload) {
            if (!entry || typeof entry.quote !== 'string') continue;
            const code = entry.quote.trim().toUpperCase();
            if (!SUPPORTED_CURRENCY_CODES.has(code)) continue;
            const rateValue = Number(entry.rate);
            if (!Number.isFinite(rateValue) || rateValue <= 0) continue;
            mergedRates[code] = rateValue;
            if (typeof entry.date === 'string' && entry.date > latestRateDate) {
                latestRateDate = entry.date;
            }
        }

        if (!latestRateDate) {
            latestRateDate = existing?.rateDate || nowDate.toISOString().slice(0, 10);
        }

        const responseEtag = response.headers.get('etag') || existing?.etag || null;
        const rateDateUnchanged = existingValid && existing.rateDate === latestRateDate && responseEtag === existing?.etag;

        if (rateDateUnchanged) {
            await exchangeRatesCollection.updateOne(
                { _id: SNAPSHOT_DOC_ID },
                { $set: { lastCheckedAt: nowMs, lastAttemptAt: nowMs, nextCheckAfter } }
            );
            return sanitizeSnapshotForClient(existing);
        }

        const updatedDoc = {
            _id: SNAPSHOT_DOC_ID,
            base: 'USD',
            rateDate: latestRateDate,
            fetchedAt: nowMs,
            lastCheckedAt: nowMs,
            lastAttemptAt: nowMs,
            nextCheckAfter,
            etag: responseEtag,
            rates: mergedRates
        };

        await exchangeRatesCollection.updateOne(
            { _id: SNAPSHOT_DOC_ID },
            { $set: updatedDoc },
            { upsert: true }
        );

        console.log(`💱 Exchange rates synced (${Object.keys(mergedRates).length} currencies, date=${latestRateDate})`);
        return sanitizeSnapshotForClient(updatedDoc);
    } catch (err) {
        console.warn(`⚠️ Exchange rate sync fallback to stored snapshot: ${err.message}`);
        if (existingValid) {
            await exchangeRatesCollection.updateOne(
                { _id: SNAPSHOT_DOC_ID },
                { $set: { lastAttemptAt: nowMs } }
            ).catch(() => {});
            return sanitizeSnapshotForClient(existing);
        }
        return null;
    }
}

async function getExchangeRates({ force = false } = {}) {
    if (inFlightSyncPromise) {
        return inFlightSyncPromise;
    }
    inFlightSyncPromise = performSync(force).finally(() => {
        inFlightSyncPromise = null;
    });
    return inFlightSyncPromise;
}

function startExchangeRateScheduler() {
    if (schedulerHandle) {
        return;
    }
    getExchangeRates({ force: false }).catch((err) => {
        console.warn('⚠️ Initial exchange rate warm-up notice:', err.message);
    });
    schedulerHandle = setInterval(() => {
        getExchangeRates({ force: false }).catch((err) => {
            console.warn('⚠️ Scheduled exchange rate sync notice:', err.message);
        });
    }, TWELVE_HOURS_MS);
    if (typeof schedulerHandle.unref === 'function') {
        schedulerHandle.unref();
    }
}

module.exports = {
    getExchangeRates,
    startExchangeRateScheduler,
    isMarketClosedDay,
    SUPPORTED_CURRENCY_CODES
};
