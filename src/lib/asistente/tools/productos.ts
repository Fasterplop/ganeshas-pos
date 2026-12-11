// Herramientas que cualquiera del equipo puede usar en Gani: lo mismo que ya
// ve en Consultar precio (precio, oferta y stock) y, quien cobra, los puntos
// de un cliente por su cédula. Leen con la sesión de quien pregunta.
import { z } from 'zod';
import { defineAsistenteTool, TODOS, CAJA } from '../contexto';
import { activeStores } from '../tiendas';
import { ilikeWords } from '@/lib/search';

// Caracteres que rompen el filtro .or() de PostgREST o que la persona no
// quiso usar como comodín.
const cleanTerm = (s: string) => s.replace(/[,()%_*\\:"']/g, ' ').replace(/\s+/g, ' ').trim();

// Los nombres se guardan casi siempre en mayúsculas y sin tildes
// («BOLIGRAFO»): una letra con tilde que escriba la persona vale por
// cualquier letra en esa posición, así «bolígrafo» encuentra «BOLIGRAFO».
const accentTolerant = (pattern: string) => pattern.replace(/[áéíóúüÁÉÍÓÚÜ]/g, '_');

interface PricedRow {
  id: string;
  sku_barcode: string;
  name: string;
  talla: string | null;
  color: string | null;
  price: number;
  effective_price: number | null;
  offer_percent: number | null;
  offer_ends_at: string | null;
  owner_store_id: string | null;
}

export const buscarProductoTool = defineAsistenteTool({
  name: 'buscar_producto',
  title: 'Precio y stock de un producto',
  description:
    'Busca productos por nombre (o parte) o por código, y da precio, oferta vigente y cuántas unidades quedan en cada tienda. Úsala para cualquier pregunta de precio, oferta o «¿hay…?».',
  input: z.object({
    texto: z.string().min(2).max(80).describe('Nombre, parte del nombre, talla/color o código. Ej: "morral negro", "JUG-410275".'),
    limite: z.number().int().min(1).max(20).optional().describe('Cuántos productos como máximo. Por defecto 8.'),
  }),
  roles: TODOS,
  async run({ db }, { texto, limite }) {
    const term = cleanTerm(texto);
    if (term.length < 2) return { productos: [], aviso: 'Escribe al menos dos letras del nombre o el código.' };
    const max = limite ?? 8;
    const pattern = accentTolerant(ilikeWords(term));

    const { data, error } = await db
      .from('v_products_priced')
      .select('id, sku_barcode, name, talla, color, price, effective_price, offer_percent, offer_ends_at, owner_store_id')
      .eq('is_active', true)
      .or(`name.ilike.${pattern},sku_barcode.ilike.${pattern}`)
      .order('name')
      .limit(max + 1);
    if (error) throw new Error(`productos: ${error.message}`);

    const rows = (data ?? []) as PricedRow[];
    const shown = rows.slice(0, max);
    const stores = await activeStores(db);
    const storeName = new Map(stores.map((s) => [s.id, s.name]));

    const stockBy = new Map<string, Record<string, number>>();
    if (shown.length) {
      const { data: stock, error: stockError } = await db
        .from('store_stock')
        .select('product_id, store_id, stock')
        .in('product_id', shown.map((r) => r.id));
      if (stockError) throw new Error(`stock: ${stockError.message}`);
      for (const s of (stock ?? []) as { product_id: string; store_id: string; stock: number | null }[]) {
        const name = storeName.get(s.store_id);
        if (!name) continue;
        const m = stockBy.get(s.product_id) ?? {};
        m[name] = Math.max(0, Number(s.stock) || 0);
        stockBy.set(s.product_id, m);
      }
    }

    return {
      productos: shown.map((r) => {
        const hasOffer = r.offer_percent != null && r.effective_price != null && Number(r.effective_price) < Number(r.price);
        return {
          nombre: r.name.replace(/\s+/g, ' ').trim(),
          codigo: r.sku_barcode,
          talla: r.talla,
          color: r.color,
          precio_usd: Number(r.price),
          precio_con_oferta_usd: hasOffer ? Number(r.effective_price) : null,
          oferta: hasOffer
            ? `${Number(r.offer_percent)}% de descuento${r.offer_ends_at ? ` hasta el ${r.offer_ends_at}` : ''}`
            : null,
          es_de: r.owner_store_id ? storeName.get(r.owner_store_id) ?? null : null,
          quedan: stockBy.get(r.id) ?? {},
        };
      }),
      hay_mas: rows.length > max,
    };
  },
});

// ---------------------------------------------------------------------------
const PREFIJOS = ['V-', 'E-', 'J-', 'G-', 'P-'];

export const puntosClienteTool = defineAsistenteTool({
  name: 'puntos_cliente',
  title: 'Puntos de un cliente',
  description:
    'Puntos acumulados de un cliente, sumando las dos tiendas, buscándolo por su cédula o RIF exacto. No sirve para buscar clientes por nombre ni para dar teléfonos.',
  input: z.object({
    cedula: z.string().min(4).max(20).describe('Cédula o RIF, con o sin letra. Ej: "V-12345678" o "12345678".'),
  }),
  roles: CAJA,
  async run({ db }, { cedula }) {
    const raw = cedula.toUpperCase().replace(/[.\s]/g, '');
    const m = /^([VEJGP])-?(\d+)$/.exec(raw);
    const candidates = m ? [`${m[1]}-${m[2]}`] : /^\d+$/.test(raw) ? PREFIJOS.map((p) => p + raw) : [raw];

    for (const doc of candidates) {
      const { data, error } = await db.rpc('get_global_points', { p_document_id: doc });
      if (error) throw new Error(`puntos: ${error.message}`);
      if (data) {
        const info = data as { full_name?: string; points?: number };
        return { encontrado: true, cedula: doc, nombre: info.full_name ?? null, puntos: Number(info.points) || 0 };
      }
    }
    return { encontrado: false, buscado: candidates };
  },
});
