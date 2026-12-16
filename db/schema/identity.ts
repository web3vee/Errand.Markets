import { sql } from 'drizzle-orm';
import { char, check, integer, index, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { jsonb } from './json';
import { appRole, availability, kycVerificationStatus, roleStatus, runnerKycStatus, userStatus, vehicleType } from './enums';
import { errandCategories, markets, serviceAreas } from './markets';

/**
 * Sign-in identities (migration 0024). Ours, not a hosted auth service's: phone numbers verified by our
 * own OTP (sent through the market's SMS provider) and Google accounts verified through Firebase.
 * `users.id` = `auth_identities.id` (FK in SQL). Never deleted: erasing a deleted account's identity
 * clears its contact fields and sets `erased_at`. No client access (no grants, RLS with no policies).
 */
export const authIdentities = pgTable(
  'auth_identities',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    phoneE164: text('phone_e164').unique(),
    /** Lower-cased; only ever set from a Google account whose email Google has verified. */
    email: text('email').unique(),
    /** Firebase Auth uid of the linked Google account. */
    googleUid: text('google_uid').unique(),
    name: text('name'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSignInAt: timestamp('last_sign_in_at', { withTimezone: true }),
    erasedAt: timestamp('erased_at', { withTimezone: true }),
  },
);

/** One-time sign-in codes: only a keyed hash is stored; 5-minute expiry and 5 attempts (domain/otp.ts). */
export const otpChallenges = pgTable(
  'otp_challenges',
  {
    id: uuid('id').primaryKey(),
    phone: text('phone').notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('otp_challenges_phone').on(t.phone, t.createdAt)],
);

/** id = auth_identities.id (FK added in SQL migration 0024). */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey(),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    /**
     * Verified mobile number (set only after an OTP check). NULL for accounts that signed in with
     * Google and haven't added one yet: they can browse, but posting errands and becoming a
     * Runner require it (enforced by DB triggers, migration 0020).
     */
    phoneE164: text('phone_e164').unique(),
    displayName: text('display_name'),
    /**
     * Profile photo (docs/architecture/30): a `media` row of kind 'avatar' owned by this user. FK and
     * ownership rules are in SQL (migration 0055): media imports this file, so no reference here.
     */
    avatarMediaId: uuid('avatar_media_id'),
    email: text('email'),
    locale: text('locale').notNull().default('en'),
    status: userStatus('status').notNull().default('active'),
    /**
     * Self-service account deletion (docs/architecture/14): personal details are cleared at once and
     * status becomes 'deleted'. Records that money, disputes and safety depend on are kept, unnamed.
     */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    /** When the sign-in identity (auth.users) was erased too. NULL on a deleted account = the sweep retries it. */
    authErasedAt: timestamp('auth_erased_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('users_market').on(t.marketId), check('users_phone_or_email', sql`${t.phoneE164} is not null or ${t.email} is not null or ${t.status} = 'deleted'`)],
);

export const userRoles = pgTable(
  'user_roles',
  {
    userId: uuid('user_id').notNull().references(() => users.id),
    role: appRole('role').notNull(),
    status: roleStatus('status').notNull().default('active'),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
    grantedBy: uuid('granted_by'),
  },
  (t) => [primaryKey({ columns: [t.userId, t.role] })],
);

/** market_id NULL = all markets. */
export const adminGrants = pgTable(
  'admin_grants',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id').notNull().references(() => users.id),
    marketId: uuid('market_id').references(() => markets.id),
    permissions: text('permissions').array().notNull(),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
    grantedBy: uuid('granted_by'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [index('admin_grants_user').on(t.userId)],
);

export const customerProfiles = pgTable('customer_profiles', {
  userId: uuid('user_id').primaryKey().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const runnerProfiles = pgTable(
  'runner_profiles',
  {
    userId: uuid('user_id').primaryKey().references(() => users.id),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    kycStatus: runnerKycStatus('kyc_status').notNull().default('not_started'),
    kycApprovedAt: timestamp('kyc_approved_at', { withTimezone: true }),
    /** Stage 6 (Q6): times this Runner backed out after the customer had paid. No money penalty. */
    strikes: integer('strikes').notNull().default(0),
    availability: availability('availability').notNull().default('offline'),
    vehicle: vehicleType('vehicle').notNull().default('none'),
    bio: text('bio'),
    emergencyContactName: text('emergency_contact_name'),
    emergencyContactPhone: text('emergency_contact_phone'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('runner_profiles_market_status').on(t.marketId, t.kycStatus)],
);

export const runnerServiceAreas = pgTable(
  'runner_service_areas',
  {
    userId: uuid('user_id').notNull().references(() => runnerProfiles.userId, { onDelete: 'cascade' }),
    serviceAreaId: uuid('service_area_id').notNull().references(() => serviceAreas.id),
  },
  (t) => [primaryKey({ columns: [t.userId, t.serviceAreaId] })],
);

/** Kinds of errand a Runner likes to do (docs/architecture/30): the market's own errand categories. */
export const runnerSkills = pgTable(
  'runner_skills',
  {
    userId: uuid('user_id').notNull().references(() => runnerProfiles.userId, { onDelete: 'cascade' }),
    categoryId: uuid('category_id').notNull().references(() => errandCategories.id),
  },
  (t) => [primaryKey({ columns: [t.userId, t.categoryId] })],
);

export const kycVerifications = pgTable(
  'kyc_verifications',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id),
    marketId: uuid('market_id').notNull().references(() => markets.id),
    provider: text('provider').notNull(),
    providerRef: text('provider_ref'),
    level: text('level').notNull(),
    status: kycVerificationStatus('status').notNull().default('created'),
    /** Normalised result: checks, document type, name, age band, flags. Never raw ID numbers or images. */
    resultSummary: jsonb('result_summary'),
    idNumberHash: char('id_number_hash', { length: 64 }),
    reviewedBy: uuid('reviewed_by').references(() => users.id),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewReasonCode: text('review_reason_code'),
    reviewNote: text('review_note'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('kyc_verifications_user').on(t.userId),
    index('kyc_verifications_market_status').on(t.marketId, t.status),
    uniqueIndex('kyc_verifications_provider_ref').on(t.provider, t.providerRef),
    index('kyc_verifications_id_hash').on(t.idNumberHash),
  ],
);
