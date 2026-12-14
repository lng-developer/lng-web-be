const { parseArgs } = require('node:util');
const mongoose = require('mongoose');
const config = require('../../../config');
const logger = require('../../../shared/utils/logger');
const service = require('../services/vendor.service');

async function main() {
  const { values } = parseArgs({
    options: { product: { type: 'string', multiple: true }, apply: { type: 'string' } },
  });
  const apply = values.apply !== undefined;
  try {
    await mongoose.connect(config.database.uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
    const database = mongoose.connection.name;
    logger.info('mangotee_production_line_backfill_started', { database, apply });
    if (apply && values.apply !== database) throw new Error('Apply database does not match the connected database');

    let productIds = values.product;
    if (!productIds?.length) {
      const vendor = await service.findVendorByCode('MANGOTEE');
      if (!vendor) throw new Error('Active MangoTee vendor not found');
      productIds = (await service.listActiveVendorProductsByVendor(vendor._id || vendor.id)).map(product => product.id);
    }

    for (const productId of new Set(productIds)) {
      try {
        const result = await service.backfillMangoteeProductionLines(productId, { apply });
        logger.info('mangotee_production_line_backfill_result', { productId, ...result });
        if (result.conflicts) process.exitCode = 1;
      } catch (error) {
        logger.error('mangotee_production_line_backfill_product_failed', { productId, errorCode: error.code || error.name });
        process.exitCode = 1;
      }
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(error => {
  logger.error('mangotee_production_line_backfill_failed', { error });
  process.exitCode = 1;
});
