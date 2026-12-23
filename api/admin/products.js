import { Client } from 'pg';
import { verifyRequestIdentity } from '../../lib/server-auth.js';

async function authorized(client,userId){
  const r=await client.query(
    `SELECT u."emailVerified",p.role,p.is_active FROM neon_auth."user" u
     JOIN public.user_profiles p ON p.auth_user_id=u.id::text WHERE u.id=$1::uuid LIMIT 1`,[userId]);
  return !!(r.rowCount&&r.rows[0].emailVerified&&r.rows[0].is_active&&['owner','admin'].includes(r.rows[0].role));
}
const uuid=v=>typeof v==='string'&&/^[0-9a-f-]{36}$/i.test(v);
export default async function handler(req,res){
  if(!['GET','POST','PATCH'].includes(req.method)){res.setHeader('Allow','GET, POST, PATCH');return res.status(405).json({error:'Method not allowed'});}
  const identity=await verifyRequestIdentity(req);
  if(identity.error)return res.status(identity.status).json({error:identity.error});
  if(!process.env.DATABASE_URL)return res.status(503).json({error:'Database configuration missing'});
  const client=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:true},connectionTimeoutMillis:5000,query_timeout:8000});
  try{
    await client.connect();
    if(!await authorized(client,identity.userId))return res.status(403).json({error:'No tenés permisos de administración.'});
    if(req.method==='GET'){
      const [products,categories]=await Promise.all([
        client.query(`SELECT p.id,p.name,p.description,p.price_per_kg,p.image_url,p.is_active,p.is_demo_price,p.sort_order,p.category_id,COALESCE(c.name,'Otros') AS category FROM public.products p LEFT JOIN public.product_categories c ON c.id=p.category_id ORDER BY p.is_active DESC,p.sort_order,p.name`),
        client.query('SELECT id,name FROM public.product_categories WHERE is_active=true ORDER BY sort_order,name')
      ]);
      return res.status(200).json({products:products.rows.map(p=>({...p,pricePerKg:Number(p.price_per_kg),isActive:p.is_active,isDemoPrice:p.is_demo_price,imageUrl:p.image_url,categoryId:p.category_id})),categories:categories.rows});
    }
    const body=req.body||{};
    if(req.method==='POST'){
      const name=typeof body.name==='string'?body.name.trim().slice(0,120):'';
      const price=Number(body.pricePerKg);
      if(name.length<2||!uuid(body.categoryId)||!Number.isFinite(price)||price<=0||price>100000000)return res.status(400).json({error:'Completá nombre, categoría y precio válido.'});
      const image=body.imageUrl?String(body.imageUrl).trim():null;
      const validImage=image&&((/^https:\/\//i.test(image)&&image.length<=2048)||(/^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/]+=*$/.test(image)&&image.length<=1200000));
      if(image&&!validImage)return res.status(400).json({error:'La foto debe ser HTTPS o una imagen comprimida válida de hasta 1,2 MB.'});
      const cat=await client.query('SELECT id FROM public.product_categories WHERE id=$1::uuid AND is_active=true',[body.categoryId]);
      if(!cat.rowCount)return res.status(400).json({error:'La categoría no está disponible.'});
      const result=await client.query(
        `INSERT INTO public.products(category_id,name,description,price_per_kg,image_url,is_active,is_demo_price,sort_order)
         VALUES($1::uuid,$2,$3,$4,$5,true,$6,COALESCE((SELECT MAX(sort_order)+1 FROM public.products),0))
         RETURNING id,name,price_per_kg,is_demo_price`,
        [body.categoryId,name,typeof body.description==='string'?body.description.trim().slice(0,500):null,price,image,body.isDemoPrice===true]);
      return res.status(201).json({product:result.rows[0],message:body.isDemoPrice===true?'Producto agregado con precio de demostración. Actualizalo antes de vender.':'Producto agregado con precio vigente.'});
    }
    if(!uuid(body.id))return res.status(400).json({error:'Producto inválido.'});
    if(body.action==='activate'){
      const result=await client.query(`UPDATE public.products SET is_active=true,updated_at=now() WHERE id=$1::uuid RETURNING id`,[body.id]);
      if(!result.rowCount)return res.status(404).json({error:'No se encontró el producto.'});
      return res.status(200).json({message:'Producto activado.'});
    }
    if(body.action==='archive'){
      const result=await client.query(`UPDATE public.products SET is_active=false,updated_at=now() WHERE id=$1::uuid RETURNING id`,[body.id]);
      if(!result.rowCount)return res.status(404).json({error:'No se encontró el producto.'});
      return res.status(200).json({message:'Producto desactivado.'});
    }
    const name=typeof body.name==='string'?body.name.trim().slice(0,120):'';
    const price=Number(body.pricePerKg);
    if(name.length<2||!Number.isFinite(price)||price<=0||price>100000000)return res.status(400).json({error:'Nombre y precio deben ser válidos.'});
    const categoryId=body.categoryId||null;
    if(categoryId&&!uuid(categoryId))return res.status(400).json({error:'Categoría inválida.'});
    if(categoryId){const category=await client.query('SELECT id FROM public.product_categories WHERE id=$1::uuid AND is_active=true',[categoryId]);if(!category.rowCount)return res.status(400).json({error:'La categoría no está disponible.'});}
    const image=body.imageUrl?String(body.imageUrl).trim():null;
    const validImage=image&&((/^https:\/\//i.test(image)&&image.length<=2048)||(/^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/]+=*$/.test(image)&&image.length<=1200000));
    if(image&&!validImage)return res.status(400).json({error:'La foto debe ser HTTPS o una imagen comprimida válida de hasta 1,2 MB.'});
    const description=typeof body.description==='string'?body.description.trim().slice(0,500):'';
    const result=await client.query(
      `UPDATE public.products SET name=$2,price_per_kg=$3,
       description=$4,image_url=$5,category_id=COALESCE($6::uuid,category_id),
       is_demo_price=CASE WHEN $7 THEN is_demo_price ELSE false END,updated_at=now()
       WHERE id=$1::uuid RETURNING id,name,price_per_kg,is_demo_price`,
      [body.id,name,price,description||null,image,categoryId,body.keepDemoPrice===true]);
    if(!result.rowCount)return res.status(404).json({error:'No se encontró el producto.'});
    return res.status(200).json({product:result.rows[0],message:'Precio actualizado.'});
  }catch(error){
    console.error('Admin products operation failed:',error?.code||'UNKNOWN');
    return res.status(503).json({error:'No se pudo guardar el producto.'});
  }finally{await client.end().catch(()=>{});}
}
