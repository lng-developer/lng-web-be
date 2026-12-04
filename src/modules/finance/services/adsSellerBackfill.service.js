const { extractEmployeeCode } = require('../../../shared/utils/sku');
const repository = require('../repositories/adsSellerBackfill.repository');

async function pageSellerBackfillAds(input) {
  const rows = await repository.page(input);
  return rows.map((row) => ({
    ...row,
    originalSellerEmployeeCode: extractEmployeeCode(row.campaignName)
      || extractEmployeeCode(row.portfolioName)
      || row.sellerMappingBackfill?.sourceSeller
      || row.sellerEmployeeCode,
  }));
}

module.exports = { applySellerBackfillAds: repository.apply, pageSellerBackfillAds };
