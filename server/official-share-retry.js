'use strict';

// 08:00 in Shanghai is 00:00 UTC on the same calendar date.
function officialShareFetchAt(tradeDate) {
  const scheduledAt = new Date(`${tradeDate}T00:00:00Z`);
  scheduledAt.setUTCDate(scheduledAt.getUTCDate() + 1);
  return scheduledAt.toISOString();
}

module.exports = { officialShareFetchAt };
