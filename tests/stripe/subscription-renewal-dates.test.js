// #415: paid subscription invoices date the plan from Stripe's billing period,
// so a renewal moves endDate forward instead of leaving the checkout-time date.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  activateSubscriptionFromPaidInvoice,
  currentPeriodFromSubscription,
} = require('../../utils/subscriptionInvoiceActivation');

const DAY = 86400;
const YEAR = 365 * DAY;
const T0 = 1767225600; // 2026-01-01T00:00:00Z
const at = (seconds) => new Date(seconds * 1000);

// A Subscription model that applies the filters the helper uses: _id, status
// (value or { $ne }), and endDate { $lt }.
function makeModel(record) {
  let current = { ...record };
  const matches = (filter) => {
    if (filter._id !== undefined && filter._id !== current._id) return false;
    if (filter.stripeSubscriptionId !== undefined && filter.stripeSubscriptionId !== current.stripeSubscriptionId) return false;
    if (typeof filter.status === 'string' && filter.status !== current.status) return false;
    if (filter.status?.$ne !== undefined && filter.status.$ne === current.status) return false;
    if (filter.endDate?.$lt !== undefined && !(current.endDate < filter.endDate.$lt)) return false;
    return true;
  };
  return {
    Subscription: {
      findOne: async (filter) => (matches(filter) ? { ...current } : null),
      findOneAndUpdate: async (filter, update) => {
        if (!matches(filter)) return null;
        current = { ...current, ...update.$set };
        return { ...current };
      },
    },
    row: () => current,
  };
}

const stripeWith = (subscription) => ({
  subscriptions: { retrieve: async (id) => ({ id, ...subscription }) },
});

const basil = (start, end, status = 'active') => ({
  status,
  items: { data: [{ current_period_start: start, current_period_end: end }] },
});
const legacy = (start, end, status = 'active') => ({ status, current_period_start: start, current_period_end: end });

const paidInvoice = { id: 'in_1', status: 'paid', parent: { subscription_details: { subscription: 'sub_1' } } };
const quiet = { log() {}, warn() {}, error() {} };

test('reads the billing period from basil items and from the legacy subscription', () => {
  assert.deepEqual(currentPeriodFromSubscription(basil(T0, T0 + YEAR)), { startDate: at(T0), endDate: at(T0 + YEAR) });
  assert.deepEqual(currentPeriodFromSubscription(legacy(T0, T0 + YEAR)), { startDate: at(T0), endDate: at(T0 + YEAR) });
  assert.equal(currentPeriodFromSubscription({ status: 'active' }), null);
  assert.equal(currentPeriodFromSubscription(basil(T0 + YEAR, T0)), null);
});

test('first activation dates the plan from Stripe, not from the checkout attempt', async () => {
  const checkout = T0 - 3 * DAY; // attempt created days before the payment
  const model = makeModel({
    _id: 'local1', stripeSubscriptionId: 'sub_1', status: 'pending',
    startDate: at(checkout), endDate: at(checkout + YEAR),
  });
  const result = await activateSubscriptionFromPaidInvoice({
    stripe: stripeWith(basil(T0, T0 + YEAR)), Subscription: model.Subscription, invoice: paidInvoice, logger: quiet,
  });
  assert.equal(result.activated, true);
  assert.equal(model.row().status, 'active');
  assert.deepEqual([model.row().startDate, model.row().endDate], [at(T0), at(T0 + YEAR)]);
});

test('a renewal invoice on an active plan moves endDate to the new period end', async () => {
  const model = makeModel({
    _id: 'local1', stripeSubscriptionId: 'sub_1', status: 'active',
    startDate: at(T0), endDate: at(T0 + YEAR),
  });
  const result = await activateSubscriptionFromPaidInvoice({
    stripe: stripeWith(basil(T0 + YEAR, T0 + 2 * YEAR)), Subscription: model.Subscription, invoice: paidInvoice, logger: quiet,
  });
  assert.equal(result.activated, false);
  assert.equal(result.renewed, true);
  assert.equal(model.row().status, 'active');
  assert.deepEqual([model.row().startDate, model.row().endDate], [at(T0 + YEAR), at(T0 + 2 * YEAR)]);
});

test('a late invoice for an older period never shortens the plan', async () => {
  const model = makeModel({
    _id: 'local1', stripeSubscriptionId: 'sub_1', status: 'active',
    startDate: at(T0 + YEAR), endDate: at(T0 + 2 * YEAR),
  });
  const result = await activateSubscriptionFromPaidInvoice({
    stripe: stripeWith(legacy(T0, T0 + YEAR)), Subscription: model.Subscription, invoice: paidInvoice, logger: quiet,
  });
  assert.equal(result.renewed, undefined);
  assert.deepEqual(model.row().endDate, at(T0 + 2 * YEAR));
});

test('without a period on the subscription the checkout dates are kept', async () => {
  const model = makeModel({
    _id: 'local1', stripeSubscriptionId: 'sub_1', status: 'pending',
    startDate: at(T0), endDate: at(T0 + YEAR),
  });
  const result = await activateSubscriptionFromPaidInvoice({
    stripe: stripeWith({ status: 'active' }), Subscription: model.Subscription, invoice: paidInvoice, logger: quiet,
  });
  assert.equal(result.activated, true);
  assert.deepEqual([model.row().startDate, model.row().endDate], [at(T0), at(T0 + YEAR)]);
});
