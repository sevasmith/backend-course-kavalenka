import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * An index on `transformations.created_at` for the history retention
 * cleanup (2.3): it finds old rows of all users without a full scan.
 */
export class Migration1797617376042 implements MigrationInterface {
  name = 'Migration1797617376042';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX "IDX_transformations_created_at" ON "transformations" ("created_at") `,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_transformations_created_at"`,
    );
  }
}
