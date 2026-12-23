const config = require('../../../config');
const { isOutboundBlocked } = require('../../../shared/utils/outboundPolicy');

const packageExtensions = ['.psd', '.zip', '.rar'];
const printExtensions = ['.psd', '.png', '.jpg', '.jpeg', '.pdf'];

function getUploadPolicy() {
  return {
    maxBytes: config.media.wasabi.maxAssetBytes,
    ideaDirectMaxBytes: config.media.uploadMaxBytes,
    ideaMultipartEnabled: !isOutboundBlocked(),
    extensionsByPurpose: {
      PSD_TEMPLATE: packageExtensions,
      DESIGN_PACKAGE: packageExtensions,
      IDEA_OUTPUT: [...packageExtensions, '.png', '.jpg', '.jpeg'],
      PRINT_READY: printExtensions,
    },
  };
}

module.exports = { getUploadPolicy };
