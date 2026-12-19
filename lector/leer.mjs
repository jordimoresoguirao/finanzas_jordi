#!/usr/bin/env node
/* Lector de tickets de Contabilidad Jordi.
   Se ejecuta en GitHub Actions dentro del repositorio privado de datos (la carpeta actual es ese repositorio).
   Busca las fotos de tickets que tiene algún gasto y que aún no se han leído, se las pasa a Claude
   y guarda lo leído en compras.json. No toca datos.json ni las fotos.
   La clave va en el secreto ANTHROPIC_API_KEY del repositorio; aquí no hay ninguna. */
import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';

const MODELO = process.env.LECTOR_MODELO || 'claude-opus-5-5';
const MAX_DIA = Number(process.env.LECTOR_MAX_DIA || 15);   // como mucho tantos tickets al día, por si algo fallara
const INTENTOS = 3;                                           // un ticket que da error se reintenta hasta 3 veces
const PRECIO = {'claude-opus-5-5':[4, 20], 'claude-sonnet-5-5':[2, 10], 'claude-haiku-5-5':[0.10, 0.50]}; // $ por millón de tokens (entrada, salida)
const SECCIONES = ['frescos', 'lacteos', 'despensa', 'dulces', 'congelados', 'bebidas', 'limpieza', 'otros', 'descuento'];

const leerJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const r2 = n => Math.round(n * 100) / 100;
const hoy = new Intl.DateTimeFormat('sv-SE', {timeZone:'Europe/Madrid'}).format(new Date());

const datos = leerJSON('datos.json', null);
if (!datos){ console.log('No hay datos.json: nada que leer.'); process.exit(0); }
const compras = leerJSON('compras.json', null) || {};
compras.version = 2; compras.tickets ||= {}; compras.uso ||= {};
const movs = Array.isArray(datos.movimientos) ? datos.movimientos : Object.values(datos.movimientos || {});

/* Lo leído de una foto que ya no existe (porque quitaste el ticket o borraste el gasto) se quita */
for (const ruta of Object.keys(compras.tickets)) if (!fs.existsSync(ruta)){ delete compras.tickets[ruta]; console.log(`Quitado lo leído de ${ruta}: la foto ya no está`); }

/* Los tickets leídos antes de que hubiera secciones se vuelven a leer una vez para ponérselas (si falla, se queda lo que había) */
const sinSeccion = t => !t.error && Array.isArray(t.productos) && t.productos.some(p => !p.seccion) && (t.intentosSeccion || 0) < INTENTOS;
const esDescuento = p => p.seccion === 'descuento' || p.grupo === 'descuento';
const pendientes = movs.filter(m => m && m.tipo === 'gasto' && typeof m.ticket === 'string' && /^tickets\/\d{4}-\d{2}\/[^/]+\.jpg$/.test(m.ticket) && fs.existsSync(m.ticket))
  .filter(m => { const t = compras.tickets[m.ticket]; return !t || (t.error && (t.intentos || 0) < INTENTOS) || sinSeccion(t); })
  .sort((a, b) => (a.fecha < b.fecha ? -1 : 1));

const uso = compras.uso[hoy] ||= {lecturas:0, usd:0};
if (!pendientes.length) console.log('No hay tickets nuevos.');
else if (pendientes.some(m => compras.tickets[m.ticket] && sinSeccion(compras.tickets[m.ticket]))) console.log(`${pendientes.filter(m => compras.tickets[m.ticket] && sinSeccion(compras.tickets[m.ticket])).length} ticket(s) leídos antes de las secciones se vuelven a leer para ponérselas.`);
else if (!process.env.ANTHROPIC_API_KEY){ console.log(`Hay ${pendientes.length} ticket(s) por leer, pero falta el secreto ANTHROPIC_API_KEY.`); pendientes.length = 0;
  if (!fs.existsSync('compras.json')) process.exit(0); }  // sin clave no se crea compras.json: así la app no cree que el lector ya funciona

/* Los productos que ya han salido en otros tickets, para que Claude use el mismo nombre y se puedan comparar */
const conocidos = [...new Set(Object.values(compras.tickets).flatMap(t => (t.productos || []).filter(p => !esDescuento(p)).map(p => p.nombre)))].sort();

const SISTEMA = `Lees fotos de tickets de supermercados y tiendas de España (pueden estar en castellano o en catalán) y devuelves sus datos en JSON.

Reglas:
- "tienda": el nombre comercial corto (Condis, Lidl, Mercadona, Bonpreu, Carrefour…). Si es una tienda pequeña, el nombre que salga en el ticket. "sucursal": la dirección o el número de tienda, si sale.
- "fecha" en formato AAAA-MM-DD y "hora" en HH:MM, tal como salen en el ticket.
- "total": el TOTAL que pone el ticket.
- Un elemento de "productos" por producto distinto:
  - "texto": la línea tal como está impresa.
  - "nombre": un nombre claro en castellano, con la marca y el tamaño si se saben. Por ejemplo, "Bebida de avena ecológica Yosoy 1 L". Si el producto está en la lista de productos conocidos que te paso, usa exactamente ese nombre.
  - "tipo": el producto genérico, sin marca ni tamaño, en minúsculas (por ejemplo, "bebida de avena"), para poder comparar marcas.
  - "marca": la marca, o null si no se sabe.
  - Si una línea se repite igual varias veces, júntala en una con su "cantidad".
  - "precioUnidad": lo que cuesta una unidad. "importe": lo que se paga por esa línea (cantidad × precio).
  - "tamano" y "unidad" sirven para calcular el precio por litro, por kilo o por unidad: 400 ml son tamano 0.4 y unidad "l"; 500 g son 0.5 y "kg"; 20 cápsulas son 20 y "u". Si no tiene sentido (una bolsa), pon null en los dos.
  - Productos al peso: "cantidad" son los kilos, "precioUnidad" el precio por kilo, "tamano" 1 y "unidad" "kg".
  - Descuentos, cupones u ofertas: una línea aparte con "seccion" "descuento" e "importe" negativo.
  - "seccion": la sección del súper en la que está el producto:
    - "frescos": fruta, verdura, carne, pescado, charcutería y embutido, y pan del día.
    - "lacteos": leche, bebidas vegetales (avena, soja, almendra…), yogures, quesos, mantequilla, nata y huevos.
    - "despensa": harina, arroz, pasta, legumbres, aceite, conservas, salsas, especias, cereales, café, infusiones, azúcar y frutos secos.
    - "dulces": chocolate, galletas, golosinas, bollería envasada, patatas fritas y otros snacks.
    - "congelados": congelados, pizzas y platos preparados.
    - "bebidas": agua, refrescos, zumos, cerveza, vino y licores.
    - "limpieza": limpieza de la casa, lavavajillas, detergente, papel de cocina e higiénico, film, papel de aluminio, higiene personal y cosmética.
    - "otros": bolsas, mascotas, bebé y lo que no encaje en ninguna.
    - "descuento": los descuentos.
- No copies números de tarjeta, códigos de autorización, números de caja ni datos personales.
- Si el ticket no se lee bien o no tiene el detalle de productos, pon "legible" a false y explica en "nota" qué pasa. Si se lee bien, "nota" es null.
- No te inventes nada: lo que no se lea, null.`;

const txt = {anyOf:[{type:'string'}, {type:'null'}]}, num = {anyOf:[{type:'number'}, {type:'null'}]};
const ESQUEMA = {type:'object', additionalProperties:false,
  required:['legible', 'nota', 'tienda', 'sucursal', 'fecha', 'hora', 'total', 'productos'],
  properties:{legible:{type:'boolean'}, nota:txt, tienda:txt, sucursal:txt, fecha:{anyOf:[{type:'string', format:'date'}, {type:'null'}]}, hora:txt, total:num,
    productos:{type:'array', items:{type:'object', additionalProperties:false,
      required:['texto', 'nombre', 'tipo', 'marca', 'seccion', 'cantidad', 'precioUnidad', 'importe', 'tamano', 'unidad'],
      properties:{texto:{type:'string'}, nombre:{type:'string'}, tipo:{type:'string'}, marca:txt, seccion:{type:'string', enum:SECCIONES},
        cantidad:{type:'number'}, precioUnidad:{type:'number'}, importe:{type:'number'}, tamano:num, unidad:{anyOf:[{type:'string', enum:['l', 'kg', 'u']}, {type:'null'}]}}}}}};

const client = pendientes.length ? new Anthropic() : null;
let leidos = 0;
for (const m of pendientes){
  if (uso.lecturas >= MAX_DIA){ console.log(`Hoy ya se han leído ${uso.lecturas} tickets (el máximo es ${MAX_DIA}): el resto, mañana.`); break; }
  const previo = compras.tickets[m.ticket];
  try {
    const foto = fs.readFileSync(m.ticket).toString('base64');
    const r = await client.beta.messages.create({
      model:MODELO, max_tokens:16000,
      betas:['server-side-fallback-2026-07-01'], fallbacks:'default',   // si el modelo rechazara la petición, la repite otro modelo
      output_config:{effort:'low', format:{type:'json_schema', schema:ESQUEMA}},
      system:SISTEMA,
      messages:[{role:'user', content:[
        {type:'image', source:{type:'base64', media_type:'image/jpeg', data:foto}},
        {type:'text', text:conocidos.length ? `Productos conocidos:\n${conocidos.map(n => '- ' + n).join('\n')}` : 'Aún no hay productos conocidos.'},
      ]}],
    });
    uso.lecturas++;
    const [pe, ps] = PRECIO[r.model] || PRECIO[MODELO] || [0, 0], u = r.usage || {};
    const entrada = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    const usd = ((u.input_tokens || 0) * pe + (u.cache_creation_input_tokens || 0) * pe * 1.25 + (u.cache_read_input_tokens || 0) * pe * 0.1 + (u.output_tokens || 0) * ps) / 1e6;
    uso.usd = Math.round(((uso.usd || 0) + usd) * 10000) / 10000;
    if (r.stop_reason === 'refusal') throw new Error('Claude no ha querido leer este ticket');
    if (r.stop_reason === 'max_tokens') throw new Error('La respuesta se ha cortado');
    const texto = r.content.filter(b => b.type === 'text').map(b => b.text).join('');
    const l = JSON.parse(texto);
    if (!l || !Array.isArray(l.productos)) throw new Error('Respuesta sin productos');
    const productos = l.productos.map(p => ({...p, porUnidad: p.tamano > 0 && p.unidad && p.precioUnidad ? r2(p.precioUnidad / p.tamano) : null}));
    const suma = r2(productos.reduce((s, p) => s + (Number(p.importe) || 0), 0));
    compras.tickets[m.ticket] = {gasto:m.id, leido:new Date().toISOString(), modelo:r.model,
      legible:l.legible, nota:l.nota, tienda:l.tienda, sucursal:l.sucursal, fecha:l.fecha, hora:l.hora, total:l.total, productos, suma,
      cuadraTicket: l.total != null && Math.abs(suma - l.total) < 0.015,
      importeGasto:m.importe, cuadraGasto: l.total != null && Math.abs(l.total - m.importe) < 0.015,
      coste:{entrada, salida:u.output_tokens || 0, usd:Math.round(usd * 10000) / 10000}};
    leidos++;
    console.log(`${previo && !previo.error ? 'Vuelto a leer (con secciones)' : 'Leído'} ${m.ticket}: ${l.tienda || '?'}, ${productos.length} productos, total ${l.total ?? '?'}; ${entrada} + ${u.output_tokens || 0} tokens, ${usd.toFixed(4)} $`);
  } catch (e){
    const msg = e instanceof Anthropic.AuthenticationError ? 'La clave de la API no es válida'
      : e instanceof Anthropic.PermissionDeniedError ? 'La clave no tiene permiso o no quedan créditos'
      : e instanceof Anthropic.RateLimitError ? 'Demasiadas peticiones; se reintentará'
      : e instanceof Anthropic.APIError ? `Error de la API (${e.status ?? '?'})` : (e?.message || String(e));
    if (previo && !previo.error){ previo.intentosSeccion = (previo.intentosSeccion || 0) + 1; console.log(`No se ha podido volver a leer ${m.ticket} (se queda lo que había): ${msg}`); }
    else { compras.tickets[m.ticket] = {gasto:m.id, error:msg, intentos:(previo?.intentos || 0) + 1, ultimoIntento:new Date().toISOString()};
      console.log(`No se ha podido leer ${m.ticket}: ${msg}`); }
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) break; // con la clave mal, no sirve de nada seguir
  }
}

/* Solo se guardan los últimos 60 días del contador de uso */
for (const d of Object.keys(compras.uso).sort().slice(0, -60)) delete compras.uso[d];
if (!compras.uso[hoy]?.lecturas) delete compras.uso[hoy];
fs.writeFileSync('compras.json', JSON.stringify(compras, null, 1) + '\n');
console.log(`Listo: ${leidos} ticket(s) leídos hoy en esta pasada.`);
