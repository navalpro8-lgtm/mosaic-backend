const test = require('node:test');
const assert = require('node:assert/strict');

const { syncBusinessFromOnboarding } = require('../../utils/syncBusinessFromOnboarding');

function makeModels() {
  const calls = { businessSaves: 0, subscriptionUpdates: 0 };
  function Business(doc) {
    Object.assign(this, doc, { _id: 'biz_new' });
  }
  Business.prototype.save = async function save() {
    calls.businessSaves += 1;
    return this;
  };
  Business.findOne = async () => null;
  const Subscription = {
    findOne: () => ({
      sort: async () => ({ _id: 'sub_local', status: 'active', subscriptionPlanId: 'plan_launch', businessId: null }),
    }),
    updateOne: async () => {
      calls.subscriptionUpdates += 1;
    },
  };
  return { Business, Subscription, calls };
}

// A legacy onboarding document whose full save() fails today's validation.
function legacyOnboarding(updates) {
  class OnboardingModel {
    static async updateOne(filter, update) {
      updates.push({ filter, update });
      return { acknowledged: true };
    }
    constructor(doc) {
      Object.assign(this, doc);
    }
    async save() {
      throw new Error('ValidationError: legacy field fails current schema');
    }
  }
  return new OnboardingModel({
    _id: 'onb_1',
    status: 'verified',
    businessName: 'Synthetic QA Co',
    businessBio: 'Synthetic bio',
    businessProfileImage: { url: 'https://example.test/logo.png' },
    businessType: 'service',
    businessId: null,
  });
}

test('links onboarding to the new Business with a single-field $set, so a legacy document cannot fail the sync (#418 review F3)', async () => {
  const updates = [];
  const onboarding = legacyOnboarding(updates);
  const { Business, Subscription, calls } = makeModels();

  const business = await syncBusinessFromOnboarding({ userId: 'u1', onboarding, Business, Subscription });

  assert.equal(business._id, 'biz_new');
  assert.equal(calls.businessSaves, 1);
  assert.deepEqual(updates, [{ filter: { _id: 'onb_1' }, update: { $set: { businessId: 'biz_new' } } }]);
  assert.equal(onboarding.businessId, 'biz_new');
  assert.equal(calls.subscriptionUpdates, 1, 'subscription reverse link still written');
});
