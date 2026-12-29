import { MigrationInterface, QueryRunner } from 'typeorm';

export class Migration1796309511175 implements MigrationInterface {
  name = 'Migration1796309511175';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."deletion_challenge_method" AS ENUM('otp', 'magic_link')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."deletion_challenge_consumed_reason" AS ENUM('confirmed', 'replaced', 'attempts_exhausted', 'job_exists', 'user_inactive')`,
    );
    await queryRunner.query(
      `CREATE TABLE "deletion_challenges" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "user_id" uuid NOT NULL, "method" "public"."deletion_challenge_method" NOT NULL, "secret_hash" text NOT NULL, "last_sent_at" TIMESTAMP WITH TIME ZONE NOT NULL, "attempts" integer NOT NULL DEFAULT '0', "consumed_at" TIMESTAMP WITH TIME ZONE, "consumed_reason" "public"."deletion_challenge_consumed_reason", "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_0a283a3b94965201c503bd36cf1" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_deletion_challenges_user_id_unconsumed" ON "deletion_challenges" ("user_id") WHERE "consumed_at" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "deletion_challenges" ADD CONSTRAINT "FK_404d73f92fca802aa9fa7759ca0" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "deletion_challenges" DROP CONSTRAINT "FK_404d73f92fca802aa9fa7759ca0"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_deletion_challenges_user_id_unconsumed"`,
    );
    await queryRunner.query(`DROP TABLE "deletion_challenges"`);
    await queryRunner.query(
      `DROP TYPE "public"."deletion_challenge_consumed_reason"`,
    );
    await queryRunner.query(`DROP TYPE "public"."deletion_challenge_method"`);
  }
}
