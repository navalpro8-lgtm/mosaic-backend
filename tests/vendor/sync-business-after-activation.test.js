const test = require('node:test');
const assert = require('node:assert/strict');

const { syncBusinessAfterActivation } = require('../../utils/syncBusinessAfterActivation');
const { activateSubscriptionFromPaidInvoice } = require('../../utils/subscriptionInvoiceActivation');

const silent = { log() {}, error() {}, warn() {} };

function models({ onboarding = null, business = null } = {}) {
  const calls = { sync: [] };
  const VendorOnboarding = {
    findOne: () => ({ sort: async () => onboarding }),
  };
  const Business = {
    findOne: () => ({ select: () => ({ lean: async () => business }) }),
  };
  const sync = async (args) => {
    calls.sync.push(args);
    return { _id: 'biz_new' };
  };
  return { VendorOnboarding, Business, Subscription: {}, sync, calls };
}

const completeOnboarding = {
  status: 'verified',
  businessBio: 'Synthetic QA bio',
  businessProfileImage: { url: 'https://example.test/logo.png' },
};

test('#410: creates the Business after activation when the verified profile is complete and none exists', async () => {
  const m = models({ onboarding: completeOnboarding });
  const result = await syncBusinessAfterActivation({ userId: 'u1', ...m, logger: silent });
  assert.deepEqual(result, { synced: true, businessId: 'biz_new' });
  assert.equal(m.calls.sync.length, 1);
  assert.equal(m.calls.sync[0].userId, 'u1');
  assert.equal(m.calls.sync[0].onboarding, completeOnboarding);
});

test('#410: never touches an existing Business, an unverified application or an incomplete profile', async () => {
  const cases = [
    [{ onboarding: completeOnboarding, business: { _id: 'biz_existing' } }, 'business_exists'],
    [{ onboarding: { ...completeOnboarding, status: 'submitted' } }, 'not_verified'],
    [{ onboarding: { ...completeOnboarding, businessBio: '  ' } }, 'profile_incomplete'],
    [{ onboarding: { ...completeOnboarding, businessProfileImage: {} } }, 'profile_incomplete'],
    [{ onboarding: null }, 'no_onboarding'],
  ];
  for (const [state, reason] of cases) {
    const m = models(state);
    const result = await syncBusinessAfterActivation({ userId: 'u1', ...m, logger: silent });
    assert.equal(result.synced, false, reason);
    assert.equal(result.reason, reason);
    assert.equal(m.calls.sync.length, 0, `${reason}: no sync`);
  }
});

test('#410: a failing sync is reported, never thrown', async () => {
  const m = models({ onboarding: completeOnboarding });
  const result = await syncBusinessAfterActivation({
    userId: 'u1',
    ...m,
    sync: async () => {
      throw new Error('VENDOR_SUBSCRIPTION_REQUIRED');
    },
    logger: silent,
  });
  assert.deepEqual(result, { synced: false, reason: 'sync_failed' });
});

test('activation runs afterActivation once, and its failure never undoes the activation', async () => {
  let current = { _id: 'local1', status: 'pending', userId: 'u1' };
  const Subscription = {
    findOne: async () => current,
    findOneAndUpdate: async (filter, update) => {
      if (current.status === 'active') return null;
      current = { ...current, ...update.$set };
      return current;
    },
  };
  const stripe = { subscriptions: { retrieve: async () => ({ status: 'active' }) } };
  const invoice = { id: 'in_1', status: 'paid', parent: { subscription_details: { subscription: 'sub_1' } } };
  const after = [];

  const first = await activateSubscriptionFromPaidInvoice({
    stripe,
    Subscription,
    invoice,
    afterActivation: async (sub) => {
      after.push(sub.userId);
      throw new Error('sync blew up');
    },
    logger: silent,
  });
  const second = await activateSubscriptionFromPaidInvoice({
    stripe,
    Subscription,
    invoice,
    afterActivation: async (sub) => after.push(sub.userId),
    logger: silent,
  });

  assert.equal(first.activated, true);
  assert.equal(current.status, 'active');
  assert.equal(second.activated, false, 'already active: no second follow-up');
  assert.deepEqual(after, ['u1']);
});
