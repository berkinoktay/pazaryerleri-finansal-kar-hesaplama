-- CreateEnum
CREATE TYPE "AdminAuditAction" AS ENUM ('PLATFORM_ADMIN_GRANTED', 'PLATFORM_ADMIN_REVOKED');

-- CreateTable
CREATE TABLE "platform_admins" (
    "user_id" UUID NOT NULL,
    "granted_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_admins_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "admin_audit_logs" (
    "id" UUID NOT NULL,
    "actor_user_id" UUID,
    "actor_label" TEXT,
    "action" "AdminAuditAction" NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" UUID NOT NULL,
    "organization_id" UUID,
    "before_state" JSONB,
    "after_state" JSONB,
    "reason" TEXT NOT NULL,
    "request_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "admin_audit_logs_target_type_target_id_created_at_idx" ON "admin_audit_logs"("target_type", "target_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "admin_audit_logs_actor_user_id_created_at_idx" ON "admin_audit_logs"("actor_user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "admin_audit_logs_created_at_idx" ON "admin_audit_logs"("created_at" DESC);

-- Close both platform tables to the client roles in the migration itself
-- (invariant S10). In production `prisma migrate deploy` and
-- `pnpm db:apply-policies` are separate steps, and the database's default
-- privileges (set by supabase/sql/rls-policies.sql and by the hosted project)
-- give `authenticated` DML on every new public table. Without these statements
-- both tables would stay open until apply-policies runs. RLS with no policy
-- denies every row to the client roles; the REVOKE also removes TRUNCATE,
-- which RLS does not cover.
ALTER TABLE "platform_admins" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "admin_audit_logs" ENABLE ROW LEVEL SECURITY;

-- The role checks only keep this migration portable to a Postgres without the
-- Supabase roles; every database this repo migrates (local, CI, hosted) has them.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE "platform_admins", "admin_audit_logs" FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE "platform_admins", "admin_audit_logs" FROM anon;
  END IF;
END
$$;
