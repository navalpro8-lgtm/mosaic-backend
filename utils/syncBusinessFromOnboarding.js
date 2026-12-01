const VENDOR_SUBSCRIPTION_REQUIRED = 'VENDOR_SUBSCRIPTION_REQUIRED';
const VENDOR_SUBSCRIPTION_INVALID = 'VENDOR_SUBSCRIPTION_INVALID';

const VENDOR_SUBSCRIPTION_REQUIRED_MESSAGE =
  'An active vendor subscription is required before your business profile can be completed.';
const VENDOR_SUBSCRIPTION_INVALID_MESSAGE =
  'Your vendor subscription record is incomplete. Please contact support so we can finish linking your subscription.';

/**
 * Typed conflict error for the Business sync subscription gate.
 * Carries only safe, client-displayable fields (no payload echoes).
 */
function createVendorSubscriptionError(code, message, nextAction) {
  const error = new Error(message);
  error.name = 'VendorSubscriptionSyncError';
  error.code = code;
  error.statusCode = 409;
  error.nextAction = nextAction;
  return error;
}

function isVendorSubscriptionError(error) {
  return (
    Boolean(error) &&
    (error.code === VENDOR_SUBSCRIPTION_REQUIRED ||
      error.code === VENDOR_SUBSCRIPTION_INVALID)
  );
}

// Which Business a sync writes to. A vendor can own several businesses, but
// the onboarding record is per user, so the target must never be guessed.
const BUSINESS_SYNC_TARGET_NOT_FOUND = 'BUSINESS_SYNC_TARGET_NOT_FOUND';
const BUSINESS_SYNC_TARGET_AMBIGUOUS = 'BUSINESS_SYNC_TARGET_AMBIGUOUS';
const BUSINESS_SYNC_TARGET_NOT_FOUND_MESSAGE =
  'Business not found or you are not authorized.';
const BUSINESS_SYNC_TARGET_AMBIGUOUS_MESSAGE =
  'You have more than one business. Open the business you want to update and save its profile from there.';

function createBusinessSyncTargetError(code, message, statusCode, nextAction) {
  const error = new Error(message);
  error.name = 'BusinessSyncTargetError';
  error.code = code;
  error.statusCode = statusCode;
  error.nextAction = nextAction;
  return error;
}

function isBusinessSyncTargetError(error) {
  return (
    Boolean(error) &&
    (error.code === BUSINESS_SYNC_TARGET_NOT_FOUND ||
      error.code === BUSINESS_SYNC_TARGET_AMBIGUOUS)
  );
}

/** Errors whose code, message and status are safe to return to the vendor. */
function isBusinessSyncClientError(error) {
  return isVendorSubscriptionError(error) || isBusinessSyncTargetError(error);
}

const OBJECT_ID_PATTERN = /^[a-f0-9]{24}$/i;

function hasText(value) {
  return typeof value === 'string' ? value.trim() !== '' : value !== undefined && value !== null;
}

/**
 * A Business location is safe to persist only when it is a complete GeoJSON
 * Point: type 'Point' with exactly two finite numeric coordinates.
 * Anything else — including the schema's historical materialized
 * { address: '' } — is rejected by the 2dsphere index with Mongo error
 * 16755 on save (production incident #251).
 */
function hasValidGeoPoint(location) {
  return (
    Boolean(location) &&
    location.type === 'Point' &&
    Array.isArray(location.coordinates) &&
    location.coordinates.length === 2 &&
    location.coordinates.every((value) => Number.isFinite(value))
  );
}

function hasAnyAddressValue(address) {
  if (!address) return false;
  return ['street', 'city', 'state', 'country', 'zipCode'].some(
    (key) => String(address[key] || '').trim()
  );
}

function normalizeMinorityCategories(categories) {
  if (!Array.isArray(categories)) return [];
  return categories
    .map((item) => String(item || '').trim())
    .filter(Boolean);
}

function buildAddressFromOnboarding(onboarding) {
  const src = onboarding?.address || {};
  return {
    street: String(src.street || '').trim(),
    city: String(src.city || '').trim(),
    state: String(src.state || '').trim(),
    country: String(src.country || '').trim(),
    zipCode: String(src.zipCode || '').trim(),
  };
}

function buildSocialLinksFromOnboarding(onboarding) {
  return {
    website: onboarding?.website || '',
    facebook: onboarding?.facebook || '',
    instagram: onboarding?.instagram || '',
    twitter: onboarding?.twitter || '',
    linkedin: onboarding?.linkedin || '',
    tiktok: onboarding?.tiktok || '',
  };
}

/**
 * Returns true when onboarding has profile data that never made it onto Business
 * (e.g. vendors who completed onboarding before profile sync included all fields).
 */
function needsProfileBackfillFromOnboarding(business, onboarding) {
  if (!business || !onboarding) return false;

  const needsAddress =
    hasAnyAddressValue(onboarding.address) &&
    !hasAnyAddressValue(business.address);

  const onboardingLogo = onboarding.businessProfileImage?.url;
  const needsLogo =
    Boolean(String(onboardingLogo || '').trim()) &&
    !String(business.logo || '').trim();

  const onboardingCover = onboarding.featureBanner?.url;
  const needsCover =
    Boolean(String(onboardingCover || '').trim()) &&
    !String(business.coverImage || '').trim();

  const needsLanguage =
    Boolean(String(onboarding.language || '').trim()) &&
    !String(business.language || '').trim();

  const onboardingMinority = normalizeMinorityCategories(
    onboarding.minorityCategories
  );
  const businessMinority = normalizeMinorityCategories(
    business.minorityCategories
  );
  const needsMinority =
    onboardingMinority.length > 0 && businessMinority.length === 0;

  return (
    needsAddress ||
    needsLogo ||
    needsCover ||
    needsLanguage ||
    needsMinority
  );
}

/**
 * Resolves the Business a profile sync may write to, scoped to its owner:
 *  1. an explicit businessId (the business page the vendor is editing);
 *  2. otherwise the onboarding record's own businessId, if the user owns it;
 *  3. otherwise the owner's only business (or none yet: it will be created).
 * Never picks one of several businesses: that wrote one vendor's profile,
 * listing type and subscription onto a sibling business.
 */
async function resolveTargetBusiness({ Business, userId, businessId, onboarding }) {
  if (businessId !== undefined && businessId !== null && businessId !== '') {
    if (!OBJECT_ID_PATTERN.test(String(businessId))) {
      throw createBusinessSyncTargetError(
        BUSINESS_SYNC_TARGET_NOT_FOUND, BUSINESS_SYNC_TARGET_NOT_FOUND_MESSAGE, 404, 'reload'
      );
    }
    const explicit = await Business.findOne({ _id: businessId, owner: userId });
    if (!explicit) {
      throw createBusinessSyncTargetError(
        BUSINESS_SYNC_TARGET_NOT_FOUND, BUSINESS_SYNC_TARGET_NOT_FOUND_MESSAGE, 404, 'reload'
      );
    }
    return { business: explicit, via: 'explicit' };
  }

  if (onboarding?.businessId) {
    const linked = await Business.findOne({ _id: onboarding.businessId, owner: userId });
    if (linked) return { business: linked, via: 'onboarding' };
  }

  const owned = typeof Business.countDocuments === 'function'
    ? await Business.countDocuments({ owner: userId })
    : 0;
  if (owned > 1) {
    throw createBusinessSyncTargetError(
      BUSINESS_SYNC_TARGET_AMBIGUOUS, BUSINESS_SYNC_TARGET_AMBIGUOUS_MESSAGE, 409, 'choose_business'
    );
  }
  return { business: await Business.findOne({ owner: userId }), via: 'owner' };
}

/**
 * The newest active subscription this sync may attach: the business's own,
 * one already linked to it, or one not linked to any business yet. A
 * subscription that belongs to a sibling business is never taken.
 */
async function resolveSubscription({ Subscription, userId, business }) {
  const newest = (query) => Subscription.findOne(query).sort({ createdAt: -1 });
  if (!business) {
    return (await newest({ userId, status: 'active', businessId: null })) ||
      // No business exists yet for this owner, so no sibling can own it.
      (await newest({ userId, status: 'active' }));
  }
  if (business.subscriptionId) {
    const own = await newest({ _id: business.subscriptionId, userId, status: 'active' });
    if (own) return own;
  }
  return (await newest({ userId, status: 'active', businessId: business._id })) ||
    (await newest({ userId, status: 'active', businessId: null }));
}

// The onboarding record is per user. For a business other than the one it is
// linked to (a sibling business), a sync writes only these profile fields, and
// only those the explicit Edit Profile save for that business sent (so they are
// that business's values, not leftovers from the per-user record). Name, slug,
// listing type, email, phone, address and social links are never copied onto a
// sibling (#498: viewing Vendor A Services renamed it to "Vendor A Goods").
const SIBLING_PROFILE_FIELDS = Object.freeze({
  businessBio: 'description',
  businessProfileImage: 'logo',
  featureBanner: 'coverImage',
  language: 'language',
});

function isSiblingTarget(target, onboarding) {
  return (
    Boolean(target.business) &&
    target.via === 'explicit' &&
    Boolean(onboarding?.businessId) &&
    String(onboarding.businessId) !== String(target.business._id)
  );
}

function assignIfPresent(target, field, value) {
  if (hasText(value)) target[field] = typeof value === 'string' ? value.trim() : value;
}

async function syncBusinessFromOnboarding({
  userId,
  onboarding,
  Business,
  Subscription,
  businessId,
  // Onboarding field names this save request actually sent. Required for a
  // sibling business: only those profile fields are written to it.
  requestFields,
}) {
  const target = await resolveTargetBusiness({ Business, userId, businessId, onboarding });
  const sibling = isSiblingTarget(target, onboarding);
  let business = target.business;

  const subscription = await resolveSubscription({ Subscription, userId, business });

  // The Business schema hard-requires a real subscription linkage:
  //   - subscriptionId / subscriptionPlanId are required refs
  //   - subscriptionStatus enum is active|expired|cancelled|pending
  // Writing null refs or a synthetic 'inactive' status throws a Mongoose
  // ValidationError, which surfaced in production as a generic HTTP 500
  // ("Failed to sync business profile data") and blocked vendors at Stage 3.
  // Fail fast with an actionable, typed conflict BEFORE touching Business,
  // so no partial Business is ever created.
  if (!subscription) {
    throw createVendorSubscriptionError(
      VENDOR_SUBSCRIPTION_REQUIRED,
      VENDOR_SUBSCRIPTION_REQUIRED_MESSAGE,
      'complete_subscription'
    );
  }

  if (!subscription.subscriptionPlanId) {
    throw createVendorSubscriptionError(
      VENDOR_SUBSCRIPTION_INVALID,
      VENDOR_SUBSCRIPTION_INVALID_MESSAGE,
      'contact_support'
    );
  }

  const businessData = {
    businessName: onboarding.businessName,
    description: onboarding.businessBio,
    logo: onboarding.businessProfileImage?.url,
    coverImage: onboarding.featureBanner?.url,
    email: onboarding.businessEmail || onboarding.secondaryBusinessEmail,
    phone: onboarding.businessPhone || onboarding.primaryPhone,
    address: buildAddressFromOnboarding(onboarding),
    socialLinks: buildSocialLinksFromOnboarding(onboarding),
    language: String(onboarding.language || '').trim(),
    minorityCategories: normalizeMinorityCategories(onboarding.minorityCategories),
    listingType: onboarding.businessType || 'product',
    points: onboarding.totalVerificationPoints || 0,
    badge: onboarding.badge || null,
    subscriptionId: subscription._id,
    subscriptionPlanId: subscription.subscriptionPlanId,
    subscriptionStatus: subscription.status,
  };

  if (!business) {
    business = new Business({
      owner: userId,
      ...businessData,
      // Public marketplace approval mirrors the Stage-1 application decision;
      // never grant visibility before admin verification.
      isApproved: onboarding.status === 'verified',
      // isActive stays false until Stage 6 (publish-storefront) completes.
      // That is the single point where a business goes live on the marketplace.
      isActive: false,
      usage: {
        totalProducts: 0,
        totalServices: 0,
        totalFoods: 0,
        totalImages: 0,
      },
      products: [],
      services: [],
      foods: [],
    });
  } else if (sibling) {
    const sent = new Set(Array.isArray(requestFields) ? requestFields : []);
    for (const [onboardingField, businessField] of Object.entries(SIBLING_PROFILE_FIELDS)) {
      if (sent.has(onboardingField)) assignIfPresent(business, businessField, businessData[businessField]);
    }
    if (onboarding.totalVerificationPoints !== undefined && onboarding.totalVerificationPoints !== null) {
      business.points = businessData.points;
    }
    if (hasText(onboarding.badge)) business.badge = businessData.badge;
    business.subscriptionId = businessData.subscriptionId;
    business.subscriptionPlanId = businessData.subscriptionPlanId;
    business.subscriptionStatus = businessData.subscriptionStatus;
  } else {
    // Never overwrite a saved value with an empty one: the onboarding record
    // is per user and may lack fields this business already has.
    for (const field of ['businessName', 'description', 'logo', 'coverImage', 'email', 'phone', 'language']) {
      assignIfPresent(business, field, businessData[field]);
    }
    if (hasAnyAddressValue(businessData.address)) {
      const address = { ...(business.address?.toObject?.() || business.address || {}) };
      for (const [key, value] of Object.entries(businessData.address)) {
        if (hasText(value)) address[key] = value;
      }
      business.address = address;
    }
    const socialLinks = { ...(business.socialLinks || {}) };
    for (const [key, value] of Object.entries(businessData.socialLinks)) {
      if (hasText(value)) socialLinks[key] = value;
    }
    business.socialLinks = socialLinks;
    if (businessData.minorityCategories.length > 0) {
      business.minorityCategories = businessData.minorityCategories;
    }
    // Listing type is per business; the per-user onboarding type must not
    // turn one of several businesses into another type.
    if (!hasText(business.listingType)) business.listingType = businessData.listingType;
    if (onboarding.totalVerificationPoints !== undefined && onboarding.totalVerificationPoints !== null) {
      business.points = businessData.points;
    }
    if (hasText(onboarding.badge)) business.badge = businessData.badge;
    business.subscriptionId = businessData.subscriptionId;
    business.subscriptionPlanId = businessData.subscriptionPlanId;
    business.subscriptionStatus = businessData.subscriptionStatus;
  }

  // The businesses collection's 2dsphere index rejects any location that is
  // not a complete GeoJSON Point (Mongo error 16755, production #251).
  // Preserve a valid Point; explicitly unset anything else — including the
  // schema's historical { address: '' } materialization — before saving, for
  // both newly constructed and existing Business records. Never fabricate
  // coordinates here.
  if (!hasValidGeoPoint(business.location)) {
    business.location = undefined;
  }

  await business.save();

  // Link the per-user onboarding record only when it has no valid link yet;
  // editing a second business must not move it.
  if (
    !onboarding.businessId ||
    (target.via === 'owner' &&
      onboarding.businessId.toString() !== business._id.toString())
  ) {
    onboarding.businessId = business._id;
    // Single-field $set (like the Subscription link below): a full save()
    // re-validates the whole onboarding document, and a legacy record that
    // fails today's validation would throw AFTER the Business was created,
    // leaving it unlinked. Fall back to save() for non-model callers.
    const OnboardingModel = onboarding.constructor;
    if (onboarding._id && typeof OnboardingModel?.updateOne === 'function') {
      await OnboardingModel.updateOne(
        { _id: onboarding._id },
        { $set: { businessId: business._id } }
      );
    } else {
      await onboarding.save();
    }
  }

  // Keep the reverse linkage in sync so subscription → business lookups work.
  // Single-field $set (via updateOne) avoids revalidating unrelated legacy
  // subscription fields that full-document save() would trip over.
  // resolveSubscription only returns this business's subscription or an
  // unlinked one, so this links, and never moves, a subscription.
  if (!subscription.businessId) {
    await Subscription.updateOne(
      { _id: subscription._id },
      { $set: { businessId: business._id } }
    );
    subscription.businessId = business._id;
  }

  return business;
}

module.exports = {
  syncBusinessFromOnboarding,
  needsProfileBackfillFromOnboarding,
  buildAddressFromOnboarding,
  buildSocialLinksFromOnboarding,
  normalizeMinorityCategories,
  isVendorSubscriptionError,
  isBusinessSyncTargetError,
  isBusinessSyncClientError,
  hasValidGeoPoint,
  SIBLING_PROFILE_FIELDS,
  BUSINESS_SYNC_TARGET_NOT_FOUND,
  BUSINESS_SYNC_TARGET_AMBIGUOUS,
  VENDOR_SUBSCRIPTION_REQUIRED,
  VENDOR_SUBSCRIPTION_INVALID,
  VENDOR_SUBSCRIPTION_REQUIRED_MESSAGE,
  VENDOR_SUBSCRIPTION_INVALID_MESSAGE,
};
