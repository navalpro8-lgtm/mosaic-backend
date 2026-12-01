/**
 * #498: [QA-SYNTH] Vendor A Goods must be savable unchanged in Edit Profile.
 *
 * Edit Profile always opens with "own refund policy/terms = Yes" (no stored
 * flag), so a verified vendor without both documents cannot save: client
 * validation blocks the save, and uploading documents is a change to an
 * approval-sensitive field, which PUT /business-profile rejects with 400.
 * The fixture now carries placeholder documents stored exactly as Edit
 * Profile sends them back, and a guarded repair script backfills them on an
 * already-seeded staging database.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { main: seed } = require('../../scripts/fixtures/seed-synthetic-staging');
const { main: repair } = require('../../scripts/fixtures/repair-vendor-a-policy-docs');
const { VENDOR_A_POLICY_DOCUMENTS } = require('../../scripts/fixtures/lib/fixtureSpec');
const { FIXTURE_TAG, fixtureObjectId, FIXTURE_MODEL_NAMES } = require('../../scripts/fixtures/lib/seeder');

// The controller module builds a Stripe client at load; no Stripe call is made here.
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_integration_mock_key_000000000';

const DB_NAME = 'mbh_vendor_a_policy_it_staging';
const ONBOARDING_ID = fixtureObjectId('onboarding.vendorA');
const VENDOR_A_USER_ID = fixtureObjectId('user.vendorA');
const VENDOR_A_BUSINESS_ID = fixtureObjectId('business.vendorA.product');

let mongoServer;
let env;

async function run(fn, argv, overrides = {}) {
  const lines = [];
  const sink = (line) => lines.push(String(line));
  const code = await fn({ argv, env: { ...env, ...overrides }, log: sink, error: sink });
  return { code, output: lines.join('\n') };
}

async function withDb(fn) {
  const conn = await mongoose.createConnection(env.MONGODB_URI).asPromise();
  try {
    return await fn(conn.db.collection('vendoronboardingstage1'), conn.db);
  } finally {
    await conn.close();
  }
}

const onboarding = () => withDb((c) => c.findOne({ _id: ONBOARDING_ID }));
// What a record without documents looks like (Mongoose default: no url).
const NO_DOC = { verified: false };
const unsetPolicyDocs = () =>
  withDb((c) =>
    c.updateOne({ _id: ONBOARDING_ID }, { $set: { refundPolicyDocument: NO_DOC, termsDocument: NO_DOC } })
  );

function pickDoc(doc) {
  return doc ? { url: doc.url, verified: doc.verified } : doc;
}

// Calls the real controllers the way Edit Profile does: GET the onboarding
// data, send the profile fields back unchanged (page.tsx handleSubmit shape).
async function editProfileSave(mutate = (p) => p) {
  const controller = require('../../controllers/vendorOnboarding.controller');
  const response = () => ({
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  });
  await mongoose.connect(env.MONGODB_URI);
  try {
    const got = response();
    await controller.getOnboardingData({ user: { _id: VENDOR_A_USER_ID } }, got);
    assert.equal(got.statusCode, 200);
    const data = JSON.parse(JSON.stringify(got.body.data));
    const empty = { url: '', verified: false };
    const payload = mutate({
      businessId: String(VENDOR_A_BUSINESS_ID),
      language: data.language || 'English',
      licenseNumber: data.licenseNumber,
      businessBio: data.businessBio || '',
      characterLimit: data.characterLimit,
      businessProfileImage: data.businessProfileImage || empty,
      featureBanner: data.featureBanner || empty,
      refundPolicyDocument: data.refundPolicyDocument || empty,
      termsDocument: data.termsDocument || empty,
    });
    const put = response();
    await controller.updateBusinessProfile(
      { user: { _id: VENDOR_A_USER_ID }, body: payload, query: {}, headers: {}, get: () => undefined },
      put
    );
    return put;
  } finally {
    await mongoose.disconnect();
  }
}

describe('Vendor A Goods policy documents (fixture + staging repair)', () => {
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    env = {
      RELEASE_ENVIRONMENT: 'staging',
      FIXTURE_SEED_CONFIRM: 'synthetic-staging',
      MONGODB_URI: `${mongoServer.getUri().replace(/\/?$/, '/')}${DB_NAME}`,
      FIXTURE_ALLOWED_DB_HOSTS: '127.0.0.1',
      FIXTURE_ALLOWED_DB_NAMES: DB_NAME,
      MAIL_RECIPIENT_ALLOWLIST: '@example.test',
      FIXTURE_EMAIL_BUYER: 'qa+buyer@example.test',
      FIXTURE_EMAIL_VENDOR_A: 'qa+vendor-a@example.test',
      FIXTURE_EMAIL_VENDOR_B: 'qa+vendor-b@example.test',
      FIXTURE_EMAIL_ADMIN: 'qa+admin@example.test',
      FIXTURE_EMAIL_FOOD_VENDOR: 'qa+food@example.test',
      FIXTURE_PASSWORD: 'synthetic-only-password-1',
    };
    await mongoose.connect(env.MONGODB_URI);
    for (const name of FIXTURE_MODEL_NAMES) {
      if (!mongoose.models[name]) require(`../../models/${name}`);
    }
    await require('../../models/SubscriptionPlan').create({
      name: 'Launch Plan',
      price: 0,
      limits: { productListings: 10, serviceListings: 10, foodListings: 10, imageLimit: 10, videoLimit: 1 },
    });
    await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));
    await mongoose.disconnect();

    const seeded = await run(seed, ['--apply']);
    assert.equal(seeded.code, 0, seeded.output);
  });

  after(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('a fresh seed gives Vendor A placeholder documents stored as Edit Profile sends them', async () => {
    const doc = await onboarding();
    assert.equal(doc.status, 'verified');
    for (const field of ['refundPolicyDocument', 'termsDocument']) {
      assert.deepEqual(pickDoc(doc[field]), { ...VENDOR_A_POLICY_DOCUMENTS[field] });
      assert.match(doc[field].url, /^https:\/\/example\.invalid\/mbh-synthetic\/qa-synth-vendor-a-/);
    }
    assert.match(doc.businessBio, /^\[QA-SYNTH\]/);
    assert.equal(doc.language, 'English');

    const vendorB = await withDb((c) => c.findOne({ fixtureTag: FIXTURE_TAG, fixtureKey: 'onboarding.vendorB' }));
    assert.equal(vendorB.refundPolicyDocument?.url, undefined, 'only Vendor A changes');
  });

  it('Edit Profile saves Vendor A unchanged (200, no approval-sensitive 400)', async () => {
    const put = await editProfileSave();
    assert.equal(put.statusCode, 200, JSON.stringify(put.body));
    const doc = await onboarding();
    assert.deepEqual(pickDoc(doc.refundPolicyDocument), { ...VENDOR_A_POLICY_DOCUMENTS.refundPolicyDocument });
  });

  it('the old fixture state is what QA hit: Edit Profile requires documents, uploading them is rejected', async () => {
    await unsetPolicyDocs();
    // Edit Profile defaults to "own policy = Yes" and blocks the save client-side
    // without both documents. Supplying them is an approval-sensitive change:
    const uploaded = await editProfileSave((payload) => ({
      ...payload,
      refundPolicyDocument: { url: 'https://example.invalid/mbh-synthetic/new-refund.pdf', verified: false },
      termsDocument: { url: 'https://example.invalid/mbh-synthetic/new-terms.pdf', verified: false },
    }));
    assert.equal(uploaded.statusCode, 400);
    assert.match(uploaded.body.message, /Application is currently verified and approval-sensitive fields cannot be edited/);
    assert.deepEqual((await onboarding()).refundPolicyDocument, NO_DOC, 'nothing saved');
  });

  it('repair refuses outside staging and writes nothing', async () => {
    const prod = await run(repair, ['--apply'], { RELEASE_ENVIRONMENT: 'production' });
    assert.equal(prod.code, 2);
    const wrongDb = await run(repair, ['--apply'], { FIXTURE_ALLOWED_DB_NAMES: 'other_staging' });
    assert.equal(wrongDb.code, 2);
    const doc = await onboarding();
    assert.deepEqual(doc.refundPolicyDocument, NO_DOC);
  });

  it('repair dry-run reports the exact change and writes nothing', async () => {
    const dry = await run(repair, []);
    assert.equal(dry.code, 0, dry.output);
    assert.match(dry.output, /refundPolicyDocument: would set \(empty\) -> \{ url: "https:\/\/example\.invalid\/mbh-synthetic\/qa-synth-vendor-a-refund-policy\.pdf", verified: false \}/);
    assert.match(dry.output, /termsDocument: would set/);
    assert.match(dry.output, /Dry run: nothing was written/);
    assert.doesNotMatch(dry.output, /qa\+vendor-a@|synthetic-only-password/);
    assert.deepEqual((await onboarding()).refundPolicyDocument, NO_DOC);
  });

  it('repair --apply sets only the missing documents, then the unchanged save passes', async () => {
    const before = await onboarding();
    const applied = await run(repair, ['--apply']);
    assert.equal(applied.code, 0, applied.output);
    assert.match(applied.output, /Updated 1 document \(refundPolicyDocument, termsDocument\)/);

    const after = await onboarding();
    for (const field of ['refundPolicyDocument', 'termsDocument']) {
      assert.deepEqual(pickDoc(after[field]), { ...VENDOR_A_POLICY_DOCUMENTS[field] });
    }
    const strip = ({ refundPolicyDocument, termsDocument, updatedAt, ...rest }) => rest;
    const restAfter = strip(after);
    const restBefore = strip(before);
    assert.deepEqual(restAfter, restBefore, 'no other field changes');

    const put = await editProfileSave();
    assert.equal(put.statusCode, 200, JSON.stringify(put.body));
  });

  it('repair never overwrites a document that is already set, and is idempotent', async () => {
    const custom = { url: 'https://example.invalid/mbh-synthetic/uploaded-terms.pdf', verified: false };
    // An absent field also counts as missing.
    await withDb((c) =>
      c.updateOne({ _id: ONBOARDING_ID }, { $set: { termsDocument: custom }, $unset: { refundPolicyDocument: '' } })
    );
    const applied = await run(repair, ['--apply']);
    assert.equal(applied.code, 0, applied.output);
    assert.match(applied.output, /termsDocument: kept \(already set/);
    assert.match(applied.output, /Updated 1 document \(refundPolicyDocument\)/);
    const doc = await onboarding();
    assert.deepEqual(pickDoc(doc.termsDocument), custom);

    const again = await run(repair, ['--apply']);
    assert.equal(again.code, 0);
    assert.match(again.output, /Nothing to change\./);
  });

  it('repair reports a missing fixture instead of touching anything else', async () => {
    const other = await run(repair, [], {});
    assert.equal(other.code, 0);
    await withDb((c) => c.updateOne({ _id: ONBOARDING_ID }, { $set: { fixtureKey: 'renamed' } }));
    const missing = await run(repair, ['--apply']);
    assert.equal(missing.code, 1);
    assert.match(missing.output, /not found with fixture markers; nothing changed/);
    await withDb((c) => c.updateOne({ _id: ONBOARDING_ID }, { $set: { fixtureKey: 'onboarding.vendorA' } }));
  });
});
