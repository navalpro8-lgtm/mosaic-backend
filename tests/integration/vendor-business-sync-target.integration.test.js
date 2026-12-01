/**
 * Real-schema proof (#498 item 4): a vendor with several businesses has ONE
 * onboarding record, so syncBusinessFromOnboarding must write only to the
 * business being edited, never to a sibling, never move a sibling's
 * subscription or the onboarding link, and never blank saved values.
 *
 * Before this fix the sync used Business.findOne({ owner }) (an arbitrary
 * business), copied empty onboarding fields over saved ones, set listingType
 * from the per-user onboarding record and re-linked the user's newest
 * subscription to whichever business it had picked.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Business = require('../../models/Business');
const Subscription = require('../../models/Subscription');
const VendorOnboarding = require('../../models/VendorOnboardingStage1');
const {
  syncBusinessFromOnboarding,
  BUSINESS_SYNC_TARGET_NOT_FOUND,
  BUSINESS_SYNC_TARGET_AMBIGUOUS,
} = require('../../utils/syncBusinessFromOnboarding');

let mongoServer;

const userId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
const otherUserId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439012');
const planId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439033');

test.before(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

test.beforeEach(async () => {
  for (const collection of Object.values(mongoose.connection.collections)) {
    await collection.deleteMany({});
  }
});

async function subscription(overrides = {}) {
  return new Subscription({
    userId,
    subscriptionPlanId: planId,
    stripeSubscriptionId: `sub_${new mongoose.Types.ObjectId()}`,
    paymentStatus: 'COMPLETED',
    startDate: new Date('2026-11-01T00:00:00Z'),
    endDate: new Date('2027-11-01T00:00:00Z'),
    status: 'active',
    ...overrides,
  }).save();
}

async function business(sub, overrides = {}) {
  const doc = await new Business({
    owner: userId,
    businessName: 'Sibling',
    listingType: 'product',
    email: 'saved@example.test',
    phone: '5550000000',
    address: { street: '1 Saved St', city: 'Norfolk', state: 'Virginia', country: 'United States', zipCode: '23510' },
    minorityCategories: ['Woman'],
    subscriptionId: sub._id,
    subscriptionPlanId: planId,
    subscriptionStatus: 'active',
    ...overrides,
  }).save();
  await Subscription.updateOne({ _id: sub._id }, { $set: { businessId: doc._id } });
  return doc;
}

async function onboarding(overrides = {}) {
  return new VendorOnboarding({
    userId,
    businessName: 'Edited Name',
    businessBio: 'Edited bio',
    businessType: 'product',
    status: 'verified',
    ...overrides,
  }).save();
}

// Two businesses for one owner, each with its own subscription. Goods (A) is
// created second, so its subscription is the user's newest.
async function twoBusinesses() {
  const subService = await subscription({ createdAt: new Date('2026-11-01T00:00:00Z') });
  const service = await business(subService, { businessName: 'Vendor A Services', listingType: 'service' });
  const subGoods = await subscription({ createdAt: new Date('2026-11-20T00:00:00Z') });
  const goods = await business(subGoods, { businessName: 'Vendor A Goods', listingType: 'product' });
  return { service, goods, subService, subGoods };
}

test('explicit businessId: updates only that business and keeps its own subscription', async () => {
  const { service, goods, subService, subGoods } = await twoBusinesses();
  const onb = await onboarding({ businessId: goods._id });

  const result = await syncBusinessFromOnboarding({
    userId, onboarding: onb, Business, Subscription, businessId: String(service._id),
  });

  assert.equal(String(result._id), String(service._id));
  const s = await Business.findById(service._id).lean();
  const g = await Business.findById(goods._id).lean();
  // #498 follow-up: the per-user onboarding name is not copied onto a business
  // other than the one the onboarding record is linked to.
  assert.equal(s.businessName, 'Vendor A Services', 'sibling keeps its own name');
  assert.equal(g.businessName, 'Vendor A Goods', 'linked business untouched');
  assert.equal(s.listingType, 'service', 'per-user onboarding type must not change a service business');
  assert.equal(String(s.subscriptionId), String(subService._id), 'keeps its own subscription, not the newest');
  assert.equal(String((await Subscription.findById(subGoods._id).lean()).businessId), String(goods._id));
  assert.equal(String((await VendorOnboarding.findById(onb._id).lean()).businessId), String(goods._id),
    'onboarding link is not moved by editing another business');
});

test('never overwrites saved values with empty onboarding values', async () => {
  const { goods } = await twoBusinesses();
  const onb = await onboarding({ businessEmail: '', businessPhone: '', address: { city: 'Richmond' }, minorityCategories: [] });

  await syncBusinessFromOnboarding({ userId, onboarding: onb, Business, Subscription, businessId: String(goods._id) });

  const g = await Business.findById(goods._id).lean();
  assert.equal(g.email, 'saved@example.test');
  assert.equal(g.phone, '5550000000');
  assert.equal(g.address.street, '1 Saved St', 'empty address parts keep saved values');
  assert.equal(g.address.city, 'Richmond', 'provided address parts update');
  assert.deepEqual(g.minorityCategories, ['Woman']);
});

test('several businesses and no target: 409 ambiguous, nothing written', async () => {
  const { service, goods } = await twoBusinesses();
  const onb = await onboarding();

  await assert.rejects(
    syncBusinessFromOnboarding({ userId, onboarding: onb, Business, Subscription }),
    (err) => err.code === BUSINESS_SYNC_TARGET_AMBIGUOUS && err.statusCode === 409,
  );
  assert.equal((await Business.findById(service._id).lean()).businessName, 'Vendor A Services');
  assert.equal((await Business.findById(goods._id).lean()).businessName, 'Vendor A Goods');
});

test('onboarding link selects the target when no businessId is sent', async () => {
  const { service, goods } = await twoBusinesses();
  const onb = await onboarding({ businessId: service._id });

  await syncBusinessFromOnboarding({ userId, onboarding: onb, Business, Subscription });

  assert.equal((await Business.findById(service._id).lean()).businessName, 'Edited Name');
  assert.equal((await Business.findById(goods._id).lean()).businessName, 'Vendor A Goods');
});

test("another owner's business id, or a malformed id: 404, nothing written", async () => {
  const { goods } = await twoBusinesses();
  const foreignSub = await subscription({ userId: otherUserId });
  const foreign = await new Business({
    owner: otherUserId, businessName: 'Foreign', listingType: 'product',
    subscriptionId: foreignSub._id, subscriptionPlanId: planId, subscriptionStatus: 'active',
  }).save();
  const onb = await onboarding({ businessId: goods._id });

  for (const businessId of [String(foreign._id), 'not-an-object-id']) {
    await assert.rejects(
      syncBusinessFromOnboarding({ userId, onboarding: onb, Business, Subscription, businessId }),
      (err) => err.code === BUSINESS_SYNC_TARGET_NOT_FOUND && err.statusCode === 404,
    );
  }
  assert.equal((await Business.findById(foreign._id).lean()).businessName, 'Foreign');
});

test('single-business owner without businessId keeps working (legacy path)', async () => {
  const sub = await subscription();
  const only = await business(sub, { businessName: 'Only Business' });
  const onb = await onboarding();

  const result = await syncBusinessFromOnboarding({ userId, onboarding: onb, Business, Subscription });

  assert.equal(String(result._id), String(only._id));
  assert.equal((await Business.findById(only._id).lean()).businessName, 'Edited Name');
  assert.equal(String((await VendorOnboarding.findById(onb._id).lean()).businessId), String(only._id));
});

test("a sibling's active subscription is never attached to another business", async () => {
  const subGoods = await subscription();
  const goods = await business(subGoods, { businessName: 'Vendor A Goods' });
  const expired = await subscription({ status: 'expired' });
  const service = await business(expired, { businessName: 'Vendor A Services', listingType: 'service' });
  const onb = await onboarding({ businessId: goods._id });

  await assert.rejects(
    syncBusinessFromOnboarding({ userId, onboarding: onb, Business, Subscription, businessId: String(service._id) }),
    (err) => err.code === 'VENDOR_SUBSCRIPTION_REQUIRED',
  );
  assert.equal(String((await Subscription.findById(subGoods._id).lean()).businessId), String(goods._id));
  assert.equal(String((await Business.findById(service._id).lean()).subscriptionId), String(expired._id));
});
