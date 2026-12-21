import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Storage fields of `transformations` (2.4): the state of the saved copy,
 * its random key, retention deadline and safe error code. Existing rows get
 * `not_requested`. Checks keep the fields consistent; partial indexes serve
 * the save worker (`pending`) and the saved-file retention.
 */
export class Migration1797863723776 implements MigrationInterface {
  name = 'Migration1797863723776';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."transformation_storage_status" AS ENUM('not_requested', 'pending', 'available', 'error')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD "storage_status" "public"."transformation_storage_status" NOT NULL DEFAULT 'not_requested'`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD "stored_file_key" text`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "UQ_04a82c940d8ea5647c146d69a53" UNIQUE ("stored_file_key")`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD "stored_file_until" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD "storage_error_code" text`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_transformations_stored_file_until" ON "transformations" ("stored_file_until") WHERE "stored_file_until" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_transformations_storage_pending" ON "transformations" ("completed_at") WHERE "storage_status" = 'pending'`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "CHK_transformations_storage_only_success" CHECK ("status" = 'success' OR "storage_status" = 'not_requested')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "CHK_transformations_storage_state" CHECK (("storage_status" = 'not_requested' AND "stored_file_key" IS NULL AND "stored_file_until" IS NULL AND "storage_error_code" IS NULL) OR ("storage_status" = 'pending' AND "stored_file_key" IS NOT NULL AND "stored_file_until" IS NULL AND "storage_error_code" IS NULL) OR ("storage_status" = 'available' AND "stored_file_key" IS NOT NULL AND "stored_file_until" IS NOT NULL AND "storage_error_code" IS NULL) OR ("storage_status" = 'error' AND "stored_file_key" IS NULL AND "stored_file_until" IS NULL AND "storage_error_code" IS NOT NULL))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "CHK_transformations_storage_state"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "CHK_transformations_storage_only_success"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_transformations_storage_pending"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_transformations_stored_file_until"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP COLUMN "storage_error_code"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP COLUMN "stored_file_until"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "UQ_04a82c940d8ea5647c146d69a53"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP COLUMN "stored_file_key"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP COLUMN "storage_status"`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transformation_storage_status"`,
    );
  }
}
