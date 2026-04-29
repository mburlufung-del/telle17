import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from "@shared/schema";

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

export const pool = new Pool({ 
  connectionString: process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 3000  // Fail fast when DB is unavailable
});

// Add error handler to prevent crashes
pool.on('error', (err: Error) => {
  console.error('Database pool error:', err);
});

export const db = drizzle(pool, { schema });