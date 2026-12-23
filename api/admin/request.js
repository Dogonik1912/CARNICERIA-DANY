import { Client } from 'pg';
import { verifyRequestIdentity } from '../../lib/server-auth.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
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
    await client.query('BEGIN');
    const account = await client.query(
      'SELECT id::text AS id, email, name FROM neon_auth."user" WHERE id = $1::uuid LIMIT 1',
      [identity.userId],
    );
    if (!account.rowCount) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'Authenticated user not found' });
    }
    const user = account.rows[0];
    const profile = await client.query(
      `INSERT INTO public.user_profiles (auth_user_id, email, display_name, role, is_active)
       VALUES ($1, $2, $3, 'admin_pending', true)
       ON CONFLICT (auth_user_id) DO UPDATE
       SET email = EXCLUDED.email,
           display_name = COALESCE(EXCLUDED.display_name, public.user_profiles.display_name),
           role = CASE
             WHEN public.user_profiles.role IN ('owner', 'admin') THEN public.user_profiles.role
             ELSE 'admin_pending'
           END,
           updated_at = now()
       RETURNING role, is_active`,
      [user.id, user.email, user.name || null],
    );
    const role = profile.rows[0].role;
    if (!['owner', 'admin'].includes(role)) {
      await client.query(
        `INSERT INTO public.admin_requests (auth_user_id, email, display_name, status)
         VALUES ($1, $2, $3, 'pending')
         ON CONFLICT (auth_user_id) DO UPDATE
         SET email = EXCLUDED.email,
             display_name = COALESCE(EXCLUDED.display_name, public.admin_requests.display_name),
             status = CASE WHEN public.admin_requests.status = 'approved' THEN 'approved' ELSE 'pending' END`,
        [user.id, user.email, user.name || null],
      );
    }
    await client.query('COMMIT');
    return res.status(200).json({
      role,
      isActive: profile.rows[0].is_active,
      message: ['owner', 'admin'].includes(role)
        ? 'Cuenta de gestión habilitada.'
        : 'Solicitud de acceso enviada. Queda pendiente de aprobación.',
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Admin access request failed:', error?.code || 'UNKNOWN');
    return res.status(503).json({ error: 'No se pudo registrar la solicitud de acceso.' });
  } finally {
    await client.end().catch(() => {});
  }
}
