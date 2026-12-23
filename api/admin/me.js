import { Client } from 'pg';
import { verifyRequestIdentity } from '../../lib/server-auth.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const identity = await verifyRequestIdentity(req);
  if (identity.error) return res.status(identity.status).json({ error: identity.error });
  if (!process.env.DATABASE_URL) return res.status(503).json({ error: 'Database configuration missing' });

  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 5000,
    query_timeout: 5000,
  });
  try {
    await client.connect();
    const result = await client.query(
      `SELECT u.id::text AS id, u.email, u.name,
              COALESCE(p.role, 'customer') AS role,
              COALESCE(p.is_active, true) AS is_active
       FROM neon_auth."user" u
       LEFT JOIN public.user_profiles p ON p.auth_user_id = u.id::text
       WHERE u.id = $1::uuid
       LIMIT 1`,
      [identity.userId],
    );
    if (!result.rowCount) return res.status(401).json({ error: 'Authenticated user not found' });
    const user = result.rows[0];
    return res.status(200).json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        isActive: user.is_active,
      },
    });
  } catch (error) {
    console.error('Admin identity lookup failed:', error?.code || 'UNKNOWN');
    return res.status(503).json({ error: 'Could not load account profile' });
  } finally {
    await client.end().catch(() => {});
  }
}
