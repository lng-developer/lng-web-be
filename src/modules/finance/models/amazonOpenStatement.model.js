const mongoose = require('mongoose');
const { integerAmountField } = require('./financeModel.helpers');

// Seller Central US exposes one current statement per shop. It never enters the settlement ledger.
const schema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true },
  startDate: { type: String, required: true },
  observedAt: { type: Date, required: true },
  currency: { type: String, enum: ['USD'], required: true },
  beginningBalance: integerAmountField(),
  sales: integerAmountField(),
  refunds: integerAmountField(),
  expenses: integerAmountField(),
  others: integerAmountField(),
  payout: integerAmountField(),
}, { versionKey: false });

module.exports = mongoose.model('AmazonOpenStatement', schema);
