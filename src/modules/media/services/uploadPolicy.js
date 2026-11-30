const config = require('../../../config');

const packageExtensions = ['.psd', '.zip', '.rar'];
const printExtensions = ['.psd', '.png', '.jpg', '.jpeg', '.pdf'];

function getUploadPolicy() {
  return {
    maxBytes: config.media.wasabi.maxAssetBytes,
    extensionsByPurpose: {
      PSD_TEMPLATE: packageExtensions,
      DESIGN_PACKAGE: packageExtensions,
      PRINT_READY: printExtensions,
    },
  };
}

module.exports = { getUploadPolicy };
