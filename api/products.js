import { Client } from 'pg';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!process.env.DATABASE_URL) {
    return res.status(503).json({ error: 'Database configuration missing' });
  }

  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 5000,
    query_timeout: 5000,
  });

  try {
    await client.connect();
    const result = await client.query(`
      SELECT p.id, p.name, p.description, p.price_per_kg,
             p.image_url, p.is_demo_price, p.sort_order,
             COALESCE(c.name, 'Otros') AS category
      FROM public.products p
      LEFT JOIN public.product_categories c ON c.id = p.category_id
      WHERE p.is_active = true AND (c.is_active = true OR c.id IS NULL)
      ORDER BY p.sort_order, p.name
    `);
    return res.status(200).json({
      products: result.rows.map(row => ({
        id: row.id,
        name: row.name,
        description: row.description,
        price: Number(row.price_per_kg),
        imageUrl: row.image_url,
        isDemoPrice: row.is_demo_price,
        category: row.category,
      })),
    });
  } catch (error) {
    console.error('Product list query failed:', error?.code || 'UNKNOWN');
    return res.status(503).json({ error: 'Could not load products' });
  } finally {
    await client.end().catch(() => {});
  }
}
