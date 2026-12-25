jest.mock('../../../src/modules/media/repositories/mediaAsset.repository', () => ({
  create: jest.fn(),
  findById: jest.fn(),
  findByIds: jest.fn(),
  findIdsByOriginalFilename: jest.fn(),
  list: jest.fn(),
  markDiscardedIfMetadataMatches: jest.fn(),
}));

jest.mock('../../../src/modules/media/services/wasabiStorage.service', () => ({ putObject: jest.fn(), deleteObject: jest.fn(), presignDownload: jest.fn() }));

jest.mock('cloudinary', () => ({
  v2: {
    config: jest.fn(),
    uploader: {
      destroy: jest.fn(),
      upload_stream: jest.fn(),
    },
  },
}));

jest.mock('https', () => ({
  get: jest.fn(),
}));

jest.mock('../../../src/modules/auth/public', () => ({
  projectAction: require('../../../src/modules/auth/services/actionAccess.service').projectAction,
  canAction: jest.fn(),
  personalSellerAccountId: require('../../../src/modules/auth/services/sellerAccess.service').personalSellerAccountId,
  canAccessScope: jest.fn(),
}));

jest.mock('../../../src/modules/chat/public', () => ({
  canReadConversation: jest.fn(),
}));

jest.mock('../../../src/modules/production/public', () => ({
  canReadSellerTaskAsset: jest.fn(),
  canReadTaskById: jest.fn(),
  canReadAssignedTaskInputAsset: jest.fn(),
}));

jest.mock('../../../src/modules/design/public', () => ({
  canReadIdeaAsset: jest.fn(),
  canReadSellerAsset: jest.fn(),
  canReadApprovedPsdAsset: jest.fn(),
}));
jest.mock('../../../src/modules/catalog/public', () => ({ canReadSellerAsset: jest.fn() }));

const EventEmitter = require('events');
const { createHash } = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { PassThrough, Readable, Writable } = require('stream');
const cloudinary = require('cloudinary').v2;
const wasabi = require('../../../src/modules/media/services/wasabiStorage.service');
const authPublic = require('../../../src/modules/auth/public');
const chatPublic = require('../../../src/modules/chat/public');
const productionPublic = require('../../../src/modules/production/public');
const repository = require('../../../src/modules/media/repositories/mediaAsset.repository');
const service = require('../../../src/modules/media/services/mediaAsset.service');
const {
  createIdleTimeoutTransform,
  createPeekClassificationTransform,
} = require('../../../src/shared/network/safeRemoteFetchStream');

describe('mediaAsset.service', () => {
  test('attachment requires the upload owner and a matching shop for private uploads', async () => {
    const auth = { actionRbac: true, accountId: 'u1' };
    const asset = { shopId: 'A', metadata: { uploadedBy: 'u1' } };
    await expect(service.assertAttachableAsset(asset, 'A', auth)).resolves.toBeUndefined();
    await expect(service.assertAttachableAsset(asset, 'B', auth)).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.assertAttachableAsset(asset, 'A', { ...auth, accountId: 'u2' }))
      .rejects.toMatchObject({ statusCode: 403 });
  });

  test('Seller file download needs an owned task reference, not only global media read', async () => {
    const design = require('../../../src/modules/design/public');
    const asset = { _id: '660000000000000000000901', metadata: { source: 'DESIGN_SUBMISSION' } };
    repository.findById.mockResolvedValue(asset);
    authPublic.canAccessScope.mockReturnValue(true);
    const auth = { accountId: 'seller-a', roles: ['SALES'], permissions: ['MEDIA:READ'] };
    design.canReadSellerAsset.mockResolvedValue(false);
    productionPublic.canReadSellerTaskAsset.mockResolvedValue(false);
    await expect(service.getAuthorizedAsset('660000000000000000000901', auth)).rejects.toMatchObject({ statusCode: 403 });
    design.canReadSellerAsset.mockResolvedValue(true);
    expect(await service.getAuthorizedAsset('660000000000000000000901', auth)).toMatchObject({ _id: asset._id });
  });
  let root;
  let previousRoot;

  beforeEach(async () => {
    jest.clearAllMocks();
    previousRoot = process.env.MEDIA_STORAGE_ROOT;
    delete process.env.MEDIA_STORAGE_PROVIDER;
    delete process.env.CLOUDINARY_CLOUD_NAME;
    delete process.env.CLOUDINARY_API_KEY;
    delete process.env.CLOUDINARY_API_SECRET;
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'media-store-'));
    process.env.MEDIA_STORAGE_ROOT = root;
    repository.create.mockImplementation(async (payload) => ({ _id: '660000000000000000000901', ...payload }));
  });

  afterEach(async () => {
    if (previousRoot === undefined) {
      delete process.env.MEDIA_STORAGE_ROOT;
    } else {
      process.env.MEDIA_STORAGE_ROOT = previousRoot;
    }

    await fs.promises.rm(root, { recursive: true, force: true });
  });

  test('stores and reads an employee avatar privately with Cloudinary configured in development', async () => {
    const restoreEnv = jest.replaceProperty(process, 'env', {
      ...process.env,
      APP_ENV: 'development',
      OUTBOUND_MODE: 'blocked',
      MEDIA_STORAGE_PROVIDER: 'cloudinary',
    });
    const bytes = Buffer.from('employee avatar bytes');

    try {
      const asset = await service.storeAsset({
        stream: Readable.from([bytes]),
        filename: 'avatar.png',
        mimeType: 'image/png',
        metadata: { source: 'HR_AVATAR' },
      });
      repository.findById.mockResolvedValue(asset);

      expect(asset).toMatchObject({ provider: 'local', metadata: { source: 'HR_AVATAR', privateStorage: true } });
      await expect(service.withAssetLocalReadFile(
        asset._id, ({ localPath }) => fs.promises.readFile(localPath), { allowDevelopmentAvatar: true },
      )).resolves.toEqual(bytes);
      await expect(service.getPublicDownloadUrl(asset._id)).rejects.toMatchObject({ statusCode: 403 });
    } finally {
      restoreEnv.restore();
    }
  });

  test.each([
    ['chat.png', 'image/png', 12, 'cloudinary'],
    ['chat.pdf', 'application/pdf', 10 * 1024 * 1024 + 1, 'wasabi'],
  ])('stores a direct %s upload privately on disk in development', async (filename, mimeType, size, provider) => {
    const restoreEnv = jest.replaceProperty(process, 'env', {
      ...process.env,
      APP_ENV: 'development',
      OUTBOUND_MODE: 'blocked',
      MEDIA_STORAGE_PROVIDER: provider,
    });
    const bytes = Buffer.alloc(size, 0x41);
    try {
      const asset = await service.storeAsset({
        stream: Readable.from([bytes]),
        filename,
        mimeType,
        metadata: { source: 'MEDIA_UPLOAD', uploadedBy: '660000000000000000000901' },
        maxBytes: bytes.length,
      });

      expect(asset).toMatchObject({ provider: 'local', size, metadata: { privateStorage: true } });
      const stored = await fs.promises.readFile(path.join(root, asset.relativeStoragePath));
      expect(createHash('sha256').update(stored).digest('hex')).toBe(asset.sha256);
      expect(cloudinary.uploader.upload_stream).not.toHaveBeenCalled();
      expect(wasabi.putObject).not.toHaveBeenCalled();
      repository.findById.mockResolvedValue(asset);
      await expect(service.getPublicDownloadUrl(asset._id)).rejects.toMatchObject({ statusCode: 403 });
    } finally {
      restoreEnv.restore();
    }
  });

  test.each(['IDEA_OUTPUT', 'IDEA_REFERENCE'])('stores private %s bytes locally on isolated develop', async assetPurpose => {
    const local = jest.replaceProperty(process, 'env', { ...process.env, APP_ENV: 'development',
      OUTBOUND_MODE: 'blocked', MEDIA_STORAGE_PROVIDER: 'cloudinary' });
    try {
      const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
      const input = { path: path.join(root, 'file.png'), originalname: 'file.png', mimetype: 'image/png', size: bytes.length };
      await fs.promises.writeFile(input.path, Buffer.from('not png'));
      await expect(service.validateIdeaUpload(input, assetPurpose)).rejects.toMatchObject({ code: 'MEDIA_FILE_TYPE_INVALID' });
      await fs.promises.writeFile(input.path, bytes);
      await service.validateIdeaUpload(input, assetPurpose);
      const policy = require('../../../src/modules/media/services/uploadPolicy').getUploadPolicy();
      expect(policy).toMatchObject({ ideaMultipartEnabled: false, ideaDirectMaxBytes: expect.any(Number) });
      const stored = await service.storeAsset({ stream: Readable.from([bytes]), assetPurpose, filename: input.originalname,
        metadata: { source: assetPurpose }, mimeType: input.mimetype, maxBytes: bytes.length });
      expect(stored).toMatchObject({ provider: 'local', assetPurpose, uploadStatus: 'READY', metadata: { privateStorage: true } });
      expect(await fs.promises.readFile(path.join(root, stored.relativeStoragePath))).toEqual(bytes);
      expect(wasabi.putObject).not.toHaveBeenCalled();
    } finally {
      local.restore();
    }
  });

  test('streams a Wasabi upload with the correct length and digest', async () => {
    process.env.MEDIA_STORAGE_PROVIDER = 'wasabi';
    let body;
    wasabi.putObject.mockImplementation(async (input) => {
      expect(input.body).toBeInstanceOf(Readable);
      expect(input.contentLength).toBe(11);
      const chunks = [];
      for await (const chunk of input.body) chunks.push(chunk);
      body = Buffer.concat(chunks).toString();
    });
    const asset = await service.storeAsset({
      stream: Readable.from(['hello ', 'world']), filename: 'original.psd',
      mimeType: 'application/octet-stream', ownerType: 'PRODUCTION_TASK', maxBytes: 1024,
    });
    expect(body).toBe('hello world');
    expect(asset).toMatchObject({ provider: 'wasabi', size: 11, metadata: { privateStorage: true } });
    expect(asset.sha256).toBe('b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9');
  });

  test('removes the temporary Wasabi upload when the upload fails', async () => {
    process.env.MEDIA_STORAGE_PROVIDER = 'wasabi';
    const makeTemp = jest.spyOn(fs.promises, 'mkdtemp');
    wasabi.putObject.mockRejectedValueOnce(new Error('upload failed'));
    try {
      await expect(service.storeAsset({
        stream: Readable.from(['original']), filename: 'original.psd',
        ownerType: 'PRODUCTION_TASK', maxBytes: 1024,
      })).rejects.toThrow('upload failed');
      const tempDir = await makeTemp.mock.results[0].value;
      await expect(fs.promises.stat(tempDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(repository.create).not.toHaveBeenCalled();
    } finally {
      makeTemp.mockRestore();
    }
  });

  test('a listing preview can use Cloudinary when originals use Wasabi', async () => {
    process.env.MEDIA_STORAGE_PROVIDER = 'wasabi';
    process.env.CLOUDINARY_CLOUD_NAME = 'cloud-name';
    process.env.CLOUDINARY_API_KEY = 'api-key';
    process.env.CLOUDINARY_API_SECRET = 'api-secret';
    cloudinary.uploader.upload_stream.mockImplementation((options, callback) => new Writable({
      write(chunk, encoding, done) { done(); },
      final(done) { callback(null, { public_id: 'listing', resource_type: 'image', secure_url: 'https://res.cloudinary.com/cloud-name/image/upload/listing.png' }); done(); },
    }));
    const asset = await service.storeAsset({
      stream: Readable.from([Buffer.from('preview')]), filename: 'preview.png',
      mimeType: 'image/png', ownerType: 'ETSY_LISTING_IMAGE', maxBytes: 1024,
      storageProvider: 'cloudinary',
    });
    expect(asset.provider).toBe('cloudinary');
  });

  test('scaled output provider does not redirect unrelated uploads to Wasabi', async () => {
    process.env.PRODUCTION_SCALED_OUTPUT_STORAGE_PROVIDER = 'wasabi';
    try {
      const asset = await service.storeAsset({
        stream: Readable.from([Buffer.from('preview')]),
        filename: 'preview.png',
        mimeType: 'image/png',
        ownerType: 'ETSY_LISTING_IMAGE',
        maxBytes: 1024,
      });
      expect(asset.provider).toBe('local');
    } finally {
      delete process.env.PRODUCTION_SCALED_OUTPUT_STORAGE_PROVIDER;
    }
  });

  test('storeAsset writes stream, computes metadata, and stores redacted URL only', async () => {
    const result = await service.storeAsset({
      stream: Readable.from([Buffer.from('hello '), Buffer.from('world')]),
      filename: '../custom file.zip',
      mimeType: 'application/zip',
      sourceUrlRedacted: 'https://zme-caps.amazon.com/t/file.zip?[REDACTED]',
      sourceUrlHash: 'url-hash',
      metadata: { classification: 'zip' },
      shopId: '660000000000000000000111',
      ownerType: 'PRODUCTION_TASK',
      ownerId: '660000000000000000000222',
      maxBytes: 1024,
    });

    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      originalFilename: 'custom file.zip',
      mimeType: 'application/zip',
      size: 11,
      sourceUrlRedacted: 'https://zme-caps.amazon.com/t/file.zip?[REDACTED]',
      sourceUrlHash: 'url-hash',
      metadata: { classification: 'zip' },
      shopId: '660000000000000000000111',
      ownerType: 'PRODUCTION_TASK',
      ownerId: '660000000000000000000222',
    }));
    expect(repository.create.mock.calls[0][0].sha256).toHaveLength(64);
    expect(repository.create.mock.calls[0][0].relativeStoragePath).not.toContain('..');
    await expect(fs.promises.stat(path.join(root, result.relativeStoragePath))).resolves.toMatchObject({ size: 11 });
  });

  test('storeAsset preserves ZIP magic bytes after peek classification transform', async () => {
    const source = Readable.from([
      Buffer.from([0x50, 0x4B]),
      Buffer.from([0x03, 0x04, 0x41, 0x42]),
    ]).pipe(createPeekClassificationTransform({
      statusCode: 200,
      contentType: 'application/zip',
    }));

    const result = await service.storeAsset({
      stream: source,
      filename: 'custom.zip',
      mimeType: 'application/zip',
      sourceUrlRedacted: 'https://example.test/custom.zip',
      sourceUrlHash: 'hash',
      maxBytes: 1024,
    });

    const saved = await fs.promises.readFile(path.join(root, result.relativeStoragePath));
    expect(saved.subarray(0, 2)).toEqual(Buffer.from([0x50, 0x4B]));
  });

  test('storeAsset deletes temp file when stream exceeds maxBytes', async () => {
    await expect(service.storeAsset({
      stream: Readable.from([Buffer.alloc(5), Buffer.alloc(5)]),
      filename: 'too-big.zip',
      mimeType: 'application/zip',
      sourceUrlRedacted: 'https://example.test/too-big.zip',
      sourceUrlHash: 'hash',
      maxBytes: 8,
    })).rejects.toMatchObject({ code: 'MEDIA_ASSET_TOO_LARGE' });

    const files = await fs.promises.readdir(root, { recursive: true });
    expect(files.filter((file) => String(file).endsWith('.part'))).toHaveLength(0);
    expect(repository.create).not.toHaveBeenCalled();
  });

  test('storeAsset deletes partial file when stream idle timeout fails pipeline', async () => {
    jest.useFakeTimers();
    const source = new PassThrough();
    const promise = service.storeAsset({
      stream: source.pipe(createIdleTimeoutTransform(25)),
      filename: 'idle.zip',
      mimeType: 'application/zip',
      sourceUrlRedacted: 'https://example.test/idle.zip',
      sourceUrlHash: 'hash',
      maxBytes: 1024,
    });

    source.write(Buffer.from([0x50, 0x4B, 0x03, 0x04]));
    await Promise.resolve();
    jest.advanceTimersByTime(26);

    await expect(promise).rejects.toMatchObject({ code: 'REMOTE_STREAM_IDLE_TIMEOUT' });
    const files = await fs.promises.readdir(root, { recursive: true });
    expect(files.filter((file) => String(file).endsWith('.part'))).toHaveLength(0);
    expect(files.filter((file) => !String(file).startsWith('tmp'))).toHaveLength(0);
    expect(repository.create).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  test('storeAsset deletes final file when database insert fails after rename', async () => {
    const dbError = new Error('db insert failed');
    repository.create.mockRejectedValueOnce(dbError);

    await expect(service.storeAsset({
      stream: Readable.from([Buffer.from('complete file')]),
      filename: 'complete.zip',
      mimeType: 'application/zip',
      sourceUrlRedacted: 'https://example.test/complete.zip',
      sourceUrlHash: 'hash',
      maxBytes: 1024,
    })).rejects.toBe(dbError);

    const files = await fs.promises.readdir(root, { recursive: true });
    expect(files.filter((file) => !String(file).startsWith('tmp'))).toHaveLength(0);
    expect(repository.create).toHaveBeenCalledTimes(1);
  });

  test.each([false, true])('Cloudinary upload persists or cleans up a failed import write (failure=%s)', async (failWrite) => {
    process.env.MEDIA_STORAGE_PROVIDER = 'cloudinary';
    process.env.CLOUDINARY_CLOUD_NAME = 'cloud-name';
    process.env.CLOUDINARY_API_KEY = 'api-key';
    process.env.CLOUDINARY_API_SECRET = 'api-secret';
    cloudinary.uploader.upload_stream.mockImplementation((options, callback) => {
      const chunks = [];
      return new Writable({
        write(chunk, encoding, done) {
          chunks.push(chunk);
          done();
        },
        final(done) {
          callback(null, {
            public_id: 'lng/custom/file',
            resource_type: 'image',
            secure_url: 'https://res.cloudinary.com/cloud-name/image/upload/lng/custom/file.png',
            bytes: Buffer.concat(chunks).length,
            format: 'png',
          });
          done();
        },
      });
    });

    if (failWrite) repository.create.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 11000 }));
    const operation = service.storeAsset({
      stream: Readable.from([Buffer.from('cloud image')]),
      filename: 'image.png',
      mimeType: 'image/png',
      sourceUrlRedacted: 'https://example.test/image.png',
      sourceUrlHash: 'hash',
      metadata: { extractedFromZip: true },
      shopId: '660000000000000000000111',
      ownerType: failWrite ? 'ETSY_IMPORT' : 'CUSTOMIZATION_PAYLOAD',
      ownerId: '660000000000000000000333',
      maxBytes: 1024,
    });

    if (failWrite) {
      await expect(operation).rejects.toThrow('duplicate');
      expect(cloudinary.uploader.destroy).toHaveBeenCalledWith('lng/custom/file', { resource_type: 'image' });
      return;
    }
    const result = await operation;

    expect(cloudinary.config).toHaveBeenCalledWith({
      cloud_name: 'cloud-name',
      api_key: 'api-key',
      api_secret: 'api-secret',
    });
    expect(cloudinary.uploader.upload_stream).toHaveBeenCalledWith(expect.objectContaining({
      resource_type: 'image',
      folder: 'lng-system/media',
      public_id: expect.stringMatching(/^image-/),
    }), expect.any(Function));
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      originalFilename: 'image.png',
      storageFilename: 'lng/custom/file',
      relativeStoragePath: 'https://res.cloudinary.com/cloud-name/image/upload/lng/custom/file.png',
      provider: 'cloudinary',
      providerAssetId: 'lng/custom/file',
      resourceType: 'image',
      secureUrl: 'https://res.cloudinary.com/cloud-name/image/upload/lng/custom/file.png',
      mimeType: 'image/png',
      size: 11,
      sha256: expect.any(String),
      metadata: { extractedFromZip: true },
      shopId: '660000000000000000000111',
      ownerType: 'CUSTOMIZATION_PAYLOAD',
      ownerId: '660000000000000000000333',
    }));
    expect(result.provider).toBe('cloudinary');
    const files = await fs.promises.readdir(root, { recursive: true });
    expect(files.filter((file) => !String(file).startsWith('tmp'))).toHaveLength(0);
  });

  test('discardUnattachedAsset rejects mismatched upload metadata without deleting storage', async () => {
    repository.markDiscardedIfMetadataMatches.mockResolvedValue(null);

    await expect(service.discardUnattachedAsset(
      '660000000000000000000901',
      { source: 'PRODUCTION_SCALED_OUTPUT', taskId: 'task-1', fileCheckId: 'check-1', uploadedBy: 'user-1' },
      'QC_PASS_CAS_LOST',
    )).rejects.toMatchObject({ code: 'MEDIA_ASSET_DISCARD_NOT_ALLOWED' });

    expect(cloudinary.uploader.destroy).not.toHaveBeenCalled();
  });

  test('discardUnattachedAsset keeps a tombstone and deletes local storage', async () => {
    const localPath = path.join(root, 'orphan.png');
    await fs.promises.writeFile(localPath, 'orphan');
    repository.markDiscardedIfMetadataMatches.mockResolvedValue({
      _id: '660000000000000000000901',
      provider: 'local',
      relativeStoragePath: 'orphan.png',
    });

    await service.discardUnattachedAsset(
      '660000000000000000000901',
      { source: 'PRODUCTION_SCALED_OUTPUT', taskId: 'task-1', fileCheckId: 'check-1', uploadedBy: 'user-1' },
      'QC_PASS_CAS_LOST',
    );

    expect(repository.markDiscardedIfMetadataMatches).toHaveBeenCalledWith(
      '660000000000000000000901',
      { source: 'PRODUCTION_SCALED_OUTPUT', taskId: 'task-1', fileCheckId: 'check-1', uploadedBy: 'user-1' },
      'QC_PASS_CAS_LOST',
    );
    expect(fs.existsSync(localPath)).toBe(false);
  });

  test('discardUnattachedAsset deletes Cloudinary storage using recorded identifiers', async () => {
    process.env.CLOUDINARY_CLOUD_NAME = 'cloud-name';
    process.env.CLOUDINARY_API_KEY = 'api-key';
    process.env.CLOUDINARY_API_SECRET = 'api-secret';
    repository.markDiscardedIfMetadataMatches.mockResolvedValue({
      _id: '660000000000000000000901',
      provider: 'cloudinary',
      providerAssetId: 'lng-system/media/orphan',
      resourceType: 'image',
    });
    cloudinary.uploader.destroy.mockResolvedValue({ result: 'ok' });

    await service.discardUnattachedAsset(
      '660000000000000000000901',
      { source: 'PRODUCTION_SCALED_OUTPUT', taskId: 'task-1', fileCheckId: 'check-1', uploadedBy: 'user-1' },
      'QC_PASS_CAS_LOST',
    );

    expect(cloudinary.uploader.destroy).toHaveBeenCalledWith(
      'lng-system/media/orphan',
      { resource_type: 'image' },
    );
  });

  test('withAssetLocalReadFile passes safe local file only inside callback', async () => {
    const filePath = path.join(root, 'asset.zip');
    await fs.promises.writeFile(filePath, Buffer.from('zip'));
    repository.findById.mockResolvedValue({
      _id: '660000000000000000000901',
      relativeStoragePath: 'asset.zip',
      mimeType: 'application/zip',
      size: 3,
      sha256: 'a'.repeat(64),
    });
    const callback = jest.fn(async ({ mediaAsset, localPath }) => {
      expect(localPath).toBe(filePath);
      expect(mediaAsset.size).toBe(3);
      return { inspected: true };
    });

    const result = await service.withAssetLocalReadFile('660000000000000000000901', callback);

    expect(repository.findById).toHaveBeenCalledWith('660000000000000000000901');
    expect(callback).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ inspected: true });
  });

  test.each([
    ['development', 'HR_AVATAR', 'original', true, 'original'],
    ['development', 'HR_AVATAR', null, true, null],
    ['development', 'HR_AVATAR', 'tampered', true, null],
    ['development', 'HR_AVATAR', 'original', false, 'remote'],
    ['development', 'DESIGN_SUBMISSION', 'original', true, 'remote'],
    ['production', 'HR_AVATAR', 'original', true, 'remote'],
  ])('reads an HR avatar in %s (%s, local bytes: %s, opt-in: %s)', async (appEnv, source, bytes, allowDevelopmentAvatar, expected) => {
    const environment = jest.replaceProperty(process, 'env', { ...process.env, APP_ENV: appEnv });
    try {
      const sha256 = createHash('sha256').update('original').digest('hex');
      const directory = path.join(root, 'dev-avatars');
      const localPath = path.join(directory, sha256);
      await fs.promises.mkdir(directory);
      if (bytes !== null) await fs.promises.writeFile(localPath, bytes);
      const asset = {
        _id: '660000000000000000000901',
        provider: 'cloudinary',
        metadata: { source },
        secureUrl: 'https://res.cloudinary.com/example/image/upload/avatar.png',
        mimeType: 'image/png',
        size: 8,
        sha256,
      };
      repository.findById.mockResolvedValue(asset);
      https.get.mockImplementationOnce(() => { throw new Error('remote read'); });
      const read = service.withAssetLocalReadFile(
        asset._id,
        ({ localPath: filename }) => filename === null ? null : fs.promises.readFile(filename, 'utf8'),
        { allowDevelopmentAvatar },
      );

      if (expected !== 'remote') {
        await expect(read).resolves.toBe(expected);
        expect(https.get).not.toHaveBeenCalled();
      } else {
        await expect(read).rejects.toThrow('remote read');
        expect(https.get).toHaveBeenCalledTimes(1);
      }
    } finally {
      https.get.mockReset();
      environment.restore();
    }
  });

  test.each(['MEDIA:READ', 'MEDIA:DOWNLOAD'])('checks %s and DESIGN:READ together on the approved PSD task', async (actionPolicy) => {
    const design = require('../../../src/modules/design/public');
    const asset = { _id: 'asset', assetPurpose: 'PSD_TEMPLATE', uploadStatus: 'READY' };
    repository.findById.mockResolvedValue(asset);
    const shop = (scopeId, permissions) => ({ scopeType: 'shop', scopeId, permissions });
    const auth = { actionRbac: true, actionPolicy, accountId: 'reader',
      scopes: [shop('a', [actionPolicy]), shop('b', ['DESIGN:READ'])] };
    await expect(service.getAuthorizedAsset(asset._id, auth)).rejects.toMatchObject({ statusCode: 403 });
    expect(design.canReadApprovedPsdAsset).not.toHaveBeenCalled();

    const grants = { ...auth, permissions: ['DESIGN:READ'] };
    design.canReadApprovedPsdAsset.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(service.getAuthorizedAsset(asset._id, grants)).resolves.toEqual(asset);
    expect(design.canReadApprovedPsdAsset).toHaveBeenCalledWith(asset._id, expect.objectContaining({
      actionPolicy: actionPolicy + '+DESIGN:READ',
      scopes: [shop('a', [actionPolicy, 'DESIGN:READ'])],
    }));
    await expect(service.getAuthorizedAsset(asset._id, grants)).rejects.toMatchObject({ statusCode: 403 });
    for (const overrides of [{ ownerId: 'other' }, { shopId: 'b' }, { uploadStatus: 'PENDING' },
      { assetPurpose: 'OTHER' }, { discardedAt: new Date() }, { isDiscarded: true }]) {
      repository.findById.mockResolvedValueOnce({ ...asset, ...overrides });
      await expect(service.getAuthorizedAsset(asset._id, grants)).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(design.canReadApprovedPsdAsset).toHaveBeenCalledTimes(2);
  });

  test('only delegates ready ownerless PSD templates to the approved design task check', async () => {
    const design = require('../../../src/modules/design/public');
    const asset = { _id: '660000000000000000000901', assetPurpose: 'PSD_TEMPLATE', uploadStatus: 'READY' };
    const auth = { accountId: 'designer' };
    authPublic.canAccessScope.mockReturnValue(false);
    repository.findById.mockResolvedValue(asset);
    design.canReadApprovedPsdAsset.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(service.getAuthorizedAsset(asset._id, auth)).resolves.toEqual(asset);
    expect(design.canReadApprovedPsdAsset).toHaveBeenCalledWith(asset._id, auth);
    await expect(service.getAuthorizedAsset(asset._id, auth)).rejects.toMatchObject({ statusCode: 403 });
    for (const overrides of [
      { ownerType: 'CATALOG' }, { ownerId: 'other' }, { shopId: 'shop' },
      { assetPurpose: 'OTHER' }, { uploadStatus: 'PENDING' }, { discardedAt: new Date() },
    ]) {
      repository.findById.mockResolvedValueOnce({ ...asset, ...overrides });
      await expect(service.getAuthorizedAsset(asset._id, auth)).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(design.canReadApprovedPsdAsset).toHaveBeenCalledTimes(2);
  });

  test('getAuthorizedAsset permits matching shop scope and global media reads', async () => {
    const scopedAsset = { _id: '660000000000000000000901', shopId: '660000000000000000000111' };
    repository.findById.mockResolvedValueOnce(scopedAsset);
    authPublic.canAccessScope.mockReturnValueOnce(true);

    await expect(service.getAuthorizedAsset('660000000000000000000901', { accountId: 'reader' }))
      .resolves.toBe(scopedAsset);
    expect(authPublic.canAccessScope).toHaveBeenCalledWith(
      { accountId: 'reader' },
      'MEDIA:READ',
      { scopeType: 'SHOP', scopeId: scopedAsset.shopId },
    );

    const legacyAsset = { _id: '660000000000000000000902', shopId: null };
    repository.findById.mockResolvedValueOnce(legacyAsset);
    authPublic.canAccessScope.mockReturnValueOnce(true);
    await expect(service.getAuthorizedAsset('660000000000000000000902', { accountId: 'reader' }))
      .resolves.toBe(legacyAsset);
    expect(authPublic.canAccessScope).toHaveBeenLastCalledWith(
      { accountId: 'reader' },
      'MEDIA:READ',
      { scopeType: null, scopeId: null },
    );
  });

  test('getAuthorizedAsset permits chat participants to read chat-owned assets', async () => {
    const chatAsset = {
      _id: '660000000000000000000901',
      ownerType: 'CHAT',
      ownerId: '660000000000000000000123',
      shopId: null,
    };
    repository.findById.mockResolvedValueOnce(chatAsset);
    authPublic.canAccessScope.mockReturnValue(false);
    chatPublic.canReadConversation.mockResolvedValue(true);

    await expect(service.getAuthorizedAsset('660000000000000000000901', { accountId: 'reader' }))
      .resolves.toBe(chatAsset);
    expect(chatPublic.canReadConversation).toHaveBeenCalledWith(
      '660000000000000000000123',
      { accountId: 'reader' },
    );
  });

  test('private Wasabi originals reject the public route and use expiring vendor links', async () => {
    const asset = { _id: '660000000000000000000903', provider: 'wasabi', providerAssetId: 'original/key', uploadStatus: 'READY', metadata: { privateStorage: true } };
    repository.findById.mockResolvedValue(asset);
    wasabi.presignDownload.mockResolvedValue('https://signed.example/link');
    await expect(service.getPublicDownloadUrl(asset._id)).rejects.toMatchObject({ statusCode: 403 });
    process.env.API_PUBLIC_BASE_URL = 'https://api.example.test';
    try {
      await expect(service.getPublicAssetUrl(asset._id, { expiresIn: 3600 })).resolves.toBe('https://signed.example/link');
      expect(wasabi.presignDownload).toHaveBeenCalledWith(expect.objectContaining({ key: 'original/key', expiresIn: 3600 }));
    } finally { delete process.env.API_PUBLIC_BASE_URL; }
  });

  test('getPublicAssetUrl returns only vendor-visible provider URLs', async () => {
    repository.findById.mockResolvedValueOnce({
      _id: '660000000000000000000903',
      provider: 'cloudinary',
      secureUrl: 'https://res.cloudinary.com/demo/image/upload/front.png',
      uploadStatus: 'READY',
    });

    await expect(service.getPublicAssetUrl('660000000000000000000903'))
      .resolves.toBe('https://res.cloudinary.com/demo/image/upload/front.png');

    repository.findById.mockResolvedValueOnce({
      _id: '660000000000000000000904',
      provider: 'local',
      uploadStatus: 'READY',
    });

    await expect(service.getPublicAssetUrl('660000000000000000000904')).resolves.toBeNull();
  });

  test('order report archives cannot be read through the generic media API', async () => {
    const archive = { _id: 'archive', ownerType: 'EXTERNAL_ORDER_IMPORT', shopId: 'shop' };
    const publicAsset = { _id: 'normal', ownerType: 'CHAT' };
    repository.findById.mockResolvedValue(archive);
    repository.findByIds.mockResolvedValue([archive, publicAsset]);
    authPublic.canAccessScope.mockReturnValue(true);
    await expect(service.getAuthorizedAsset('archive', { accountId: 'media-reader' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.assertMediaAssetExists('archive')).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.assertMediaAssetReady('archive')).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.getAssetsByIds(['archive', 'normal'])).resolves.toEqual([publicAsset]);
  });

  test('getAuthorizedAsset rejects cross-shop reads', async () => {
    repository.findById.mockResolvedValueOnce({
      _id: '660000000000000000000901',
      shopId: '660000000000000000000111',
    });
    authPublic.canAccessScope.mockReturnValue(false);

    await expect(service.getAuthorizedAsset('660000000000000000000901', { accountId: 'reader' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'AUTHORIZATION_ERROR' });
  });

  test.each(['CATALOG_LISTING', 'CUSTOMIZATION_PAYLOAD'])('allows referenced %s inputs through assigned task access', async (ownerType) => {
    const asset = { _id: '660000000000000000000901', ownerType, shopId: 'shop' };
    repository.findById.mockResolvedValueOnce(asset);
    authPublic.canAccessScope.mockReturnValue(false);
    productionPublic.canReadAssignedTaskInputAsset.mockResolvedValueOnce(true);
    const context = { accountId: 'designer' };
    await expect(service.getAuthorizedAsset(asset._id, context)).resolves.toEqual(asset);
    expect(productionPublic.canReadAssignedTaskInputAsset).toHaveBeenCalledWith(asset._id, context);
  });

  test('getAuthorizedAsset permits readable production task assets', async () => {
    repository.findById.mockResolvedValueOnce({
      _id: '660000000000000000000901',
      shopId: '660000000000000000000111',
      ownerType: 'PRODUCTION_TASK',
      ownerId: '660000000000000000000222',
    });
    authPublic.canAccessScope.mockReturnValue(false);
    productionPublic.canReadTaskById.mockResolvedValueOnce(true);
    const authContext = {
      accountId: '660000000000000000000999',
      permissions: [],
      scopes: [{
        scopeType: 'team',
        scopeId: '660000000000000000000123',
        permissions: ['DESIGN:REVIEW'],
      }],
    };

    await expect(service.getAuthorizedAsset('660000000000000000000901', authContext))
      .resolves.toMatchObject({ _id: '660000000000000000000901' });
    expect(productionPublic.canReadTaskById).toHaveBeenCalledWith('660000000000000000000222', authContext);
  });

  test('withAssetLocalReadFile rejects paths outside storage root', async () => {
    repository.findById.mockResolvedValue({
      _id: '660000000000000000000901',
      relativeStoragePath: '..\\outside.zip',
      size: 3,
    });

    await expect(service.withAssetLocalReadFile('660000000000000000000901', jest.fn()))
      .rejects.toMatchObject({ code: 'MEDIA_STORAGE_PATH_INVALID' });
  });

  test('withAssetLocalReadFile rejects missing files', async () => {
    repository.findById.mockResolvedValue({
      _id: '660000000000000000000901',
      relativeStoragePath: 'missing.zip',
      size: 3,
    });

    await expect(service.withAssetLocalReadFile('660000000000000000000901', jest.fn()))
      .rejects.toMatchObject({ statusCode: 404, code: 'RESOURCE_NOT_FOUND' });
  });

  test('withAssetLocalReadFile rejects missing asset as not found', async () => {
    repository.findById.mockResolvedValue(null);

    await expect(service.withAssetLocalReadFile('660000000000000000000901', jest.fn()))
      .rejects.toMatchObject({ statusCode: 404, code: 'RESOURCE_NOT_FOUND' });
  });

  test('withAssetLocalReadFile materializes local asset from secureUrl when local file is missing', async () => {
    repository.findById.mockResolvedValue({
      _id: '660000000000000000000901',
      provider: 'local',
      relativeStoragePath: 'missing.zip',
      secureUrl: 'https://res.cloudinary.com/cloud/raw/upload/file.zip',
      size: 3,
    });
    https.get.mockImplementation((url, callback) => {
      const response = Readable.from([Buffer.from('zip')]);
      response.statusCode = 200;
      process.nextTick(() => callback(response));
      return new EventEmitter();
    });
    let callbackPath;

    const result = await service.withAssetLocalReadFile('660000000000000000000901', async ({ localPath }) => {
      callbackPath = localPath;
      expect(await fs.promises.readFile(localPath, 'utf8')).toBe('zip');
      return 'read';
    });

    expect(result).toBe('read');
    expect(https.get).toHaveBeenCalledWith('https://res.cloudinary.com/cloud/raw/upload/file.zip', expect.any(Function));
    expect(fs.existsSync(callbackPath)).toBe(false);
  });

  test('withReadAccess cleans temporary local files after callback failure', async () => {
    const tempFile = path.join(root, 'tmp-read.zip');
    await fs.promises.writeFile(tempFile, Buffer.from('zip'));

    await expect(service.withReadAccess({
      mediaAsset: { _id: '660000000000000000000901' },
      localPath: tempFile,
      cleanup: async () => fs.promises.rm(tempFile, { force: true }),
    }, async () => {
      throw new Error('inspect failed');
    })).rejects.toThrow('inspect failed');

    expect(fs.existsSync(tempFile)).toBe(false);
  });

  test('withAssetLocalReadFile materializes Cloudinary asset to temporary file and cleans it', async () => {
    repository.findById.mockResolvedValue({
      _id: '660000000000000000000901',
      provider: 'cloudinary',
      secureUrl: 'https://res.cloudinary.com/cloud/image/upload/file.zip',
      size: 3,
    });
    https.get.mockImplementation((url, callback) => {
      const response = Readable.from([Buffer.from('zip')]);
      response.statusCode = 200;
      process.nextTick(() => callback(response));
      return new EventEmitter();
    });
    let callbackPath;

    const result = await service.withAssetLocalReadFile('660000000000000000000901', async ({ localPath }) => {
      callbackPath = localPath;
      expect(fs.existsSync(localPath)).toBe(true);
      expect(await fs.promises.readFile(localPath, 'utf8')).toBe('zip');
      return 'read';
    });

    expect(result).toBe('read');
    expect(https.get).toHaveBeenCalledWith('https://res.cloudinary.com/cloud/image/upload/file.zip', expect.any(Function));
    expect(fs.existsSync(callbackPath)).toBe(false);
  });

  test('withAssetLocalReadFile forwards a caller deadline without invoking the reader after cancellation', async () => {
    repository.findById.mockResolvedValue({ provider: 'cloudinary', secureUrl: 'https://example.invalid/asset.csv' });
    const controller = new AbortController();
    const callback = jest.fn();
    https.get.mockImplementation((_url, options) => {
      const request = new EventEmitter();
      process.nextTick(() => {
        controller.abort();
        request.emit('error', new Error(options.signal?.aborted ? 'Download aborted' : 'Abort signal was not forwarded'));
      });
      return request;
    });
    await expect(service.withAssetLocalReadFile('660000000000000000000901', callback, { signal: controller.signal }))
      .rejects.toThrow('Download aborted');
    expect(callback).not.toHaveBeenCalled();
  });

  test('assertMediaAssetExists returns asset or throws controlled 404', async () => {
    repository.findById.mockResolvedValueOnce({ _id: '660000000000000000000901' });
    await expect(service.assertMediaAssetExists('660000000000000000000901'))
      .resolves.toMatchObject({ _id: '660000000000000000000901' });

    repository.findById.mockResolvedValueOnce(null);
    await expect(service.assertMediaAssetExists('660000000000000000000902'))
      .rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND', statusCode: 404 });
  });

  test('assertMediaAssetReady rejects an incomplete multipart asset', async () => {
    repository.findById.mockResolvedValue({ _id: '660000000000000000000901', uploadStatus: 'UPLOADING' });

    await expect(service.assertMediaAssetReady('660000000000000000000901'))
      .rejects.toMatchObject({ code: 'MEDIA_ASSET_NOT_READY', statusCode: 409 });
  });

  test('getAssetsByIds returns unique assets for non-empty ids only', async () => {
    repository.findByIds.mockResolvedValue([
      { _id: '660000000000000000000901', originalFilename: 'design.psd' },
    ]);

    const result = await service.getAssetsByIds([
      '660000000000000000000901',
      '660000000000000000000901',
      null,
    ]);

    expect(repository.findByIds).toHaveBeenCalledWith(['660000000000000000000901']);
    expect(result).toEqual([{ _id: '660000000000000000000901', originalFilename: 'design.psd' }]);
  });

  test('findAssetIdsByOriginalFilename delegates a normalized filename prefix', async () => {
    repository.findIdsByOriginalFilename.mockResolvedValue(['660000000000000000510007']);

    await expect(service.findAssetIdsByOriginalFilename('  master ')).resolves.toEqual([
      '660000000000000000510007',
    ]);
    expect(repository.findIdsByOriginalFilename).toHaveBeenCalledWith('master', undefined);
  });

  test('findAssetIdsByOriginalFilename forwards the report lookup limit', async () => {
    repository.findIdsByOriginalFilename.mockResolvedValue([]);

    await service.findAssetIdsByOriginalFilename('master', 5001);

    expect(repository.findIdsByOriginalFilename).toHaveBeenCalledWith('master', 5001);
  });

  test('media list respects owner access, separate download permission and upload status', async () => {
    const { toMediaAssetListDto } = require('../../../src/modules/media/dtos/mediaAsset.dto');
    const ready = { _id: 'a', shopId: 'shop-a', ownerType: 'PRODUCTION_TASK', uploadStatus: 'READY' };
    repository.list.mockResolvedValueOnce({ items: [
      ready,
      { ...ready, _id: 'b', shopId: 'shop-b' },
      { ...ready, _id: 'c', uploadStatus: 'ABORTED' },
      { ...ready, _id: 'd', ownerType: 'DESIGN_TASK' },
    ] });
    authPublic.canAction.mockImplementation((_, code, scope) =>
      code !== 'DESIGN:READ' && !(code === 'MEDIA:DOWNLOAD' && scope?.scopeId === 'shop-b'));
    const result = await service.listAssets({}, { actionRbac: true });
    expect(toMediaAssetListDto(result).items).toMatchObject([
      { canRead: true, canDownload: true, downloadUrl: '/api/media/assets/a/download' },
      { canRead: true, canDownload: false, downloadUrl: null },
      { canRead: true, canDownload: false, downloadUrl: null },
      { canRead: false, canDownload: false, downloadUrl: null },
    ]);
  });

  test('listAssets delegates validated query to repository', async () => {
    const page = { items: [], pagination: { total: 0, page: 1, limit: 20 } };
    repository.list.mockResolvedValue(page);
    await expect(service.listAssets({ status: 'ACTIVE', page: 1, limit: 20 })).resolves.toBe(page);
  });
});

describe('private idea assets', () => {
  const design = require('../../../src/modules/design/public');
  const auth = { accountId: 'worker', permissions: ['MEDIA:READ', 'DESIGN:READ'] };
  const asset = { _id: 'asset', provider: 'wasabi', assetPurpose: 'IDEA_OUTPUT', ownerId: 'task',
    uploadStatus: 'READY', originalFilename: 'output.png', metadata: { uploadedBy: 'worker', privateStorage: true } };
  beforeEach(() => {
    repository.findById.mockResolvedValue(asset);
    authPublic.canAccessScope.mockReturnValue(true);
  });
  test('requires a readable task even for a media reader and never creates a public URL', async () => {
    design.canReadIdeaAsset.mockResolvedValue(false);
    await expect(service.getAuthorizedDownloadUrl('asset', auth)).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.getPublicAssetUrl('asset')).resolves.toBeNull();
    await expect(service.getPublicDownloadUrl('asset')).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.assertMediaAssetReady('asset')).rejects.toMatchObject({ statusCode: 404 });
    design.canReadIdeaAsset.mockResolvedValue(true);
    await expect(service.getAuthorizedAsset('asset', auth)).resolves.toEqual(asset);
    expect(design.canReadIdeaAsset).toHaveBeenCalledWith('asset', auth);
  });
  test('binds READY output to owner, uploader and requested kind', async () => {
    const input = { purpose: 'IDEA_OUTPUT', taskId: 'task', accountId: 'worker', kind: 'PNG' };
    await expect(service.assertIdeaAssetReady('asset', input)).resolves.toEqual(asset);
    for (const patch of [{ taskId: 'other' }, { accountId: 'other' }, { purpose: 'IDEA_REFERENCE' }, { kind: 'PSD' }]) {
      await expect(service.assertIdeaAssetReady('asset', { ...input, ...patch })).rejects.toThrow();
    }
    for (const patch of [{ uploadStatus: 'UPLOADING' }, { discardedAt: new Date() }]) {
      repository.findById.mockResolvedValueOnce({ ...asset, ...patch });
      await expect(service.assertIdeaAssetReady('asset', input)).rejects.toThrow();
    }
  });
});
