const externalOrderImport = require('./externalOrderImport/public');
const extensionCommand = require('./extensionCommand/public');
const sqlAttendance = require('./sqlAttendance/public');

const publicPort = {
  getAmazonUploadCaseSignals(...args) {
    return require('./amazonTrackingSubmission/services/uploadCaseSignal').getAmazonUploadCaseSignals(...args);
  },
  listingImageSync: require('./listingImageSync/public'),
  externalOrderImport,
  extensionCommand,
  sqlAttendance,
  teamsChat: require('./teamsChat/public'),
};

module.exports = publicPort;
