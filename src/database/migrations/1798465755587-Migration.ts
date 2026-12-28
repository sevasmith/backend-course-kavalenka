import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `rate_limit_counters`: the rate limits and the failed-login limit, shared
 * by all instances. The rows live at most about an hour, so `down()` loses
 * nothing worth keeping.
 */
export class Migration1798465755587 implements MigrationInterface {
  name = 'Migration1798465755587';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "rate_limit_counters" ("key" text NOT NULL, "hits" TIMESTAMP WITH TIME ZONE array NOT NULL, "window_end" TIMESTAMP WITH TIME ZONE NOT NULL, "blocked_until" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_ad665f1998311a7bd0e8265365d" PRIMARY KEY ("key"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "rate_limit_counters"`);
  }
}
