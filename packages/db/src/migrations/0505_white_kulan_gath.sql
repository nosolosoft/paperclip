-- Fork (NSS-1158): the drizzle snapshots never included the fork's own schema, which earlier fork
-- migrations already create. This migration only brings the snapshot in line; every statement is
-- idempotent so it is a no-op on databases that already have these objects.
CREATE TABLE IF NOT EXISTS "qa_integration_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"pull_request_url" text NOT NULL,
	"owner" text NOT NULL,
	"repo" text NOT NULL,
	"pull_number" integer NOT NULL,
	"pass_sha" text NOT NULL,
	"target_sha" text NOT NULL,
	"target_kind" text NOT NULL,
	"base_ref" text NOT NULL,
	"base_sha" text NOT NULL,
	"verified_head_sha" text,
	"config_digest" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"provenance" text,
	"target_tree_sha" text,
	"pushed_sha" text,
	"results" jsonb,
	"log_path" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "agent_api_keys" ADD COLUMN IF NOT EXISTS "rotated_from_key_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_api_keys" ADD COLUMN IF NOT EXISTS "rotation_idempotency_key" text;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN IF NOT EXISTS "evidence" jsonb;--> statement-breakpoint
ALTER TABLE "issue_recovery_actions" ADD COLUMN IF NOT EXISTS "revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_recovery_actions" ADD COLUMN IF NOT EXISTS "last_operation_id" text;--> statement-breakpoint
ALTER TABLE "issue_recovery_actions" ADD COLUMN IF NOT EXISTS "next_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "original_engineer_assignee_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "qa_policy" jsonb;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qa_integration_runs_company_id_companies_id_fk') THEN
		ALTER TABLE "qa_integration_runs" ADD CONSTRAINT "qa_integration_runs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qa_integration_runs_issue_id_issues_id_fk') THEN
		ALTER TABLE "qa_integration_runs" ADD CONSTRAINT "qa_integration_runs_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'issues_original_engineer_assignee_agent_id_agents_id_fk') THEN
		ALTER TABLE "issues" ADD CONSTRAINT "issues_original_engineer_assignee_agent_id_agents_id_fk" FOREIGN KEY ("original_engineer_assignee_agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;
	END IF;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "qa_integration_runs_identity_uq" ON "qa_integration_runs" USING btree ("issue_id","kind","pass_sha","target_sha","base_sha","config_digest");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qa_integration_runs_status_idx" ON "qa_integration_runs" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_api_keys_rotation_idempotency_uq" ON "agent_api_keys" USING btree ("company_id","rotated_from_key_id","rotation_idempotency_key");
