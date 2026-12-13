// Buscar venta (módulo 23, db/buscar_venta_01.sql).
//
// Pedido del dueño (2026-12-13): para un cambio de producto, escanear el
// producto que trae el cliente y ver todas las ventas donde se vendió, en vez
// de revisar el historial fecha por fecha. La búsqueda la hace el RPC
// buscar_ventas_por_producto (comprueba el permiso y la tienda en la base);
// aquí se busca el producto por su código, se piden las ventas completas y se
// marcan las líneas que ya se devolvieron en un cambio.
//
// Quién la ve: el dueño siempre; un cajero o vendedor con el permiso
// profiles.can_buscar_venta, que el dueño enciende en Usuarios.

import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingColumnError, isMissingFunctionError } from '@/lib/supabaseErrors';

export const BUSCAR_VENTA_SQL = 'db/buscar_venta_01.sql';
export const BUSCAR_VENTA_MISSING = `Buscar venta todavía no está instalado en la base de datos (falta correr ${BUSCAR_VENTA_SQL} en Supabase).`;

/** Productos que se pueden escanear a la vez (el RPC acepta hasta 10). */
export const MAX_PRODUCTOS = 10;
/** Ventas por página («Ver más»). */
export const PAGE_SIZE = 30;

export type Periodo = 'todas' | 'este_mes' | 'mes_pasado' | 'antes';
export const PERIODOS: { value: Periodo; label: string }[] = [
  { value: 'todas', label: 'Todas' },
  { value: 'este_mes', label: 'Este mes' },
  { value: 'mes_pasado', label: 'Mes pasado' },
  { value: 'antes', label: 'Antes' },
];

// ---------------------------------------------------------------------------
// Permiso
// ---------------------------------------------------------------------------

/** ¿Este perfil ve Buscar venta? El dueño siempre; cajero o vendedor con el permiso. */
export function puedeBuscarVenta(profile: {
  role?: string | null;
  is_active?: boolean | null;
  can_buscar_venta?: boolean | null;
} | null | undefined): boolean {
  if (!profile || profile.is_active === false) return false;
  if (profile.role === 'owner') return true;
  return (profile.role === 'cashier' || profile.role === 'vendedor') && !!profile.can_buscar_venta;
}

/** ¿Se le puede encender el permiso a este rol en Usuarios? */
export const rolConPermisoBuscarVenta = (role: string | null | undefined): boolean =>
  role === 'cashier' || role === 'vendedor';

/** ¿La base todavía no tiene la columna del permiso? */
export const isMissingBuscarVentaColumn = (error: { code?: string; message?: string } | null | undefined): boolean =>
  isMissingColumnError(error, 'can_buscar_venta');

// ---------------------------------------------------------------------------
// Producto escaneado
// ---------------------------------------------------------------------------

export interface ProductoBuscado {
  id: string;
  name: string;
  talla: string | null;
  color: string | null;
  sku_barcode: string;
}

/**
 * El producto de un código. Primero en mayúsculas y después tal cual (la
 * pistola a veces escribe en minúsculas), como en Traslados. No filtra por
 * activo ni por tienda dueña: un producto ya desactivado, o de la otra tienda,
 * pudo venderse aquí y hay que poder encontrar esa venta.
 */
export async function findProductByCode(
  supabase: SupabaseClient,
  code: string,
): Promise<{ product: ProductoBuscado | null; error: string | null }> {
  const raw = code.trim();
  if (!raw) return { product: null, error: null };
  const tries = [...new Set([raw.toUpperCase(), raw])];
  for (const t of tries) {
    const { data, error } = await supabase
      .from('products')
      .select('id, name, talla, color, sku_barcode')
      .eq('sku_barcode', t)
      .limit(1);
    if (error) return { product: null, error: error.message };
    if (data && data.length > 0) return { product: data[0] as ProductoBuscado, error: null };
  }
  return { product: null, error: null };
}

// ---------------------------------------------------------------------------
// Búsqueda (RPC)
// ---------------------------------------------------------------------------

export interface Coincidencia {
  sale_id: string;
  created_at: string;
  coincidencias: number;
  total: number;
}

const ERRORES: Record<string, string> = {
  NOT_AUTHORIZED: 'Tu usuario no tiene Buscar venta en esta tienda. Pídele al dueño que te lo active en Usuarios.',
  INVALID_ARGUMENTS: `Escanea entre 1 y ${MAX_PRODUCTOS} productos.`,
};

/** Mensaje para la pantalla a partir del error del RPC. */
export function buscarVentaError(error: { code?: string; message?: string } | null | undefined): string {
  if (isMissingFunctionError(error)) return BUSCAR_VENTA_MISSING;
  const msg = error?.message ?? '';
  for (const code of Object.keys(ERRORES)) {
    if (msg.includes(code)) return ERRORES[code];
  }
  return msg || 'No se pudo buscar. Intenta de nuevo.';
}

export async function searchSales(
  supabase: SupabaseClient,
  args: { storeId: string; productIds: string[]; periodo: Periodo; cliente: string; desde: number },
): Promise<{ rows: Coincidencia[]; missing: boolean; error: string | null }> {
  const { data, error } = await supabase.rpc('buscar_ventas_por_producto', {
    p_store_id: args.storeId,
    p_product_ids: args.productIds,
    p_periodo: args.periodo,
    p_cliente: args.cliente.trim() || null,
    p_limite: PAGE_SIZE,
    p_desde: args.desde,
  });
  if (error) return { rows: [], missing: isMissingFunctionError(error), error: buscarVentaError(error) };
  const rows = ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    sale_id: String(r.sale_id),
    created_at: String(r.created_at),
    coincidencias: Number(r.coincidencias) || 0,
    total: Number(r.total) || 0,
  }));
  return { rows, missing: false, error: null };
}

// ---------------------------------------------------------------------------
// Ventas completas
// ---------------------------------------------------------------------------

export interface LineaVenta {
  id: string;
  product_id: string | null;
  custom_name: string | null;
  quantity: number;
  unit_price: number;
  subtotal: number;
  products: { name: string; talla: string | null; color: string | null } | null;
}

export interface VentaCompleta {
  id: string;
  created_at: string;
  total_amount: number;
  kind: 'sale' | 'exchange';
  customer_id: string | null;
  payment_method: string | null;
  payment_method_2: string | null;
  customers: { full_name: string } | null;
  sale_items: LineaVenta[];
}

const VENTA_SELECT = `
  id, created_at, total_amount, kind, customer_id, payment_method, payment_method_2,
  customers (full_name),
  sale_items (id, product_id, custom_name, quantity, unit_price, subtotal,
              products (name, talla, color))
`;

const IN_CHUNK = 100;
function chunks<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Las ventas de esos ids, con sus líneas. Mismo orden que `ids`. */
export async function fetchSalesFull(
  supabase: SupabaseClient,
  ids: string[],
): Promise<{ sales: VentaCompleta[]; error: string | null }> {
  if (ids.length === 0) return { sales: [], error: null };
  const byId = new Map<string, VentaCompleta>();
  for (const part of chunks(ids, IN_CHUNK)) {
    const { data, error } = await supabase.from('sales').select(VENTA_SELECT).in('id', part);
    if (error) return { sales: [], error: error.message };
    for (const s of (data ?? []) as unknown as VentaCompleta[]) byId.set(s.id, s);
  }
  return { sales: ids.map((id) => byId.get(id)).filter((s): s is VentaCompleta => !!s), error: null };
}

/**
 * Unidades ya devueltas de cada línea (por su id), sumando las líneas
 * negativas de los cambios que apuntan a ella. Mismo cálculo que las marcas
 * del Historial de transacciones.
 */
export async function fetchReturned(
  supabase: SupabaseClient,
  lineIds: string[],
): Promise<Record<string, number>> {
  const returned: Record<string, number> = {};
  for (const part of chunks(lineIds, IN_CHUNK)) {
    const { data, error } = await supabase
      .from('sale_items')
      .select('source_sale_item_id, quantity')
      .in('source_sale_item_id', part);
    if (error) break;
    for (const r of data ?? []) {
      const key = r.source_sale_item_id as string;
      returned[key] = (returned[key] || 0) + Math.max(0, -Number(r.quantity));
    }
  }
  return returned;
}

// ---------------------------------------------------------------------------
// Textos
// ---------------------------------------------------------------------------

const METODO: Record<string, string> = {
  efectivo: 'Efectivo',
  zelle: 'Zelle',
  pago_movil: 'Pago móvil',
  punto_de_venta: 'Punto de venta',
  cashea: 'Cashea',
  fiado: 'Fiado',
  cambio: 'Sin diferencia',
};

/** «Pago móvil», «Efectivo + Zelle»… */
export function metodoDePago(sale: { payment_method: string | null; payment_method_2: string | null }): string {
  const a = sale.payment_method ? (METODO[sale.payment_method] ?? sale.payment_method) : '';
  const b = sale.payment_method_2 ? (METODO[sale.payment_method_2] ?? sale.payment_method_2) : '';
  return [a, b].filter(Boolean).join(' + ');
}

/** «Sáb 5 de dic» y «4:12 pm», en la hora de Caracas. */
export function fechaVenta(iso: string): { dia: string; hora: string } {
  const d = new Date(iso);
  const dia = d.toLocaleDateString('es-VE', {
    timeZone: 'America/Caracas', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
  });
  const hora = d.toLocaleTimeString('es-VE', {
    timeZone: 'America/Caracas', hour: 'numeric', minute: '2-digit', hour12: true,
  });
  return { dia: dia.charAt(0).toUpperCase() + dia.slice(1), hora };
}

export const fmtUsd = (n: number) =>
  `$${(Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
