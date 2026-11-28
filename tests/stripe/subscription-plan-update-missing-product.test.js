const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const controllerPath = path.resolve(__dirname, '../../controllers/subscriptionPlanController.js');

function res() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

function load({ plan, productExists, retrieveError }) {
  const calls = { productsRetrieve: [], productsCreate: 0, pricesCreate: [], saves: 0 };
  const stripeClient = {
    products: {
      retrieve: async (id) => {
        calls.productsRetrieve.push(id);
        if (retrieveError) throw retrieveError;
        if (!productExists) throw Object.assign(new Error(`No such product: '${id}'`), { code: 'resource_missing' });
        return { id };
      },
      create: async (params, options) => { calls.productsCreate += 1; calls.productOptions = options; return { id: 'prod_new' }; },
    },
    prices: {
      create: async (params, options) => { calls.pricesCreate.push(params); calls.priceOptions = options; return { id: 'price_new' }; },
    },
  };
  plan.save = async () => { calls.saves += 1; return plan; };
  const original = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'stripe') return function Stripe() { return stripeClient; };
    if (request === '../models/SubscriptionPlan') return { findById: async () => plan };
    if (request === '../helpers/stripePlan') return { ensurePlanPrice: async () => ({}) };
    if (request === '../utils/audit/actionRegistry') return { ADMIN_AUDIT_ACTIONS: {}, ADMIN_AUDIT_TARGET_TYPES: {} };
    if (request === '../services/adminAuditService') {
      return { recordAdminAuditSuccess: async () => {}, buildFieldChangeSummary: () => ({}) };
    }
    return original.call(this, request, parent, isMain);
  };
  delete require.cache[controllerPath];
  try {
    return { controller: require(controllerPath), calls };
  } finally {
    Module._load = original;
    delete require.cache[controllerPath];
  }
}

const basePlan = () => ({
  _id: 'plan_growth',
  name: 'Growth Plan',
  price: 249,
  currency: 'usd',
  interval: 'year',
  intervalCount: 1,
  trialPeriodDays: 0,
  stripeProductId: 'prod_placeholder_TEST_ONLY',
  stripePriceId: 'price_placeholder_TEST_ONLY',
});

test('price update replaces a product id Stripe does not have, then creates the new price on it', async () => {
  const plan = basePlan();
  const { controller, calls } = load({ plan, productExists: false });
  const r = res();
  await controller.updateSubscriptionPlan({ params: { id: 'plan_growth' }, body: { price: 479.88 } }, r);

  assert.equal(r.statusCode, 200);
  assert.equal(calls.productsCreate, 1);
  assert.equal(calls.pricesCreate.length, 1);
  assert.equal(calls.pricesCreate[0].product, 'prod_new');
  assert.equal(calls.pricesCreate[0].unit_amount, 47988);
  assert.deepEqual(calls.pricesCreate[0].recurring, { interval: 'year', interval_count: 1 });
  assert.equal(plan.stripeProductId, 'prod_new');
  assert.equal(plan.stripePriceId, 'price_new');
  assert.equal(plan.price, 479.88);
  assert.equal(calls.saves, 1);
  // Retries after a timeout must not duplicate Stripe objects.
  assert.equal(calls.productOptions.idempotencyKey, 'plan-product:plan_growth');
  assert.equal(calls.priceOptions.idempotencyKey, 'plan-price:plan_growth:47988:usd:year:1:0');
});

test('price update keeps an existing Stripe product and creates no new product', async () => {
  const plan = basePlan();
  plan.stripeProductId = 'prod_real';
  const { controller, calls } = load({ plan, productExists: true });
  const r = res();
  await controller.updateSubscriptionPlan({ params: { id: 'plan_growth' }, body: { price: 479.88 } }, r);

  assert.equal(r.statusCode, 200);
  assert.deepEqual(calls.productsRetrieve, ['prod_real']);
  assert.equal(calls.productsCreate, 0);
  assert.equal(calls.pricesCreate[0].product, 'prod_real');
  assert.equal(plan.stripePriceId, 'price_new');
});

test('any other Stripe error on product lookup creates nothing and leaves the plan unsaved', async () => {
  const plan = basePlan();
  const { controller, calls } = load({
    plan,
    retrieveError: Object.assign(new Error('Stripe is down'), { code: 'api_connection_error', statusCode: 500 }),
  });
  const r = res();
  const originalError = console.error;
  console.error = () => {};
  try {
    await controller.updateSubscriptionPlan({ params: { id: 'plan_growth' }, body: { price: 479.88 } }, r);
  } finally {
    console.error = originalError;
  }

  assert.equal(r.statusCode, 500);
  assert.equal(calls.productsCreate, 0);
  assert.equal(calls.pricesCreate.length, 0);
  assert.equal(calls.saves, 0);
});

test('a 404 status without the resource_missing code also counts as a missing product', async () => {
  const plan = basePlan();
  const { controller, calls } = load({
    plan,
    retrieveError: Object.assign(new Error('Not found'), { statusCode: 404 }),
  });
  const r = res();
  await controller.updateSubscriptionPlan({ params: { id: 'plan_growth' }, body: { price: 479.88 } }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(calls.productsCreate, 1);
});
