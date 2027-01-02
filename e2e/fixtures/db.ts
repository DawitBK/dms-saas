// The database of the app under test. With a fixed port these specs read from, and deleted in, whatever else listened on 5432.
export const testDb = {
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  user: 'postgres',
  password: process.env.PGPASSWORD ?? process.env.DB_PASSWORD ?? 'change-me-dev-password',
  database: process.env.DB_NAME ?? 'DMS',
};
