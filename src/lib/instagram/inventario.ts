// Lo único que el asistente de Instagram puede ver del POS: precio, oferta y
// unidades de los productos activos.
//
// Usa la clave de servicio (el asistente no tiene sesión), que se salta la
// RLS: por eso las tablas y las columnas están escritas aquí, una por una, y
// nada de lo que llega en la petición elige qué se lee. Solo hay SELECT.
// No añadir ventas, clientes ni Finanzas a este archivo.
import { createAdminClient } from '@/lib/supabase/admin';
import { activeStores } from '@/lib/asistente/tiendas';
import { accentTolerant, cleanTerm, ilikeWords } from '@/lib/search';

/** Productos por página. Sin `limite` siguen saliendo 20. */
export const LIMITE_MAXIMO = 100;
export const LIMITE_POR_DEFECTO = 20;

export interface Busqueda {
  texto: string;
  talla?: string;
  color?: string;
  limite: number;
  /** Cuántos resultados saltar: 0 la primera página, 100 la segunda… */
  offset: number;
}

export interface ProductoInstagram {
  nombre: string;
  codigo: string;
  talla: string | null;
  color: string | null;
  precio_usd: number | null;
  /** null = sin oferta vigente. */
  precio_oferta_usd: number | null;
  /** Una entrada por tienda activa. cantidad null = esa tienda no lo registra. */
  disponible: { tienda: string; cantidad: number | null }[];
  /** Tienda dueña del producto. */
  tienda: string | null;
}

interface Fila {
  id: string;
  sku_barcode: string;
  name: string;
  talla: string | null;
  color: string | null;
  price: number | null;
  effective_price: number | null;
  owner_store_id: string | null;
}

const texto = (s: string | null) => s?.replace(/\s+/g, ' ').trim() || null;

// La talla se compara entera, sin mirar mayúsculas ni espacios: «L» no es «XL»
// y «6» no es «6.5». En un rango vale cada extremo («39» encuentra «39/40»), y
// XXL y 2XL son la misma: en el inventario están escritas de las dos formas.
function patronTalla(talla: string): string {
  const xl = /^(?:([2-9])X|(X{2,9}))L$/i.exec(talla);
  const n = xl && Number(xl[1] ?? xl[2].length);
  const valor = n
    ? `(${n}XL|X{${n}}L)`
    : talla
        .split(/\s+/)
        .map((p) => p.replace(/[^\p{L}\p{N}]/gu, '\\$&'))
        .join('\\s+');
  return `(^|/)\\s*${valor}\\s*(/|$)`;
}

// El color basta con que aparezca («azul» encuentra «AZUL MARINO»), en
// masculino o femenino: el cliente pide «la roja» y en el POS dice «ROJO».
const patronColor = (color: string) =>
  accentTolerant(ilikeWords(cleanTerm(color).replace(/(\p{L}{2})[oa]s?(?!\p{L})/giu, '$1_')));

export async function buscarInventario(
  busqueda: Busqueda,
): Promise<{ productos: ProductoInstagram[]; hay_mas: boolean }> {
  const db = createAdminClient();
  const patron = accentTolerant(ilikeWords(cleanTerm(busqueda.texto)));

  // La vista trae el precio con oferta ya calculado: es el que cobra la caja.
  let consulta = db
    .from('v_products_priced')
    .select('id, sku_barcode, name, talla, color, price, effective_price, owner_store_id')
    .eq('is_active', true)
    .or(`name.ilike.${patron},sku_barcode.ilike.${patron}`);
  if (busqueda.talla) consulta = consulta.filter('talla', 'imatch', patronTalla(busqueda.talla));
  if (busqueda.color) consulta = consulta.ilike('color', patronColor(busqueda.color));

  // El código es único en la base: con él, el orden es siempre el mismo y las
  // páginas no se repiten. Se pide uno de más para saber si hay otra página.
  const [productos, tiendas] = await Promise.all([
    consulta
      .order('name')
      .order('sku_barcode')
      .range(busqueda.offset, busqueda.offset + busqueda.limite),
    activeStores(db),
  ]);
  if (productos.error) throw new Error(`productos: ${productos.error.message}`);

  const encontradas = (productos.data ?? []) as Fila[];
  const filas = encontradas.slice(0, busqueda.limite);
  if (!filas.length) return { productos: [], hay_mas: false };

  const stock = await db
    .from('store_stock')
    .select('product_id, store_id, stock')
    .in('product_id', filas.map((f) => f.id));
  if (stock.error) throw new Error(`stock: ${stock.error.message}`);
  const unidades = new Map(
    (stock.data as { product_id: string; store_id: string; stock: number | null }[]).map((s) => [
      `${s.product_id}/${s.store_id}`,
      s.stock,
    ]),
  );

  return {
    productos: filas.map((f) => {
      const enOferta = f.price != null && f.effective_price != null && f.effective_price < f.price;
      return {
        nombre: texto(f.name) ?? f.name,
        codigo: f.sku_barcode,
        talla: texto(f.talla),
        color: texto(f.color),
        precio_usd: f.price,
        precio_oferta_usd: enOferta ? f.effective_price : null,
        disponible: tiendas.map((t) => {
          const n = unidades.get(`${f.id}/${t.id}`) ?? null;
          // Un conteo negativo (se vendió más de lo registrado) es «no queda».
          return { tienda: t.name, cantidad: n === null ? null : Math.max(0, n) };
        }),
        tienda: tiendas.find((t) => t.id === f.owner_store_id)?.name ?? null,
      };
    }),
    hay_mas: encontradas.length > busqueda.limite,
  };
}
