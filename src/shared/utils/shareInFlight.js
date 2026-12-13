function shareInFlight(pending, key, read) {
  if (!pending.has(key)) {
    const result = Promise.resolve().then(read).finally(() => pending.delete(key));
    pending.set(key, result);
  }
  return pending.get(key);
}

module.exports = shareInFlight;
