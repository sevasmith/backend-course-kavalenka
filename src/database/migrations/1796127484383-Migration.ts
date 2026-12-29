import { MigrationInterface, QueryRunner } from 'typeorm';

export class Migration1796127484383 implements MigrationInterface {
  name = 'Migration1796127484383';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."email_change_challenge_method" AS ENUM('otp', 'magic_link')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."email_change_challenge_consumed_reason" AS ENUM('confirmed', 'replaced', 'attempts_exhausted', 'email_conflict', 'admin_override', 'user_inactive')`,
    );
    await queryRunner.query(
      `CREATE TABLE "email_change_challenges" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "user_id" uuid NOT NULL, "new_email" text NOT NULL, "method" "public"."email_change_challenge_method" NOT NULL, "secret_hash" text NOT NULL, "last_sent_at" TIMESTAMP WITH TIME ZONE NOT NULL, "attempts" integer NOT NULL DEFAULT '0', "consumed_at" TIMESTAMP WITH TIME ZONE, "consumed_reason" "public"."email_change_challenge_consumed_reason", "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_354f82f6c58b2b30185e4555f98" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_email_change_challenges_user_id_unconsumed" ON "email_change_challenges" ("user_id") WHERE "consumed_at" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "email_change_challenges" ADD CONSTRAINT "FK_2d50dc81fe2af1767b64cb4607d" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "email_change_challenges" DROP CONSTRAINT "FK_2d50dc81fe2af1767b64cb4607d"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_email_change_challenges_user_id_unconsumed"`,
    );
    await queryRunner.query(`DROP TABLE "email_change_challenges"`);
    await queryRunner.query(
      `DROP TYPE "public"."email_change_challenge_consumed_reason"`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."email_change_challenge_method"`,
    );
  }
}
