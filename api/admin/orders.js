import { Client } from 'pg';
import { verifyRequestIdentity } from '../../lib/server-auth.js';

async function requireAdmin(client, userId) {
  const result = await client.query(
    `SELECT u.email, u."emailVerified", p.role, p.is_active
     FROM neon_auth."user" u
     JOIN public.user_profiles p ON p.auth_user_id = u.id::text
     WHERE u.id = $1::uuid LIMIT 1`,
    [userId],
  );
  if (!result.rowCount || !result.rows[0].emailVerified || !result.rows[0].is_active || !['owner','admin'].includes(result.rows[0].role)) return null;
  return result.rows[0];
}

export default async function handler(req, res) {
  if (!['GET','PATCH'].includes(req.method)) {
    res.setHeader('Allow', 'GET, PATCH');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const identity = await verifyRequestIdentity(req);
  if (identity.error) return res.status(identity.status).json({ error: identity.error });
  if (!process.env.DATABASE_URL) return res.status(503).json({ error: 'Database configuration missing' });
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 5000, query_timeout: 8000 });
  try {
    await client.connect();
    const actor = await requireAdmin(client, identity.userId);
    if (!actor) return res.status(403).json({ error: 'No tenés permisos de administración.' });
    if (req.method === 'GET') {
      const result = await client.query(
        `SELECT o.id, o.order_number, o.customer_name, o.customer_phone, o.status, o.subtotal,
                o.customer_note, o.admin_note, o.pickup_date, o.pickup_starts_at, o.pickup_ends_at, o.created_at,
                COALESCE(json_agg(json_build_object('name', i.product_name_snapshot, 'quantityKg', i.quantity_kg, 'unitPrice', i.unit_price_snapshot, 'lineTotal', i.line_total)) FILTER (WHERE i.id IS NOT NULL), '[]'::json) AS items
         FROM public.orders o
         LEFT JOIN public.order_items i ON i.order_id = o.id
         GROUP BY o.id
         ORDER BY o.created_at DESC
         LIMIT 100`,
      );
      return res.status(200).json({ orders: result.rows });
    }
    const { id, action, pickupDate, pickupStartsAt, pickupEndsAt, finalTotal, adminNote } = req.body || {};
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Pedido inválido.' });
    if (action === 'ready') {
      if (typeof pickupDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(pickupDate) ||
          typeof pickupStartsAt !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(pickupStartsAt) ||
          typeof pickupEndsAt !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(pickupEndsAt) ||
          pickupEndsAt <= pickupStartsAt) return res.status(400).json({ error: 'Indicá fecha y horario de retiro válidos.' });
      const amount = Number(finalTotal);
      if (!Number.isFinite(amount) || amount < 0 || amount > 100000000) return res.status(400).json({ error: 'El importe final no es válido.' });
      const result = await client.query(
        `UPDATE public.orders SET status='accepted', pickup_date=$2::date, pickup_starts_at=$3::time,
           pickup_ends_at=$4::time, subtotal=$5, admin_note=$6, reviewed_by=$7, reviewed_at=now(), updated_at=now()
         WHERE id=$1::uuid AND status='pending' RETURNING id, order_number, customer_name, customer_phone, subtotal, pickup_date, pickup_starts_at, pickup_ends_at`,
        [id, pickupDate, pickupStartsAt, pickupEndsAt, amount, typeof adminNote === 'string' ? adminNote.trim().slice(0,1000) : null, identity.userId],
      );
      if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya no está pendiente o no existe.' });
      return res.status(200).json({ order: result.rows[0], message: 'Pedido marcado como listo para retirar.' });
    }
    if (action === 'reject') {
      const result = await client.query(
        `UPDATE public.orders SET status='rejected', admin_note=$2, reviewed_by=$3, reviewed_at=now(), updated_at=now()
         WHERE id=$1::uuid AND status='pending' RETURNING id, order_number`,
        [id, typeof adminNote === 'string' ? adminNote.trim().slice(0,1000) : null, identity.userId],
      );
      if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya no está pendiente o no existe.' });
      return res.status(200).json({ order: result.rows[0], message: 'Pedido rechazado.' });
    }
    return res.status(400).json({ error: 'Acción no válida.' });
  } catch (error) {
    console.error('Admin orders operation failed:', error?.code || 'UNKNOWN');
    return res.status(503).json({ error: 'No se pudieron procesar los pedidos.' });
  } finally {
    await client.end().catch(() => {});
  }
}
