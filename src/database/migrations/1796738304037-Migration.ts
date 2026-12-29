import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The `transformations` history table (2.0): metadata of every attempt,
 * no file contents. Storage fields come with 2.4.
 */
export class Migration1796738304037 implements MigrationInterface {
  name = 'Migration1796738304037';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."transformation_type" AS ENUM('file', 'image')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."transformation_status" AS ENUM('success', 'error')`,
    );
    await queryRunner.query(
      `CREATE TABLE "transformations" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "user_id" uuid NOT NULL, "type" "public"."transformation_type" NOT NULL, "source_format" text NOT NULL, "target_format" text NOT NULL, "status" "public"."transformation_status" NOT NULL, "input_size" integer NOT NULL, "output_size" integer, "duration_ms" integer NOT NULL, "error_code" text, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL, "completed_at" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "CHK_transformations_completed_after_created" CHECK ("completed_at" >= "created_at"), CONSTRAINT "CHK_transformations_non_negative" CHECK ("input_size" >= 0 AND ("output_size" IS NULL OR "output_size" >= 0) AND "duration_ms" >= 0), CONSTRAINT "CHK_transformations_outcome" CHECK (("status" = 'success' AND "output_size" IS NOT NULL AND "error_code" IS NULL) OR ("status" = 'error' AND "output_size" IS NULL AND "error_code" IS NOT NULL)), CONSTRAINT "PK_64d8104dbdd72b30b53702035dd" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_transformations_user_created_id" ON "transformations" ("user_id", "created_at", "id") `,
    );
    await queryRunner.query(
      `ALTER TABLE "transformations" ADD CONSTRAINT "FK_dab82b284db8c0c691498dd0375" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transformations" DROP CONSTRAINT "FK_dab82b284db8c0c691498dd0375"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_transformations_user_created_id"`,
    );
    await queryRunner.query(`DROP TABLE "transformations"`);
    await queryRunner.query(`DROP TYPE "public"."transformation_status"`);
    await queryRunner.query(`DROP TYPE "public"."transformation_type"`);
  }
}
