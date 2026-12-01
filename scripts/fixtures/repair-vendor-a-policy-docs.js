#!/usr/bin/env node
'use strict';

/**
 * One-off staging repair (#498): make the existing [QA-SYNTH] Vendor A Goods
 * onboarding record consistent with the fixture spec, so Edit Profile can be
 * saved unchanged.
 *
 * The seeder never modifies existing documents, so a fixture seeded before
 * the spec gained Vendor A's placeholder refund/terms documents keeps
 * "own policy = Yes" with no documents (the Edit Profile default), and every
 * save fails: client validation without documents, or a 400 from the
 * verified-status guard once documents are uploaded.
 *
 * Writes ONLY refundPolicyDocument and termsDocument, ONLY when the stored url
 * is empty, ONLY on the fixture-marked Vendor A onboarding document (its
 * deterministic id + fixtureTag + fixtureKey + applicationId). Nothing else is
 * read for writing; bio/logo/language are reported as present/absent only.
 *
 * Usage (dry-run unless --apply):
 *   node scripts/fixtures/repair-vendor-a-policy-docs.js [--dry-run]
 *   node scripts/fixtures/repair-vendor-a-policy-docs.js --apply
 *
 * Same staging guards as the seeder (refuses otherwise):
 *   RELEASE_ENVIRONMENT=staging, FIXTURE_SEED_CONFIRM=synthetic-staging,
 *   MONGODB_URI naming a "*_staging" database listed in FIXTURE_ALLOWED_DB_NAMES
 *   on a host listed in FIXTURE_ALLOWED_DB_HOSTS; never the production db.
 * Sends no email and prints only the database host/name, ids and placeholder urls.
 */

const mongoose = require('mongoose');
const { assertPreconditions, GuardError } = require('./lib/guards');
const { VENDOR_A_POLICY_DOCUMENTS } = require('./lib/fixtureSpec');
const { FIXTURE_TAG, fixtureObjectId } = require('./lib/seeder');

const ONBOARDING_KEY = 'onboarding.vendorA';
const BUSINESS_KEY = 'business.vendorA.product';
const APPLICATION_ID = 'MBH-SYNTH-VENDOR-A';
const POLICY_FIELDS = Object.keys(VENDOR_A_POLICY_DOCUMENTS);

function hasUrl(value) {
  return Boolean(value && typeof value.url === 'string' && value.url.trim());
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseArgs(argv) {
  const opts = { apply: false };
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (opts.apply && opts.dryRun) throw new Error('--apply and --dry-run cannot be combined');
  return opts;
}

async function main({ argv = process.argv.slice(2), env = process.env, log = console.log, error = console.error } = {}) {
  let opts;
  let target;
  try {
    opts = parseArgs(argv);
    target = assertPreconditions({ env, emails: {}, requireMailAllowlist: false });
  } catch (err) {
    error(err instanceof GuardError ? err.message : `Refusing: ${err.message}`);
    return 2;
  }

  log(`Vendor A policy-document repair, mode: ${opts.apply ? 'apply' : 'dry-run'}`);
  log(`Target database: host(s) ${target.hosts.join(', ')}, db "${target.dbName}"`);

  if (mongoose.connection.readyState !== 0) {
    error('Refusing: a database connection is already open in this process');
    return 2;
  }
  await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 10000, autoIndex: false, autoCreate: false });

  try {
    if (mongoose.connection.db.databaseName !== target.dbName) {
      error('Refusing: connected database name does not match the URI');
      return 2;
    }

    const db = mongoose.connection.db;
    const onboardings = db.collection('vendoronboardingstage1');
    const filter = {
      _id: fixtureObjectId(ONBOARDING_KEY),
      fixtureTag: FIXTURE_TAG,
      fixtureKey: ONBOARDING_KEY,
      applicationId: APPLICATION_ID,
    };
    const doc = await onboardings.findOne(filter);
    if (!doc) {
      error(`Vendor A onboarding (${APPLICATION_ID}, id ${filter._id}) not found with fixture markers; nothing changed`);
      return 1;
    }
    log(`Vendor A onboarding ${doc._id} (status ${doc.status})`);

    const toSet = {};
    for (const field of POLICY_FIELDS) {
      if (hasUrl(doc[field])) {
        log(`  ${field}: kept (already set: ${doc[field].url})`);
      } else {
        toSet[field] = { ...VENDOR_A_POLICY_DOCUMENTS[field] };
        log(`  ${field}: ${opts.apply ? 'SET' : 'would set'} (empty) -> { url: "${toSet[field].url}", verified: false }`);
      }
    }

    // Other fields Edit Profile requires; reported only, never written here.
    const business = await db.collection('businesses').findOne(
      { _id: fixtureObjectId(BUSINESS_KEY), fixtureTag: FIXTURE_TAG },
      { projection: { businessBio: 1, businessProfileImage: 1 } }
    );
    const present = (ok) => (ok ? 'present' : 'ABSENT');
    log('Other Edit Profile requirements (report only):');
    log(`  bio:      onboarding ${present(hasText(doc.businessBio))}, business ${present(hasText(business?.businessBio))}`);
    log(`  logo:     onboarding ${present(hasUrl(doc.businessProfileImage))}, business ${present(hasUrl(business?.businessProfileImage))}`);
    log(`  language: onboarding ${present(hasText(doc.language))} (Edit Profile defaults to English)`);

    const fields = Object.keys(toSet);
    if (fields.length === 0) {
      log('Nothing to change.');
      return 0;
    }
    if (!opts.apply) {
      log('Dry run: nothing was written. Re-run with --apply to write.');
      return 0;
    }

    // Re-check emptiness in the write itself so a concurrent upload is never overwritten.
    const writeFilter = { ...filter };
    for (const field of fields) writeFilter[`${field}.url`] = { $in: [null, ''] };
    const result = await onboardings.updateOne(writeFilter, { $set: toSet });
    if (result.modifiedCount !== 1) {
      error('Refusing: the record changed during the run; nothing was written. Re-run to see the current state.');
      return 1;
    }
    log(`Updated 1 document (${fields.join(', ')}).`);
    return 0;
  } finally {
    await mongoose.disconnect();
  }
}

module.exports = { main, parseArgs, POLICY_FIELDS };

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`Failed: ${err && err.name ? err.name : 'Error'}`);
      process.exit(1);
    }
  );
}
