import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A trigram index for `GET /admin/users?search=` (audit A11): a substring of
 * `email` or `display_name`. The prefix indexes can't serve it.
 *
 * Why not rely only on the 2-second query timeout: without this index the
 * worst case, a search that matches nobody (a typo), reads every user.
 * Measured on PostgreSQL 18 with the real page query (`ORDER BY` + `LIMIT`):
 *
 * | Users     | No match, no index | No match, this index |
 * | --------- | ------------------ | -------------------- |
 * | 100 000   | 0.09-0.6 s         | 0.1-0.2 ms           |
 * | 1 000 000 | 3.3-4.8 s (a 503)  | 0.1 ms               |
 *
 * A text that many users match was fast without it too (about 1 ms): Postgres
 * walks the sort index and stops after one page. The price at 1 000 000 users:
 * 105 MB, an insert of 1000 users takes 122 ms instead of 86, and this
 * migration blocks writes to `users` for about 17 s while it builds the index.
 *
 * The timeout stays as the last resort. A `search` without letters or digits
 * (`---`) has no trigrams, so it still reads every user (1.6 s at 1 000 000,
 * with three processes).
 *
 * One GIN index with two columns, not two indexes: Postgres can search each
 * column of it on its own, which the `OR` needs. The name expression must stay
 * the same as in `buildUserListSql`.
 *
 * `pg_trgm` ships with PostgreSQL and is a trusted extension: the owner of
 * the database can create it without being a superuser, the same as
 * `uuid-ossp`, which the app already needs.
 */
export class Migration1798470545000 implements MigrationInterface {
  name = 'Migration1798470545000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS "pg_trgm"`);
    await queryRunner.query(
      `CREATE INDEX "users_list_search_trgm_idx" ON "users" USING gin ("email" gin_trgm_ops, lower(normalize("display_name", NFC)) gin_trgm_ops)`,
    );
  }

  /**
   * Keeps the extension: it may have been there before `up()`, and dropping
   * it would fail if anything else used it. `up()` works again either way.
   */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."users_list_search_trgm_idx"`);
  }
}
