const service = require('../services/customer.service');
const {
  assertValid,
  careStatusSchema,
  exportCustomersSchema,
  listCustomersSchema,
  noteSchema,
  timelineSchema,
} = require('../validators/customer.validator');

function searchQuery(req, schema = listCustomersSchema) {
  return assertValid(schema, { ...req.query, batchSearch: req.batchSearch });
}

async function listCustomers(req, res) {
  res.status(200).json({ success: true, data: await service.listCustomers(searchQuery(req), req.auth) });
}

async function exportCustomersCsv(req, res) {
  const csv = await service.exportCustomersCsv(searchQuery(req, exportCustomersSchema), req.auth);
  res
    .status(200)
    .set('Content-Type', 'text/csv; charset=utf-8')
    .set('Content-Disposition', 'attachment; filename="customers.csv"')
    .send(csv);
}

async function getSummary(req, res) {
  const query = searchQuery(req);
  res.status(200).json({ success: true, data: await service.getSummary(query, req.auth) });
}

async function getCustomer(req, res) {
  res.status(200).json({ success: true, data: await service.getCustomerById(req.params.customerId, req.auth) });
}

async function listTimeline(req, res) {
  const query = assertValid(timelineSchema, req.query);
  res.status(200).json({
    success: true,
    data: await service.listTimeline(req.params.customerId, query, req.auth),
  });
}

async function addNote(req, res) {
  const payload = assertValid(noteSchema, req.body);
  res.status(201).json({
    success: true,
    data: await service.addNote(req.params.customerId, payload, req.auth),
  });
}

async function updateCareStatus(req, res) {
  const payload = assertValid(careStatusSchema, req.body);
  res.status(200).json({
    success: true,
    data: await service.updateCareStatus(req.params.customerId, payload, req.auth),
  });
}

module.exports = {
  addNote,
  exportCustomersCsv,
  getCustomer,
  getSummary,
  listCustomers,
  listTimeline,
  updateCareStatus,
};
