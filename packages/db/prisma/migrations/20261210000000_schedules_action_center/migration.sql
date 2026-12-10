-- WealthOS AI — schedules (Auto / Ask me), Action Center, insurance premium schedule, personal
-- expense categories.
--
-- Purely additive with respect to user data: no existing row's amount, date, category, status or
-- link changes. New columns are NULL or default to the behaviour the app had before:
--   * InsurancePolicy.premiumMode = OFF        (no schedule; the policy works as before)
--   * Investment.sipMode          = ASK where a SIP schedule exists, else OFF. ASK is exactly the
--                                   pre-existing behaviour: nothing is recorded until the user
--                                   confirms. Only this new column is written.
--   * Income/Expense.recurrenceAskFirst = false (the nightly generator keeps posting as before)
--   * Goal.contributionMode       = OFF
--   * Category.ownerUserId        = NULL (every existing category stays shared, same id and name)
-- Hand-written like the previous migrations; confirm with `prisma migrate dev` on a copy first.

-- Shared mode enum
CREATE TYPE "ScheduleMode" AS ENUM ('OFF', 'ASK', 'AUTO');

-- Alert types + Action Center columns
ALTER TYPE "AlertType" ADD VALUE IF NOT EXISTS 'SIP_DUE';
ALTER TYPE "AlertType" ADD VALUE IF NOT EXISTS 'PREMIUM_DUE';
ALTER TYPE "AlertType" ADD VALUE IF NOT EXISTS 'RECURRING_DUE';
ALTER TYPE "AlertType" ADD VALUE IF NOT EXISTS 'RECEIVABLE_DUE';
ALTER TYPE "AlertType" ADD VALUE IF NOT EXISTS 'GOAL_CONTRIBUTION_DUE';
ALTER TYPE "AlertType" ADD VALUE IF NOT EXISTS 'SCHEDULE_POSTED';
ALTER TYPE "AlertType" ADD VALUE IF NOT EXISTS 'COACH_NUDGE';

ALTER TABLE "Alert" ADD COLUMN "actionKind" TEXT;
ALTER TABLE "Alert" ADD COLUMN "actionPayload" JSONB;
ALTER TABLE "Alert" ADD COLUMN "entityType" TEXT;
ALTER TABLE "Alert" ADD COLUMN "entityId" TEXT;
ALTER TABLE "Alert" ADD COLUMN "link" TEXT;
ALTER TABLE "Alert" ADD COLUMN "snoozedUntil" TIMESTAMP(3);
ALTER TABLE "Alert" ADD COLUMN "dismissedAt" TIMESTAMP(3);
ALTER TABLE "Alert" ADD COLUMN "resolvedAt" TIMESTAMP(3);

-- Settings
ALTER TABLE "UserSettings" ADD COLUMN "defaultScheduleMode" "ScheduleMode" NOT NULL DEFAULT 'ASK';
ALTER TABLE "UserSettings" ADD COLUMN "reminderDaysBefore" INTEGER NOT NULL DEFAULT 3;

-- Insurance premium schedule
ALTER TABLE "InsurancePolicy" ADD COLUMN "policyStartDate" TIMESTAMP(3);
ALTER TABLE "InsurancePolicy" ADD COLUMN "policyEndDate" TIMESTAMP(3);
ALTER TABLE "InsurancePolicy" ADD COLUMN "premiumStartDate" TIMESTAMP(3);
ALTER TABLE "InsurancePolicy" ADD COLUMN "premiumDueDay" INTEGER;
ALTER TABLE "InsurancePolicy" ADD COLUMN "premiumMode" "ScheduleMode" NOT NULL DEFAULT 'OFF';
ALTER TABLE "InsurancePolicy" ADD COLUMN "premiumTrackFrom" TIMESTAMP(3);
ALTER TABLE "InsurancePolicy" ADD COLUMN "premiumCategoryId" TEXT;
ALTER TABLE "InsurancePolicy" ADD COLUMN "premiumPaymentMethod" "PaymentMethod";
ALTER TABLE "InsurancePolicy" ADD COLUMN "autoRollRenewal" BOOLEAN NOT NULL DEFAULT false;

CREATE TYPE "PremiumEventStatus" AS ENUM ('PENDING', 'POSTED', 'LINKED', 'SKIPPED', 'NOT_TRACKED');

CREATE TABLE "InsurancePremiumEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "status" "PremiumEventStatus" NOT NULL,
    "expenseId" TEXT,
    "amount" DECIMAL(14,2),
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InsurancePremiumEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InsurancePremiumEvent_policyId_periodKey_key" ON "InsurancePremiumEvent"("policyId", "periodKey");
CREATE INDEX "InsurancePremiumEvent_userId_policyId_idx" ON "InsurancePremiumEvent"("userId", "policyId");
ALTER TABLE "InsurancePremiumEvent" ADD CONSTRAINT "InsurancePremiumEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InsurancePremiumEvent" ADD CONSTRAINT "InsurancePremiumEvent_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "InsurancePolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "InsurancePremiumChange" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "frequency" "Recurrence" NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InsurancePremiumChange_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InsurancePremiumChange_userId_policyId_effectiveFrom_idx" ON "InsurancePremiumChange"("userId", "policyId", "effectiveFrom");
ALTER TABLE "InsurancePremiumChange" ADD CONSTRAINT "InsurancePremiumChange_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InsurancePremiumChange" ADD CONSTRAINT "InsurancePremiumChange_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "InsurancePolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- SIP mode (existing schedules = ASK, i.e. unchanged behaviour)
ALTER TABLE "Investment" ADD COLUMN "sipMode" "ScheduleMode" NOT NULL DEFAULT 'OFF';
ALTER TABLE "Investment" ADD COLUMN "sipAutoFrom" TIMESTAMP(3);
UPDATE "Investment" SET "sipMode" = 'ASK' WHERE "monthlyContribution" IS NOT NULL AND "contributionStartDate" IS NOT NULL;

-- Recurring income / expense: ask-first switch (default false = unchanged)
ALTER TABLE "Income" ADD COLUMN "recurrenceAskFirst" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Expense" ADD COLUMN "recurrenceAskFirst" BOOLEAN NOT NULL DEFAULT false;

-- Goal monthly plan mode
ALTER TABLE "Goal" ADD COLUMN "contributionMode" "ScheduleMode" NOT NULL DEFAULT 'OFF';
ALTER TABLE "Goal" ADD COLUMN "contributionDay" INTEGER;
ALTER TABLE "Goal" ADD COLUMN "contributionAutoFrom" TIMESTAMP(3);

-- Personal categories. The global unique on name becomes: unique among shared categories (same
-- exact-name rule as before, so existing data always satisfies it) + unique per owner,
-- case-insensitive (new rows only).
ALTER TABLE "Category" ADD COLUMN "ownerUserId" TEXT;
ALTER TABLE "Category" ADD COLUMN "isArchived" BOOLEAN NOT NULL DEFAULT false;
DROP INDEX IF EXISTS "Category_name_key";
CREATE UNIQUE INDEX "Category_shared_name_key" ON "Category"("name") WHERE "ownerUserId" IS NULL;
CREATE UNIQUE INDEX "Category_owner_lower_name_key" ON "Category"("ownerUserId", lower("name")) WHERE "ownerUserId" IS NOT NULL;
CREATE INDEX "Category_ownerUserId_idx" ON "Category"("ownerUserId");
CREATE INDEX "Category_name_idx" ON "Category"("name");
-- No foreign key on ownerUserId on purpose (see schema comment).
