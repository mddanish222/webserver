const { getExchangeRates } = require('../services/exchangeRate.service');

/**
 * Serves neutral USD-anchored exchange rates from MongoDB (syncing silently on open market days when stale).
 */
async function handleGetExchangeRates(req, res, next) {
    try {
        const snapshot = await getExchangeRates({ force: false });
        if (!snapshot) {
            return res.status(503).json({
                success: false,
                message: 'Rates are temporarily unavailable'
            });
        }
        res.json({
            success: true,
            ...snapshot
        });
    } catch (err) {
        next(err);
    }
}

async function handleRefreshExchangeRates(req, res, next) {
    try {
        const snapshot = await getExchangeRates({ force: true });
        if (!snapshot) {
            return res.status(503).json({
                success: false,
                message: 'Rates are temporarily unavailable'
            });
        }
        res.json({
            success: true,
            ...snapshot
        });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    handleGetExchangeRates,
    handleRefreshExchangeRates
};
