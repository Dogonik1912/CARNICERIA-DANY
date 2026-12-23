import { Client } from 'pg';

const json = (res, status, body) => res.status(status).json(body);

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed' });
  }
  const { name, phone, note, items } = req.body || {};
  const customerName = typeof name === 'string' ? name.trim().slice(0, 120) : '';
  const customerPhone = typeof phone === 'string' ? phone.replace(/[^0-9]/g, '') : '';
  if (customerName.length < 2) return json(res, 400, { error: 'Ingresá nombre y apellido.' });
  if (customerPhone.length < 8 || customerPhone.length > 15) return json(res, 400, { error: 'Ingresá un WhatsApp válido con código de país y área.' });
  if (!Array.isArray(items) || items.length < 1 || items.length > 40) return json(res, 400, { error: 'El carrito no es válido.' });
  const quantities = new Map();
  for (const item of items) {
    if (!item || typeof item.productId !== 'string' || !/^[0-9a-f-]{36}$/i.test(item.productId)) return json(res, 400, { error: 'Hay un producto inválido en el carrito.' });
    const quantity = Number(item.quantityKg);
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 100) return json(res, 400, { error: 'La cantidad debe ser mayor a 0 y no superar 100 kg por corte.' });
    quantities.set(item.productId, (quantities.get(item.productId) || 0) + quantity);
  }
  if (!process.env.DATABASE_URL) return json(res, 503, { error: 'Database configuration missing' });

  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 5000, query_timeout: 8000 });
  try {
    await client.connect();
    await client.query('BEGIN');
    const ids = [...quantities.keys()];
    const products = await client.query(
      `SELECT p.id, p.name, p.price_per_kg, p.is_demo_price
       FROM public.products p
       LEFT JOIN public.product_categories c ON c.id = p.category_id
       WHERE p.id = ANY($1::uuid[]) AND p.is_active = true
         AND (c.is_active = true OR c.id IS NULL)
       FOR SHARE OF p`,
      [ids],
    );
    if (products.rowCount !== ids.length) {
      await client.query('ROLLBACK');
      return json(res, 409, { error: 'Uno o más productos ya no están disponibles. Actualizá el catálogo.' });
    }
    if (products.rows.some(p => p.is_demo_price || Number(p.price_per_kg) <= 0)) {
      await client.query('ROLLBACK');
      return json(res, 409, { error: 'El catálogo todavía contiene precios de demostración. El pedido real se habilitará cuando Dany cargue los precios vigentes.' });
    }
    const byId = new Map(products.rows.map(p => [p.id, p]));
    const lines = ids.map(id => {
      const p = byId.get(id);
      const quantity = quantities.get(id);
      const unitPrice = Number(p.price_per_kg);
      return { id, name: p.name, quantity, unitPrice, lineTotal: Math.round(quantity * unitPrice * 100) / 100 };
    });
    const subtotal = Math.round(lines.reduce((sum, line) => sum + line.lineTotal, 0) * 100) / 100;
    await client.query('SELECT pg_advisory_xact_lock(712304991)');
    const numberResult = await client.query('SELECT COALESCE(MAX(order_number), 0) + 1 AS next_number FROM public.orders');
    const orderNumber = numberResult.rows[0].next_number;
    const order = await client.query(
      `INSERT INTO public.orders (order_number, customer_name, customer_phone, status, subtotal, customer_note)
       VALUES ($1, $2, $3, 'pending', $4, $5)
       RETURNING id, order_number, subtotal, status, created_at`,
      [orderNumber, customerName, '+' + customerPhone, subtotal, typeof note === 'string' ? note.trim().slice(0, 1000) : null],
    );
    for (const line of lines) {
      await client.query(
        `INSERT INTO public.order_items (order_id, product_id, product_name_snapshot, quantity_kg, unit_price_snapshot, line_total)
         VALUES ($1, $2::uuid, $3, $4, $5, $6)`,
        [order.rows[0].id, line.id, line.name, line.quantity, line.unitPrice, line.lineTotal],
      );
    }
    await client.query('COMMIT');
    return json(res, 201, {
      order: {
        id: order.rows[0].id,
        number: String(order.rows[0].order_number),
        total: Number(order.rows[0].subtotal),
        status: order.rows[0].status,
        createdAt: order.rows[0].created_at,
      },
      message: 'Pedido recibido. Carnicería Dany confirmará disponibilidad y horario de retiro.',
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Order creation failed:', error?.code || 'UNKNOWN');
    return json(res, 503, { error: 'No se pudo guardar el pedido. Intentá nuevamente.' });
  } finally {
    await client.end().catch(() => {});
  }
}
