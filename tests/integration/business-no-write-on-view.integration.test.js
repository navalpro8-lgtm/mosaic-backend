/**
 * #498 staging data bug: opening /partners/mbh-synthetic-vendor-a-services
 * renamed that business to "[QA-SYNTH] Vendor A Goods".
 *
 * Cause: GET /api/business/:slug ran a "profile backfill" whenever the
 * per-user onboarding record had a logo/cover/language/address/minority value
 * the viewed business lacked, and that sync copied the onboarding record's
 * businessName, bio, email, phone, address and social links onto whichever
 * business was open.
 *
 * Contract now:
 *  - viewing a business never writes;
 *  - an explicit Edit Profile save syncs only the business it targets;
 *  - for a business other than the onboarding-linked one, only the profile
 *    fields that save sent (bio, logo, banner, language) are written; name,
 *    slug, type, email, phone, address and social links never are.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

// The controller module builds a Stripe client at load; no Stripe call is made here.
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_integration_mock_key_000000000';

const Business = require('../../models/Business');
const Subscription = require('../../models/Subscription');
const VendorOnboarding = require('../../models/VendorOnboardingStage1');
require('../../models/SubscriptionPlan');
const { syncBusinessFromOnboarding, SIBLING_PROFILE_FIELDS } = require('../../utils/syncBusinessFromOnboarding');

let mongoServer;
const userId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439021');
const planId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439043');

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});
test.after(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});
test.beforeEach(async () => {
  for (const collection of Object.values(mongoose.connection.collections)) await collection.deleteMany({});
});

async function subscription(createdAt) {
  return new Subscription({
    userId,
    subscriptionPlanId: planId,
    stripeSubscriptionId: `sub_${new mongoose.Types.ObjectId()}`,
    paymentStatus: 'COMPLETED',
    startDate: new Date('2026-11-01T00:00:00Z'),
    endDate: new Date('2027-11-01T00:00:00Z'),
    status: 'active',
    createdAt,
  }).save();
}

const SERVICES = {
  businessName: '[QA-SYNTH] Vendor A Services',
  slug: 'mbh-synthetic-vendor-a-services',
  listingType: 'service',
  description: 'Synthetic service storefront for staging QA. Not a real business.',
  email: 'services@example.test',
  address: { street: '100 Example Way', city: 'Norfolk', state: 'VA', zipCode: '23510', country: 'USA' },
};

// The staging shape: Goods is linked to the onboarding record (which now has
// a logo and language from an Edit Profile save on Goods); Services has neither.
async function vendorA() {
  const subGoods = await subscription(new Date('2026-11-20T00:00:00Z'));
  const subServices = await subscription(new Date('2026-11-21T00:00:00Z'));
  const goods = await new Business({
    owner: userId, businessName: '[QA-SYNTH] Vendor A Goods', slug: 'mbh-synthetic-vendor-a-goods',
    listingType: 'product', subscriptionId: subGoods._id, subscriptionPlanId: planId, subscriptionStatus: 'active',
  }).save();
  const services = await new Business({
    owner: userId, ...SERVICES, subscriptionId: subServices._id, subscriptionPlanId: planId, subscriptionStatus: 'active',
  }).save();
  const onboarding = await new VendorOnboarding({
    userId,
    businessId: goods._id,
    businessName: '[QA-SYNTH] Vendor A Goods',
    businessBio: '[QA-SYNTH] Synthetic goods vendor for staging QA. Not a real business.',
    businessType: 'product',
    businessEmail: 'goods@example.test',
    businessPhone: '7575550100',
    website: 'https://example.invalid/goods',
    language: 'English',
    businessProfileImage: { url: 'https://example.invalid/goods-logo.png', verified: false },
    status: 'verified',
  }).save();
  return { goods, services, onboarding };
}

const snapshot = async (id) => {
  const { updatedAt, __v, ...rest } = await Business.findById(id).lean();
  return JSON.parse(JSON.stringify(rest));
};

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

test('GET /api/business/:slug (the workspace page) never writes the viewed business', async () => {
  const { goods, services } = await vendorA();
  const before = await snapshot(services._id);
  const goodsBefore = await snapshot(goods._id);
  const { getBusinessBySlug } = require('../../controllers/businessController');

  const res = response();
  await getBusinessBySlug({ params: { slug: SERVICES.slug }, user: { _id: userId } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.business.businessName, SERVICES.businessName);
  assert.deepEqual(await snapshot(services._id), before, 'viewed business unchanged');
  assert.deepEqual(await snapshot(goods._id), goodsBefore, 'linked business unchanged');
  // The linked business too: its onboarding has a logo/language it lacks,
  // which is exactly what used to trigger the view-time "backfill".
  const raw = async (id) => JSON.parse(JSON.stringify(await Business.findById(id).lean()));
  const goodsRaw = await raw(goods._id);
  const viewGoods = response();
  await getBusinessBySlug({ params: { slug: 'mbh-synthetic-vendor-a-goods' }, user: { _id: userId } }, viewGoods);
  assert.equal(viewGoods.statusCode, 200);
  assert.deepEqual(await raw(goods._id), goodsRaw, 'viewing the linked business writes nothing either (incl. updatedAt)');
  assert.equal(viewGoods.body.data.business.logo, undefined, 'no logo copied in on view');
});

test('explicit save for a sibling business never copies name, type, contact, address or links', async () => {
  const { services, onboarding } = await vendorA();
  // Everything Edit Profile and the onboarding record could carry.
  await syncBusinessFromOnboarding({
    userId, onboarding, Business, Subscription,
    businessId: String(services._id),
    requestFields: ['businessName', 'businessEmail', 'businessPhone', 'website', 'businessType', 'address'],
  });
  const after = await Business.findById(services._id).lean();
  assert.equal(after.businessName, SERVICES.businessName);
  assert.equal(after.slug, SERVICES.slug);
  assert.equal(after.listingType, 'service');
  assert.equal(after.description, SERVICES.description);
  assert.equal(after.email, SERVICES.email);
  assert.equal(after.phone, undefined);
  assert.equal(after.socialLinks?.website || '', '');
  assert.equal(after.logo, undefined, 'logo not sent by this save');
});

test('explicit save for a sibling business writes the profile fields that save sent', async () => {
  const { services, onboarding } = await vendorA();
  onboarding.businessBio = 'Services bio typed on the Services Edit Profile page.';
  onboarding.businessProfileImage = { url: 'https://example.invalid/services-logo.png', verified: false };
  await onboarding.save();
  await syncBusinessFromOnboarding({
    userId, onboarding, Business, Subscription,
    businessId: String(services._id),
    requestFields: ['businessId', 'businessBio', 'businessProfileImage', 'language'],
  });
  const after = await Business.findById(services._id).lean();
  assert.equal(after.description, 'Services bio typed on the Services Edit Profile page.');
  assert.equal(after.logo, 'https://example.invalid/services-logo.png');
  assert.equal(after.language, 'English');
  assert.equal(after.businessName, SERVICES.businessName, 'name still never copied');
  assert.equal(after.email, SERVICES.email);
  assert.deepEqual(Object.keys(SIBLING_PROFILE_FIELDS).sort(), ['businessBio', 'businessProfileImage', 'featureBanner', 'language']);
});

test('a sibling sync without requestFields writes no profile fields', async () => {
  const { services, onboarding } = await vendorA();
  await syncBusinessFromOnboarding({ userId, onboarding, Business, Subscription, businessId: String(services._id) });
  const after = await Business.findById(services._id).lean();
  assert.equal(after.businessName, SERVICES.businessName);
  assert.equal(after.description, SERVICES.description);
  assert.equal(after.logo, undefined);
  assert.equal(after.language, undefined);
});

test('the onboarding-linked business keeps the full profile sync on an explicit save', async () => {
  const { goods, onboarding } = await vendorA();
  onboarding.businessName = '[QA-SYNTH] Vendor A Goods (renamed)';
  await onboarding.save();
  await syncBusinessFromOnboarding({
    userId, onboarding, Business, Subscription, businessId: String(goods._id), requestFields: ['businessBio'],
  });
  const after = await Business.findById(goods._id).lean();
  assert.equal(after.businessName, '[QA-SYNTH] Vendor A Goods (renamed)');
  assert.equal(after.email, 'goods@example.test');
  assert.equal(after.logo, 'https://example.invalid/goods-logo.png');
});

test('PUT /business-profile for a sibling business passes the sent fields through to the sync', async () => {
  const { services, onboarding } = await vendorA();
  // No logo, so the save cannot complete the profile (no admin email/SMS path).
  onboarding.businessProfileImage = undefined;
  await onboarding.save();
  const { updateBusinessProfile } = require('../../controllers/vendorOnboarding.controller');
  const res = response();
  await updateBusinessProfile({
    user: { _id: userId },
    body: { businessId: String(services._id), businessBio: 'Services bio from Edit Profile.', language: 'English' },
    query: {}, headers: {}, get: () => undefined,
  }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const after = await Business.findById(services._id).lean();
  assert.equal(after.description, 'Services bio from Edit Profile.');
  assert.equal(after.businessName, SERVICES.businessName);
  assert.equal(after.email, SERVICES.email);
});
