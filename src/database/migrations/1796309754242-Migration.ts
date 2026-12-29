import { MigrationInterface, QueryRunner } from 'typeorm';

export class Migration1796309754242 implements MigrationInterface {
  name = 'Migration1796309754242';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" ALTER COLUMN "password_hash" DROP NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "users" ADD CONSTRAINT "CHK_users_deleted_state" CHECK (("status" = 'deleted') = ("password_hash" IS NULL) AND ("status" <> 'deleted' OR ("display_name" IS NULL AND "photo_key" IS NULL)))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" DROP CONSTRAINT "CHK_users_deleted_state"`,
    );
    await queryRunner.query(
      `ALTER TABLE "users" ALTER COLUMN "password_hash" SET NOT NULL`,
    );
  }
}
