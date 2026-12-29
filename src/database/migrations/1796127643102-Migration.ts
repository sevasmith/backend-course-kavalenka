import { MigrationInterface, QueryRunner } from 'typeorm';

export class Migration1796127643102 implements MigrationInterface {
  name = 'Migration1796127643102';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."storage_cleanup_job_reason" AS ENUM('photo_replaced', 'photo_cleared', 'orphan_upload')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."storage_cleanup_job_status" AS ENUM('queued', 'succeeded', 'failed')`,
    );
    await queryRunner.query(
      `CREATE TABLE "storage_cleanup_jobs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "object_key" text NOT NULL, "reason" "public"."storage_cleanup_job_reason" NOT NULL, "status" "public"."storage_cleanup_job_status" NOT NULL DEFAULT 'queued', "attempts" integer NOT NULL DEFAULT '0', "next_attempt_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "last_error_code" text, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_d606ba6a22e1977c45a11d60525" UNIQUE ("object_key"), CONSTRAINT "PK_35072a4f08c8f1d5fb6d2fe197e" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_storage_cleanup_jobs_queued_next_attempt_at" ON "storage_cleanup_jobs" ("next_attempt_at") WHERE "status" = 'queued'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_storage_cleanup_jobs_queued_next_attempt_at"`,
    );
    await queryRunner.query(`DROP TABLE "storage_cleanup_jobs"`);
    await queryRunner.query(`DROP TYPE "public"."storage_cleanup_job_status"`);
    await queryRunner.query(`DROP TYPE "public"."storage_cleanup_job_reason"`);
  }
}
