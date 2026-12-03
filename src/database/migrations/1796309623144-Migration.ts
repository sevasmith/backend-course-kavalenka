import { MigrationInterface, QueryRunner } from 'typeorm';

export class Migration1796309623144 implements MigrationInterface {
  name = 'Migration1796309623144';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."deletion_job_status" AS ENUM('queued', 'running', 'succeeded', 'failed')`,
    );
    await queryRunner.query(
      `CREATE TABLE "deletion_jobs" ("id" text NOT NULL, "user_id" uuid NOT NULL, "status" "public"."deletion_job_status" NOT NULL DEFAULT 'queued', "tombstone_email" text NOT NULL, "attempts" integer NOT NULL DEFAULT '0', "lease_until" TIMESTAMP WITH TIME ZONE, "next_attempt_at" TIMESTAMP WITH TIME ZONE, "last_error_code" text, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "finished_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "UQ_deletion_jobs_tombstone_email" UNIQUE ("tombstone_email"), CONSTRAINT "UQ_deletion_jobs_user_id" UNIQUE ("user_id"), CONSTRAINT "CHK_deletion_jobs_id_format" CHECK ("id" ~ '^[0-9a-f]{32}$'), CONSTRAINT "PK_f926812e1b8204ecec294277aa4" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_deletion_jobs_claim" ON "deletion_jobs" ("status", "next_attempt_at", "lease_until") `,
    );
    await queryRunner.query(
      `ALTER TABLE "deletion_jobs" ADD CONSTRAINT "FK_ae04ae0cb86c9ee323a1cddb433" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "deletion_jobs" DROP CONSTRAINT "FK_ae04ae0cb86c9ee323a1cddb433"`,
    );
    await queryRunner.query(`DROP INDEX "public"."IDX_deletion_jobs_claim"`);
    await queryRunner.query(`DROP TABLE "deletion_jobs"`);
    await queryRunner.query(`DROP TYPE "public"."deletion_job_status"`);
  }
}
