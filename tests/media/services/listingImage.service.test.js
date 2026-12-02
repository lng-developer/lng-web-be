jest.mock('../../../src/modules/media/repositories/mediaAsset.repository', () => ({ findListingImage: jest.fn(), upsertListingImage: jest.fn() }));
jest.mock('cloudinary', () => ({ v2: { config: jest.fn(), uploader: { upload_stream: jest.fn() } } }));
const { Writable } = require('stream');
const repo = require('../../../src/modules/media/repositories/mediaAsset.repository');
const cloudinary = require('cloudinary').v2;
const { storeListingImage } = require('../../../src/modules/media/services/listingImage.service');

beforeEach(() => {
  jest.resetAllMocks();
  process.env.CLOUDINARY_CLOUD_NAME = 'new-cloud';
  process.env.CLOUDINARY_API_KEY = 'key';
  process.env.CLOUDINARY_API_SECRET = 'secret';
});

test('uploads the image to the current cloud when a matching asset belongs to the old cloud', async () => {
  repo.findListingImage.mockResolvedValue({ _id: 'old', secureUrl: 'https://res.cloudinary.com/old-cloud/image/upload/old.png' });
  cloudinary.uploader.upload_stream.mockImplementation((options, callback) => new Writable({
    write(chunk, encoding, done) { done(); },
    final(done) { callback(null, { public_id: options.public_id, secure_url: 'https://res.cloudinary.com/new-cloud/image/upload/new.png' }); done(); },
  }));
  repo.upsertListingImage.mockResolvedValue({ _id: 'new', secureUrl: 'https://res.cloudinary.com/new-cloud/image/upload/new.png' });
  const result = await storeListingImage({ buffer: Buffer.from('89504e470d0a1a0a', 'hex'), shopId: 'shop', listingId: 'listing', sourceUrl: 'https://m.media-amazon.com/images/I/image.png' });
  expect(result._id).toBe('new');
  expect(repo.upsertListingImage).toHaveBeenCalledWith(expect.objectContaining({ secureUrl: 'https://res.cloudinary.com/new-cloud/image/upload/new.png' }), expect.any(Object));
});

test('reuses a matching asset in the current cloud without uploading', async () => {
  repo.findListingImage.mockResolvedValue({ _id: 'current', secureUrl: 'https://res.cloudinary.com/new-cloud/image/upload/current.png' });
  const result = await storeListingImage({ buffer: Buffer.from('89504e470d0a1a0a', 'hex'), shopId: 'shop', listingId: 'listing' });
  expect(result._id).toBe('current');
  expect(cloudinary.uploader.upload_stream).not.toHaveBeenCalled();
});
