import { Client } from 'pg';
import { verifyRequestIdentity } from '../../lib/server-auth.js';

async function owner(client, userId) {
  const r = await client.query(
    `SELECT u."emailVerified", p.role, p.is_active
     FROM neon_auth."user" u JOIN public.user_profiles p ON p.auth_user_id=u.id::text
     WHERE u.id=$1::uuid LIMIT 1`, [userId]);
  return r.rowCount && r.rows[0].emailVerified && r.rows[0].is_active && r.rows[0].role === 'owner';
}
export default async function handler(req,res) {
  if (!['GET','PATCH'].includes(req.method)) { res.setHeader('Allow','GET, PATCH'); return res.status(405).json({error:'Method not allowed'}); }
  const identity=await verifyRequestIdentity(req);
  if(identity.error) return res.status(identity.status).json({error:identity.error});
  if(!process.env.DATABASE_URL) return res.status(503).json({error:'Database configuration missing'});
  const client=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:true},connectionTimeoutMillis:5000,query_timeout:8000});
  try {
    await client.connect();
    if(!await owner(client,identity.userId)) return res.status(403).json({error:'Solo el titular Owner puede aprobar administradores.'});
    if(req.method==='GET') {
      const r=await client.query(
        `SELECT ar.id, ar.email, ar.display_name, ar.status, ar.requested_at
         FROM public.admin_requests ar
         WHERE ar.status='pending'
         ORDER BY ar.requested_at ASC LIMIT 100`);
      return res.status(200).json({requests:r.rows});
    }
    const {id,decision}=req.body||{};
    if(typeof id!=='string'||!/^[0-9a-f-]{36}$/i.test(id)||!['approve','reject'].includes(decision)) return res.status(400).json({error:'Solicitud o decisión inválida.'});
    await client.query('BEGIN');
    const request=await client.query('SELECT auth_user_id,email,display_name,status FROM public.admin_requests WHERE id=$1::uuid FOR UPDATE',[id]);
    if(!request.rowCount||request.rows[0].status!=='pending') { await client.query('ROLLBACK'); return res.status(409).json({error:'La solicitud ya fue procesada o no existe.'}); }
    const row=request.rows[0];
    if(decision==='approve') {
      const user=await client.query('SELECT "emailVerified" FROM neon_auth."user" WHERE id=$1::uuid',[row.auth_user_id]);
      if(!user.rowCount||!user.rows[0].emailVerified) { await client.query('ROLLBACK'); return res.status(409).json({error:'El usuario todavía no verificó su correo.'}); }
      const existingAdmin=await client.query("SELECT auth_user_id FROM public.user_profiles WHERE role='admin' AND is_active=true AND auth_user_id<>$1 LIMIT 1",[row.auth_user_id]);
      if(existingAdmin.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'Ya existe un administrador activo. La única cuenta administrativa adicional a Owner será la de Dany.'});}
      await client.query(
        `INSERT INTO public.user_profiles(auth_user_id,email,display_name,role,is_active)
         VALUES($1,$2,$3,'admin',true)
         ON CONFLICT(auth_user_id) DO UPDATE SET email=EXCLUDED.email,display_name=EXCLUDED.display_name,role='admin',is_active=true,updated_at=now()`,
        [row.auth_user_id,row.email,row.display_name]);
    }
    await client.query(
      `UPDATE public.admin_requests SET status=$2,reviewed_at=now(),reviewed_by=$3 WHERE id=$1::uuid`,
      [id,decision==='approve'?'approved':'rejected',identity.userId]);
    await client.query('COMMIT');
    return res.status(200).json({message:decision==='approve'?'Acceso de Dany aprobado.':'Solicitud rechazada.'});
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Admin access review failed:',error?.code||'UNKNOWN');
    return res.status(503).json({error:'No se pudo procesar la solicitud.'});
  } finally { await client.end().catch(()=>{}); }
}
