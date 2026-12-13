// service_price is the surcharge in USD. price can include a different size's base price.
function twinklprintFees({ printServices, printTech }) {
  const fees = new Map();
  for (const service of Array.isArray(printServices) ? printServices : []) {
    if (!printTech || service?.print_tech !== printTech || typeof service.name !== 'string' || !service.name) continue;
    const amount = Math.round(service.service_price * 100);
    if (!Number.isFinite(service.service_price) || !Number.isSafeInteger(amount) || service.service_price < 0) continue;
    if (!fees.has(service.name)) fees.set(service.name, new Set());
    fees.get(service.name).add(amount);
  }
  return Array.from(fees, ([name, amounts]) => ({ name, amounts: [...amounts].sort((a, b) => a - b) }));
}

module.exports = twinklprintFees;
