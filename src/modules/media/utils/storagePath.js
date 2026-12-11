function storagePathFromProvider(asset) {
  if (asset.provider === 'wasabi') return asset.providerAssetId;
  if (asset.provider === 'cloudinary') return asset.secureUrl;
  return null;
}

function compactStoragePath(asset) {
  const path = storagePathFromProvider(asset);
  if (!path || path !== asset.relativeStoragePath) return asset;
  const { relativeStoragePath, ...stored } = asset;
  return { ...stored, storagePathDerived: true };
}

function restoreStoragePath(asset) {
  if (!asset?.storagePathDerived) return asset;
  const { storagePathDerived, ...fields } = asset;
  const path = storagePathFromProvider(fields);
  if (!path) throw new Error('Media asset has no provider storage path');
  return { ...fields, relativeStoragePath: path };
}

module.exports = { compactStoragePath, restoreStoragePath, storagePathFromProvider };
