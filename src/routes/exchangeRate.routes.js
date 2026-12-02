const express = require('express');
const router = express.Router();
const { handleGetExchangeRates, handleRefreshExchangeRates } = require('../controllers/exchangeRate.controller');

router.get('/', handleGetExchangeRates);
router.post('/refresh', handleRefreshExchangeRates);

module.exports = router;
