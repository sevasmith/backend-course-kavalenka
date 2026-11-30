import { MigrationInterface, QueryRunner } from 'typeorm';

export class Migration1796036324979 implements MigrationInterface {
  name = 'Migration1796036324979';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ADD "display_name" text`);
    await queryRunner.query(`ALTER TABLE "users" ADD "photo_key" text`);
    await queryRunner.query(
      `ALTER TABLE "users" ADD CONSTRAINT "UQ_9641cc900734f45baf3fd980405" UNIQUE ("photo_key")`,
    );
    await queryRunner.query(
      `ALTER TABLE "users" ADD CONSTRAINT "CHK_users_display_name" CHECK ("display_name" IS NULL OR (char_length("display_name") BETWEEN 1 AND 80 AND "display_name" !~ '[\\u0001-\\u001f\\u007f-\\u009f]'))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" DROP CONSTRAINT "CHK_users_display_name"`,
    );
    await queryRunner.query(
      `ALTER TABLE "users" DROP CONSTRAINT "UQ_9641cc900734f45baf3fd980405"`,
    );
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "photo_key"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "display_name"`);
  }
}
