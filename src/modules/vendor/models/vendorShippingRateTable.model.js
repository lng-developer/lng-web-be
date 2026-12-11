const mongoose = require('mongoose');
const VendorCostCenter = require('./vendorCostCenter.model');

const shippingRateSchema = VendorCostCenter.schema.path('shippingRates').schema;
const vendorShippingRateTableSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  rates: { type: [shippingRateSchema], required: true },
}, { versionKey: false });

module.exports = mongoose.model('VendorShippingRateTable', vendorShippingRateTableSchema);
