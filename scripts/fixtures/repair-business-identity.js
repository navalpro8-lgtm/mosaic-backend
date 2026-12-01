#!/usr/bin/env node
'use strict';

/**
 * One-off staging repair (#498): restore synthetic fixture businesses that a
 * view-time onboarding->business sync overwrote with the owner's per-user
 * onboarding values (e.g. Vendor A Services renamed "[QA-SYNTH] Vendor A Goods").
 *
 * Scope: only Business documents carrying this fixture's tag and their own
 * deterministic fixture id, and never the business the owner's onboarding
 * record is linked to (profile saves legitimately write that one).
 *
 * For each such business:
 *  - businessName, listingType: restored to the fixture spec when different;
 *  - description: restored to the spec only when it equals the onboarding bio
 *    (i.e. it was copied), otherwise reported and kept;
 *  - logo, coverImage, phone, language, socialLinks.*: the spec leaves these
 *    unset; unset only when equal to the onboarding value (copied), otherwise
 *    reported and kept.
 * Slug and email are never written (email is reported as "matches onboarding"
 * yes/no only; values are not printed).
 *
 * Usage (dry-run unless --apply):
 *   node scripts/fixtures/repair-business-identity.js [--dry-run]
 *   node scripts/fixtures/repair-business-identity.js --apply
 *
 * Same staging guards as the seeder (refuses otherwise): RELEASE_ENVIRONMENT=staging,
 * FIXTURE_SEED_CONFIRM=synthetic-staging, a "*_staging" database listed in
 * FIXTURE_ALLOWED_DB_NAMES on a host in FIXTURE_ALLOWED_DB_HOSTS; never production.
 */

const mongoose = require('mongoose');
const { assertPreconditions, GuardError } = require('./lib/guards');
const { buildFixtureSpec } = require('./lib/fixtureSpec');
const { FIXTURE_TAG, fixtureObjectId } = require('./lib/seeder');

const COPYABLE_UNSET_FIELDS = ['logo', 'coverImage', 'phone', 'language'];
const SOCIAL_KEYS = ['website', 'facebook', 'instagram', 'twitter', 'linkedin', 'tiktok'];

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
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

/** The fixture spec's identity fields for every fixture Business. */
function businessSpecs() {
  const ctx = {
    id: (key) => fixtureObjectId(key),
    emails: {},
    mobiles: {},
    planId: null,
    now: new Date(0),
  };
  return buildFixtureSpec()
    .filter((entry) => entry.model === 'Business')
    .map((entry) => {
      const built = entry.build(ctx);
      return {
        key: entry.key,
        _id: fixtureObjectId(entry.key),
        businessName: built.businessName,
        slug: built.slug,
        listingType: built.listingType,
        description: built.description,
      };
    });
}

/** The onboarding value a copied business field would have. */
function onboardingValue(onboarding, field) {
  switch (field) {
    case 'logo': return text(onboarding?.businessProfileImage?.url);
    case 'coverImage': return text(onboarding?.featureBanner?.url);
    case 'phone': return text(onboarding?.businessPhone || onboarding?.primaryPhone);
    case 'language': return text(onboarding?.language);
    default: return text(onboarding?.[field]);
  }
}

/** Planned $set/$unset for one business plus human-readable lines. Pure. */
function planBusinessRepair(spec, business, onboarding) {
  const set = {};
  const unset = {};
  const expect = {};
  const lines = [];

  for (const field of ['businessName', 'listingType']) {
    if (business[field] !== spec[field]) {
      set[field] = spec[field];
      expect[field] = business[field] ?? null;
      lines.push(`${field}: "${business[field] ?? ''}" -> "${spec[field]}"`);
    }
  }

  if (business.description !== spec.description) {
    const copied = text(business.description) !== '' && text(business.description) === text(onboarding?.businessBio);
    if (copied) {
      set.description = spec.description;
      expect.description = business.description;
      lines.push(`description: copied onboarding bio -> fixture description`);
    } else {
      lines.push('description: differs from the fixture but is not the onboarding bio; kept (report only)');
    }
  }

  for (const field of COPYABLE_UNSET_FIELDS) {
    const value = text(business[field]);
    if (!value) continue;
    if (value === onboardingValue(onboarding, field)) {
      unset[field] = '';
      expect[field] = business[field];
      lines.push(`${field}: copied from onboarding -> unset`);
    } else {
      lines.push(`${field}: set but not the onboarding value; kept (report only)`);
    }
  }

  for (const key of SOCIAL_KEYS) {
    const value = text(business.socialLinks?.[key]);
    if (!value) continue;
    if (value === text(onboarding?.[key])) {
      unset[`socialLinks.${key}`] = '';
      expect[`socialLinks.${key}`] = business.socialLinks[key];
      lines.push(`socialLinks.${key}: copied from onboarding -> unset`);
    }
  }

  const email = text(business.email);
  const onboardingEmail = text(onboarding?.businessEmail || onboarding?.secondaryBusinessEmail);
  if (email && onboardingEmail && email === onboardingEmail) {
    lines.push('email: equals the onboarding business email (possibly copied); not changed by this script');
  }

  return { set, unset, expect, lines, changed: Object.keys(set).length + Object.keys(unset).length > 0 };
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

  log(`Fixture business identity repair, mode: ${opts.apply ? 'apply' : 'dry-run'}`);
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
    const businesses = db.collection('businesses');
    const onboardings = db.collection('vendoronboardingstage1');

    let planned = 0;
    let written = 0;
    let conflicts = 0;
    for (const spec of businessSpecs()) {
      const filter = { _id: spec._id, fixtureTag: FIXTURE_TAG, fixtureKey: spec.key, slug: spec.slug };
      const business = await businesses.findOne(filter);
      if (!business) {
        log(`${spec.slug}: not present with fixture markers; skipped`);
        continue;
      }
      const onboarding = await onboardings.findOne({ userId: business.owner });
      if (onboarding?.businessId && String(onboarding.businessId) === String(business._id)) {
        log(`${spec.slug}: linked to the owner's onboarding record (Edit Profile writes it); skipped`);
        continue;
      }
      const plan = planBusinessRepair(spec, business, onboarding);
      if (!plan.changed && plan.lines.length === 0) {
        log(`${spec.slug}: matches the fixture; nothing to change`);
        continue;
      }
      log(`${spec.slug}:`);
      for (const line of plan.lines) log(`  ${line}`);
      if (!plan.changed) continue;
      planned += 1;
      if (!opts.apply) continue;

      // Write only if every field still holds the value this plan read.
      const writeFilter = { ...filter };
      for (const [field, value] of Object.entries(plan.expect)) writeFilter[field] = value;
      const update = {};
      if (Object.keys(plan.set).length) update.$set = plan.set;
      if (Object.keys(plan.unset).length) update.$unset = plan.unset;
      const result = await businesses.updateOne(writeFilter, update);
      if (result.modifiedCount === 1) {
        written += 1;
        log('  -> updated');
      } else {
        conflicts += 1;
        error(`  -> not written: ${spec.slug} changed during the run; re-run to see the current state`);
      }
    }

    if (!opts.apply) {
      log(planned ? `Dry run: ${planned} business(es) would change; nothing was written. Re-run with --apply.` : 'Dry run: nothing to change.');
      return 0;
    }
    log(`Updated ${written} business(es).`);
    return conflicts ? 1 : 0;
  } finally {
    await mongoose.disconnect();
  }
}

module.exports = { main, parseArgs, planBusinessRepair, businessSpecs };

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`Failed: ${err && err.name ? err.name : 'Error'}`);
      process.exit(1);
    }
  );
}
