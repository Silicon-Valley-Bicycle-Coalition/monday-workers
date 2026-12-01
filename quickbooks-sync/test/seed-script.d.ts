// scripts/seed-token-sql.mjs, for the test that round-trips its output through the store.
declare module '*/seed-token-sql.mjs' {
  export function seedSql(input: { environment: string | undefined; key: string | undefined; realmId: string | undefined; accessToken: string | undefined; refreshToken: string | undefined }): Promise<string>;
}
