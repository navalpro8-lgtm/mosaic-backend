'use strict';

const { syncBusinessFromOnboarding } = require('./syncBusinessFromOnboarding');

/**
 * FE #410: a vendor who saved the business profile while the plan was still
 * unpaid has a complete profile but no Business record. The sync only ran on
 * profile save, and it refuses without an active subscription, so onboarding
 * stayed at "Stage 3 - Business Sync Pending" until the vendor saved again.
 *
 * Run once when a plan becomes active, and only for that stuck case:
 * verified application, profile complete (logo + bio), no Business yet.
 * An existing Business is never touched here (profile saves own updates).
 * Never throws: activation already succeeded, and a failed sync leaves the
 * vendor exactly where they were, with the re-save path still available.
 */
async function syncBusinessAfterActivation({
  userId,
  VendorOnboarding,
  Business,
  Subscription,
  sync = syncBusinessFromOnboarding,
  logger = console,
}) {
  if (!userId) return { synced: false, reason: 'no_user' };
  try {
    const onboarding = await VendorOnboarding.findOne({ userId }).sort({ createdAt: -1 });
    if (!onboarding) return { synced: false, reason: 'no_onboarding' };
    if (onboarding.status !== 'verified') return { synced: false, reason: 'not_verified' };

    const hasLogo = Boolean(String(onboarding.businessProfileImage?.url || '').trim());
    const hasBio = Boolean(String(onboarding.businessBio || '').trim());
    if (!hasLogo || !hasBio) return { synced: false, reason: 'profile_incomplete' };

    const existing = await Business.findOne({ owner: userId }).select('_id').lean();
    if (existing) return { synced: false, reason: 'business_exists' };

    const business = await sync({ userId, onboarding, Business, Subscription });
    logger.log?.(`Business ${business?._id} created for user ${userId} after plan activation`);
    return { synced: true, businessId: business?._id };
  } catch (error) {
    logger.error?.(`Business sync after activation failed for user ${userId}:`, error?.message || error);
    return { synced: false, reason: 'sync_failed' };
  }
}

module.exports = { syncBusinessAfterActivation };
