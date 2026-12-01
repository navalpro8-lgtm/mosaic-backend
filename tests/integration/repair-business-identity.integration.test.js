/**
 * #498: staging repair for fixture businesses overwritten by the (now removed)
 * view-time onboarding->business sync. Reproduces the staging state: Vendor A
 * Services renamed "[QA-SYNTH] Vendor A Goods", with the onboarding bio, logo
 * and language copied in.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { main: seed } = require('../../scripts/fixtures/seed-synthetic-staging');
const { main: repair, planBusinessRepair } = require('../../scripts/fixtures/repair-business-identity');
const { fixtureObjectId, FIXTURE_MODEL_NAMES } = require('../../scripts/fixtures/lib/seeder');

const DB_NAME = 'mbh_business_identity_it_staging';
const SERVICES_ID = fixtureObjectId('business.vendorA.service');
const GOODS_ID = fixtureObjectId('business.vendorA.product');
const SERVICES2_ID = fixtureObjectId('business.vendorA.service2');
const ONBOARDING_ID = fixtureObjectId('onboarding.vendorA');
const LOGO = 'https://example.invalid/mbh-synthetic/qa-uploaded-goods-logo.png';

let mongoServer;
let env;

async function run(argv, overrides = {}) {
  const lines = [];
  const sink = (line) => lines.push(String(line));
  const code = await repair({ argv, env: { ...env, ...overrides }, log: sink, error: sink });
  return { code, output: lines.join('\n') };
}

async function withDb(fn) {
  const conn = await mongoose.createConnection(env.MONGODB_URI).asPromise();
  try {
    return await fn(conn.db);
  } finally {
    await conn.close();
  }
}
const business = (id) => withDb((db) => db.collection('businesses').findOne({ _id: id }));

describe('repair-business-identity (staging fixture repair)', () => {
  let servicesSeeded;
  let goodsSeeded;
  let services2Seeded;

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

    const lines = [];
    const code = await seed({ argv: ['--apply'], env, log: (l) => lines.push(l), error: (l) => lines.push(l) });
    assert.equal(code, 0, lines.join('\n'));

    servicesSeeded = await business(SERVICES_ID);
    goodsSeeded = await business(GOODS_ID);
    services2Seeded = await business(SERVICES2_ID);

    // QA saved Edit Profile on Goods (logo + language on the onboarding
    // record), then viewing Services copied the onboarding values onto it.
    await withDb(async (db) => {
      await db.collection('vendoronboardingstage1').updateOne(
        { _id: ONBOARDING_ID },
        { $set: { businessProfileImage: { url: LOGO, verified: false }, language: 'English' } }
      );
      const onboarding = await db.collection('vendoronboardingstage1').findOne({ _id: ONBOARDING_ID });
      await db.collection('businesses').updateOne(
        { _id: SERVICES_ID },
        { $set: { businessName: onboarding.businessName, description: onboarding.businessBio, logo: LOGO, language: 'English' } }
      );
    });
  });

  after(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('refuses outside staging and writes nothing', async () => {
    assert.equal((await run(['--apply'], { RELEASE_ENVIRONMENT: 'production' })).code, 2);
    assert.equal((await run(['--apply'], { FIXTURE_ALLOWED_DB_NAMES: 'other_staging' })).code, 2);
    assert.equal((await business(SERVICES_ID)).businessName, '[QA-SYNTH] Vendor A Goods');
  });

  it('dry run reports the exact change, skips the linked business, writes nothing', async () => {
    const dry = await run([]);
    assert.equal(dry.code, 0, dry.output);
    assert.match(dry.output, /mbh-synthetic-vendor-a-services:\n  businessName: "\[QA-SYNTH\] Vendor A Goods" -> "\[QA-SYNTH\] Vendor A Services"/);
    assert.match(dry.output, /description: copied onboarding bio -> fixture description/);
    assert.match(dry.output, /logo: copied from onboarding -> unset/);
    assert.match(dry.output, /language: copied from onboarding -> unset/);
    assert.match(dry.output, /mbh-synthetic-vendor-a-goods: linked to the owner's onboarding record/);
    assert.match(dry.output, /mbh-synthetic-vendor-a-services-2: matches the fixture/);
    assert.match(dry.output, /Dry run: 1 business\(es\) would change; nothing was written/);
    assert.doesNotMatch(dry.output, /qa\+vendor-a@|synthetic-only-password/);
    assert.equal((await business(SERVICES_ID)).businessName, '[QA-SYNTH] Vendor A Goods');
  });

  it('--apply restores Services exactly and touches nothing else', async () => {
    const applied = await run(['--apply']);
    assert.equal(applied.code, 0, applied.output);
    assert.match(applied.output, /Updated 1 business\(es\)/);
    const { updatedAt: _a, ...restored } = await business(SERVICES_ID);
    const { updatedAt: _b, ...seeded } = servicesSeeded;
    assert.deepEqual(restored, seeded, 'Services is back to its seeded state');
    assert.deepEqual(await business(GOODS_ID), goodsSeeded);
    assert.deepEqual(await business(SERVICES2_ID), services2Seeded);
    assert.match((await run([])).output, /Dry run: nothing to change/);
  });

  it('keeps values that were not copied from the onboarding record', () => {
    const spec = { businessName: 'N', listingType: 'service', description: 'D' };
    const plan = planBusinessRepair(
      spec,
      { businessName: 'N', listingType: 'service', description: 'Own bio', logo: 'https://example.invalid/own.png' },
      { businessBio: 'Onboarding bio', businessProfileImage: { url: 'https://example.invalid/other.png' } }
    );
    assert.equal(plan.changed, false);
    assert.match(plan.lines.join('\n'), /description: differs .* kept/);
    assert.match(plan.lines.join('\n'), /logo: set but not the onboarding value; kept/);
  });

  it('does not overwrite a business that changed after the plan was read', async () => {
    await withDb((db) => db.collection('businesses').updateOne({ _id: SERVICES_ID }, { $set: { businessName: '[QA-SYNTH] Vendor A Goods' } }));
    // Simulate a concurrent edit between read and write by changing the filter target.
    const plan = planBusinessRepair(
      { businessName: '[QA-SYNTH] Vendor A Services', listingType: 'service', description: servicesSeeded.description },
      await business(SERVICES_ID),
      null
    );
    assert.deepEqual(plan.expect, { businessName: '[QA-SYNTH] Vendor A Goods' });
    await withDb((db) => db.collection('businesses').updateOne({ _id: SERVICES_ID }, { $set: { businessName: 'QA renamed it' } }));
    const result = await withDb((db) =>
      db.collection('businesses').updateOne({ _id: SERVICES_ID, ...plan.expect }, { $set: plan.set }));
    assert.equal(result.modifiedCount, 0, 'the optimistic filter refuses a stale plan');
  });
});
