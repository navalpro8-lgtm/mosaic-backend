// Subscription resume / onboarding status / expiry against a REAL Mongo
// (mongodb-memory-server) with a stubbed Stripe client. All data is synthetic.
//
// Closes the mock-only gap in #405/#407's unit tests:
//   1. Resume's `applicationId: null` query matches a pending record whose
//      applicationId field is MISSING (records created before the FE sent it),
//      and never crosses into a record that has a different application id.
//   2. Onboarding status prefers the ACTIVE subscription over a newer pending one.
//   3. Ended-subscription webhooks expire pending records only; an active plan
//      is never downgraded.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const mongoose = require('mongoose');
const { startHarness, resetDatabase, stopHarness } = require('./setup/harness');

const stripeCalls = { subscriptionsCreate: 0, customersCreate: 0, retrieve: [] };
let stripeSubscriptions = new Map();

function syntheticStripe() {
  return {
    prices: {
      retrieve: async (id) => ({ id, product: 'prod_synthetic', deleted: false }),
    },
    customers: {
      create: async () => {
        stripeCalls.customersCreate += 1;
        return { id: 'cus_synthetic_new' };
      },
    },
    subscriptions: {
      create: async () => {
        stripeCalls.subscriptionsCreate += 1;
        return {
          id: 'sub_synthetic_new',
          status: 'incomplete',
          latest_invoice: { id: 'in_new', status: 'open', confirmation_secret: { client_secret: 'cs_new' } },
        };
      },
      retrieve: async (id) => {
        stripeCalls.retrieve.push(id);
        const sub = stripeSubscriptions.get(id);
        if (!sub) throw Object.assign(new Error('No such subscription'), { code: 'resource_missing', statusCode: 404 });
        return { id, ...sub };
      },
      cancel: async (id) => ({ id, status: 'canceled' }),
    },
    invoices: { retrieve: async (id) => ({ id, status: 'open' }) },
    webhooks: { constructEvent: (payload) => JSON.parse(payload.toString()) },
  };
}

const CONTROLLERS = [
  '../../helpers/stripePlan.js',
  '../../controllers/subscriptionController.js',
  '../../controllers/webhookController.js',
  '../../controllers/vendorOnboarding.controller.js',
].map((rel) => path.resolve(__dirname, rel));

let Subscription;
let subscriptionController;
let webhookController;
let onboardingController;

function loadControllersWithSyntheticStripe() {
  const client = syntheticStripe();
  const previousLoad = Module._load;
  Module._load = function syntheticStripeLoad(request, parent, isMain) {
    if (request === 'stripe') {
      function StripeMock() {
        return client;
      }
      StripeMock.Stripe = StripeMock;
      return StripeMock;
    }
    return previousLoad.call(this, request, parent, isMain);
  };
  try {
    for (const file of CONTROLLERS) delete require.cache[file];
    subscriptionController = require(CONTROLLERS[1]);
    webhookController = require(CONTROLLERS[2]);
    onboardingController = require(CONTROLLERS[3]);
  } finally {
    Module._load = previousLoad;
  }
}

function res() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
}

test.before(async () => {
  await startHarness();
  process.env.STRIPE_SUBSCRIPTION_WEBHOOK_SECRET = 'whsec_synthetic_integration';
  Subscription = require('../../models/Subscription');
  loadControllersWithSyntheticStripe();
});

test.afterEach(async () => {
  stripeSubscriptions = new Map();
  stripeCalls.subscriptionsCreate = 0;
  stripeCalls.customersCreate = 0;
  stripeCalls.retrieve = [];
  await resetDatabase();
});

test.after(async () => {
  await stopHarness();
});

async function seedPlan() {
  const _id = new mongoose.Types.ObjectId();
  await mongoose.connection.collection('subscriptionplans').insertOne({
    _id,
    name: 'Synthetic Launch Plan',
    price: 239.88,
    currency: 'usd',
    interval: 'year',
    intervalCount: 1,
    durationInDays: 365,
    stripeProductId: 'prod_synthetic',
    stripePriceId: `price_synthetic_${_id}`,
    limits: { productListings: 3, serviceListings: 3, foodListings: 3, imageLimit: 5, videoLimit: 0 },
  });
  return _id;
}

// Inserted through the raw collection so a field can be truly ABSENT (not null).
async function seedSubscription(fields) {
  const doc = {
    _id: new mongoose.Types.ObjectId(),
    paymentStatus: 'PENDING',
    payerEmail: 'synthetic@example.test',
    startDate: new Date('2026-11-01T00:00:00Z'),
    endDate: new Date('2027-11-01T00:00:00Z'),
    ...fields,
  };
  await Subscription.collection.insertOne(doc);
  return doc;
}

function createRequest(userId, planId, body = {}) {
  return {
    user: { _id: userId, email: 'synthetic@example.test', name: 'Synthetic Vendor' },
    body: { planId: String(planId), ...body },
    query: {},
  };
}

test('resume: applicationId null matches a pending record whose field is missing', async () => {
  const userId = new mongoose.Types.ObjectId();
  const planId = await seedPlan();
  const legacy = await seedSubscription({
    userId,
    subscriptionPlanId: planId,
    stripeSubscriptionId: 'sub_synthetic_legacy',
    status: 'pending',
    createdAt: new Date('2026-11-27T00:00:00Z'),
  });
  assert.equal('applicationId' in legacy, false, 'fixture must have no applicationId field at all');
  stripeSubscriptions.set('sub_synthetic_legacy', {
    status: 'incomplete',
    latest_invoice: { id: 'in_legacy', status: 'open', amount_due: 23988, confirmation_secret: { client_secret: 'cs_legacy' } },
  });

  const response = res();
  await subscriptionController.createSubscription(createRequest(userId, planId), response);

  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body.data.resumed, true);
  assert.equal(String(response.body.data.subscriptionId), String(legacy._id));
  assert.equal(response.body.data.clientSecret, 'cs_legacy');
  assert.equal(stripeCalls.subscriptionsCreate, 0, 'no second Stripe subscription');
  assert.equal(stripeCalls.customersCreate, 0, 'no second Stripe customer');
  assert.equal(await Subscription.countDocuments({ userId }), 1);
});

test('resume: a request without applicationId never resumes another application\'s record', async () => {
  const userId = new mongoose.Types.ObjectId();
  const planId = await seedPlan();
  await seedSubscription({
    userId,
    subscriptionPlanId: planId,
    stripeSubscriptionId: 'sub_synthetic_other_app',
    applicationId: 'APP-SYNTHETIC-OTHER',
    status: 'pending',
  });
  stripeSubscriptions.set('sub_synthetic_other_app', {
    status: 'incomplete',
    latest_invoice: { id: 'in_other', status: 'open', confirmation_secret: { client_secret: 'cs_other' } },
  });

  const response = res();
  await subscriptionController.createSubscription(createRequest(userId, planId), response);

  assert.equal(response.statusCode, 201, JSON.stringify(response.body));
  assert.notEqual(response.body.data.clientSecret, 'cs_other');
  assert.equal(stripeCalls.retrieve.includes('sub_synthetic_other_app'), false);
});

async function onboardingStatusFor(userId) {
  const applicationId = `APP-SYNTHETIC-${userId}`;
  await mongoose.connection.collection('vendoronboardingstage1').insertOne({
    applicationId,
    userId,
    status: 'verified',
    businessProfileImage: { url: '' },
    businessBio: '',
  });
  const response = res();
  await onboardingController.getStatusByApplicationId(
    { params: { applicationId }, user: { _id: userId, role: 'business_owner' } },
    response
  );
  assert.equal(response.body?.success, true, JSON.stringify(response.body));
  return response.body.data;
}

test('status: an active plan wins over a newer pending attempt', async () => {
  const userId = new mongoose.Types.ObjectId();
  const planId = await seedPlan();
  await seedSubscription({
    userId,
    subscriptionPlanId: planId,
    stripeSubscriptionId: 'sub_synthetic_active',
    status: 'active',
    paymentStatus: 'COMPLETED',
    createdAt: new Date('2026-11-27T00:00:00Z'),
  });
  await seedSubscription({
    userId,
    subscriptionPlanId: planId,
    stripeSubscriptionId: 'sub_synthetic_newer_pending',
    status: 'pending',
    createdAt: new Date('2026-11-28T00:00:00Z'),
  });

  const data = await onboardingStatusFor(userId);
  assert.equal(data.currentStage, 3);
  assert.notEqual(data.status, 'Stage 2 - Payment Pending');
});

async function deliverWebhook(event) {
  const response = res();
  await webhookController.handleSubscriptionWebhook(
    { headers: { 'stripe-signature': 't=1,v1=synthetic' }, body: Buffer.from(JSON.stringify(event)) },
    response
  );
  return response;
}

test('expiry: ended Stripe subscriptions expire pending records and never downgrade active', async () => {
  const userId = new mongoose.Types.ObjectId();
  const planId = await seedPlan();
  const active = await seedSubscription({
    userId,
    subscriptionPlanId: planId,
    stripeSubscriptionId: 'sub_synthetic_active_ended',
    status: 'active',
    paymentStatus: 'COMPLETED',
  });
  const pending = await seedSubscription({
    userId,
    subscriptionPlanId: planId,
    stripeSubscriptionId: 'sub_synthetic_pending_ended',
    status: 'pending',
  });

  for (const event of [
    { type: 'customer.subscription.deleted', data: { object: { id: 'sub_synthetic_active_ended', status: 'canceled' } } },
    { type: 'customer.subscription.updated', data: { object: { id: 'sub_synthetic_active_ended', status: 'incomplete_expired' } } },
    { type: 'customer.subscription.updated', data: { object: { id: 'sub_synthetic_pending_ended', status: 'incomplete_expired' } } },
  ]) {
    const response = await deliverWebhook(event);
    assert.equal(response.statusCode, 200, `${event.type}: ${JSON.stringify(response.body)}`);
  }

  const activeAfter = await Subscription.findById(active._id).lean();
  const pendingAfter = await Subscription.findById(pending._id).lean();
  assert.equal(activeAfter.status, 'active', 'an active plan is never downgraded');
  assert.equal(activeAfter.paymentStatus, 'COMPLETED');
  assert.equal(pendingAfter.status, 'expired');
});
