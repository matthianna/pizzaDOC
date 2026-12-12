-- AlterTable
ALTER TABLE "shift_scooter_usages" ADD COLUMN IF NOT EXISTS "usedPrivateAuto" BOOLEAN NOT NULL DEFAULT false;
