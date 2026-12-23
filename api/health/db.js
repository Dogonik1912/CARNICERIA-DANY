import { Client } from 'pg';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    return res.status(503).json({ ok: false, error: 'Database configuration missing' });
  }

  const client = new Client({
    connectionString,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 5000,
    query_timeout: 5000,
  });

  try {
    await client.connect();
    const result = await client.query('SELECT current_database() AS database_name');
    return res.status(200).json({
      ok: true,
      database: result.rows[0]?.database_name === 'neondb' ? 'neondb' : 'connected',
    });
  } catch (error) {
    console.error('Database connectivity check failed:', error?.code || 'UNKNOWN');
    return res.status(503).json({ ok: false, error: 'Database connection failed' });
  } finally {
    await client.end().catch(() => {});
  }
}
