// #498 BUG-06: the partner dashboard showed the business's active local
// Subscription while My Account (GET /api/subscriptions/current) said "No
// active subscription found", because that endpoint only asked Stripe and
// silently swallowed Stripe errors (e.g. a placeholder/foreign subscription id).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const controllerPath = path.resolve(__dirname, '../../controllers/subscriptions.controller.js');

function mockResponse() {
  return {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

const stripeSubscription = {
  id: 'sub_real',
  customer: 'cus_real',
  status: 'active',
  current_period_end: 1782604800,
  cancel_at_period_end: false,
  items: { data: [{ price: { id: 'price_growth', nickname: 'Growth', unit_amount: 47988, currency: 'usd', recurring: { interval: 'year', interval_count: 1 } } }] },
};

const localSubscription = {
  _id: 'local_sub_1',
  subscriptionPlanId: 'plan_legacy',
  stripeSubscriptionId: 'mbh_synthetic_subscription_vendorA_product',
  status: 'active',
  endDate: new Date('2027-11-17T00:00:00Z'),
};

const plan = { _id: 'plan_legacy', name: 'Legacy Plan', price: 959.88, currency: 'usd', interval: 'year', intervalCount: 1 };

function load({ business, local = localSubscription, retrieve, list }) {
  const originalLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'stripe') {
      return class Stripe {
        constructor() {
          return {
            subscriptions: {
              retrieve: retrieve || (async () => { throw Object.assign(new Error('No such subscription: secret-ish detail'), { code: 'resource_missing', type: 'StripeInvalidRequestError' }); }),
              list: list || (async () => ({ data: [] })),
            },
          };
        }
      };
    }
    if (request.endsWith('models/Business')) return { findById: async () => business };
    if (request.endsWith('models/SubscriptionPlan')) return { findById: async () => plan };
    if (request.endsWith('models/Subscription')) {
      return { findById: async () => local, findOne: () => ({ sort: async () => local }) };
    }
    return originalLoad(request, parent, isMain);
  };
  delete require.cache[controllerPath];
  const controller = require(controllerPath);
  Module._load = originalLoad;
  return controller;
}

function biz(overrides = {}) {
  return { _id: 'biz_1', owner: 'owner_1', subscriptionId: 'local_sub_1', save: async () => {}, ...overrides };
}

async function call(controller) {
  const res = mockResponse();
  await controller.getCurrentSubscriptionForBusiness({ user: { id: 'owner_1' }, query: { businessId: 'biz_1' } }, res);
  return res;
}

function captureWarn(fn) {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => lines.push(args.join(' '));
  return fn().finally(() => { console.warn = original; }).then((value) => ({ value, lines }));
}

test('Stripe has no subscription (placeholder id): returns the local subscription the dashboard shows', async () => {
  const controller = load({ business: biz() });
  const { value: res, lines } = await captureWarn(() => call(controller));

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.subscription, {
    id: 'local_sub_1',
    planId: 'plan_legacy',
    planName: 'Legacy Plan',
    price: 959.88,
    currency: 'USD',
    interval: 'year',
    intervalCount: 1,
    status: 'active',
    currentPeriodEnd: '2027-11-17T00:00:00.000Z',
    cancelAtPeriodEnd: false,
    source: 'local',
  });
  assert.equal(lines.length, 1, 'the Stripe failure is logged');
  assert.match(lines[0], /"code":"resource_missing"/);
  assert.doesNotMatch(lines[0], /secret-ish detail|No such subscription/, 'never logs the Stripe message');
});

test('a Stripe subscription is still preferred and marked source stripe', async () => {
  const controller = load({ business: biz({ stripeSubscriptionId: 'sub_real' }), retrieve: async () => stripeSubscription });
  const res = await call(controller);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.subscription.id, 'sub_real');
  assert.equal(res.body.subscription.source, 'stripe');
  assert.equal(res.body.subscription.price, 479.88);
});

test('Stripe list failure with no local subscription: 502, not "no subscription" and no Stripe message', async () => {
  const controller = load({
    business: biz({ subscriptionId: null, stripeCustomerId: 'cus_real' }),
    local: null,
    list: async () => { throw Object.assign(new Error('Invalid API Key provided: sk_test_***'), { type: 'StripeAuthenticationError' }); },
  });
  const { value: res } = await captureWarn(() => call(controller));

  assert.equal(res.statusCode, 502);
  assert.equal(res.body.code, 'SUBSCRIPTION_LOOKUP_FAILED');
  assert.doesNotMatch(JSON.stringify(res.body), /API Key|sk_test/);
});

test('no Stripe ids and no local subscription: 200 with null (genuinely none)', async () => {
  const controller = load({ business: biz({ subscriptionId: null }), local: null });
  const res = await call(controller);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.subscription, null);
});
