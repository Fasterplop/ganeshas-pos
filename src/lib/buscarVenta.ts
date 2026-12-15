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
  products: { name: string; talla: string | null; color: string | null; sku_barcode?: string | null } | null;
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
  // El desglose (pedido del dueño, 2026-12-14). Opcionales: si la consulta
  // completa falla, la tarjeta sale como antes, sin desglose.
  profiles?: { full_name: string | null } | null;
  bcv_rate?: number | null;
  payment_ref?: string | null;
  payment_amount_1?: number | null;
  payment_amount_2?: number | null;
  redemption_discount_usd?: number | null;
  redemption_points?: number | null;
  punto_de_venta_surcharge_usd?: number | null;
  cashea_initial_usd?: number | null;
  cashea_initial_method?: string | null;
  cashea_initial_method_2?: string | null;
  cashea_initial_amount_2?: number | null;
  exchange_of_sale_id?: string | null;
  fiado_paid_at?: string | null;
}

// Lo mismo que muestra el Historial de transacciones: quién atendió, tasa,
// referencia, pago dividido, canje, recargo, inicial de Cashea y fiado.
const VENTA_SELECT = `
  id, created_at, total_amount, kind, customer_id, payment_method, payment_method_2,
  bcv_rate, payment_ref, payment_amount_1, payment_amount_2,
  redemption_discount_usd, redemption_points, punto_de_venta_surcharge_usd,
  cashea_initial_usd, cashea_initial_method, cashea_initial_method_2, cashea_initial_amount_2,
  exchange_of_sale_id, fiado_paid_at,
  customers (full_name),
  profiles (full_name),
  sale_items (id, product_id, custom_name, quantity, unit_price, subtotal,
              products (name, talla, color, sku_barcode))
`;

// La de antes del desglose: si la completa falla (una columna que falta, o
// la relación con profiles), la pantalla sigue sirviendo para el cambio.
const VENTA_SELECT_BASICA = `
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

/**
 * Las ventas de esos ids, con sus líneas y su desglose. Mismo orden que `ids`.
 * `detalle` es false si hubo que usar la consulta básica (sin desglose).
 */
export async function fetchSalesFull(
  supabase: SupabaseClient,
  ids: string[],
): Promise<{ sales: VentaCompleta[]; detalle: boolean; error: string | null }> {
  if (ids.length === 0) return { sales: [], detalle: true, error: null };
  const byId = new Map<string, VentaCompleta>();
  let select = VENTA_SELECT;
  for (const part of chunks(ids, IN_CHUNK)) {
    let { data, error } = await supabase.from('sales').select(select).in('id', part);
    if (error && select === VENTA_SELECT) {
      console.warn('[buscar-venta] sin desglose, se usa la consulta básica:', error.message);
      select = VENTA_SELECT_BASICA;
      ({ data, error } = await supabase.from('sales').select(select).in('id', part));
    }
    if (error) return { sales: [], detalle: false, error: error.message };
    for (const s of (data ?? []) as unknown as VentaCompleta[]) byId.set(s.id, s);
  }
  return {
    sales: ids.map((id) => byId.get(id)).filter((s): s is VentaCompleta => !!s),
    detalle: select === VENTA_SELECT,
    error: null,
  };
}

/** Método de pago de las ventas fiadas (db/fiado_01_enum.sql). */
export const FIADO = 'fiado';

/**
 * Lo abonado a cada venta fiada que todavía no está pagada, para decir «debe
 * $X», como el historial. Si no se puede leer, queda vacío y la tarjeta dice
 * solo «pendiente».
 */
export async function fetchFiadoAbonado(
  supabase: SupabaseClient,
  ventas: VentaCompleta[],
): Promise<Record<string, number>> {
  const ids = ventas.filter((v) => v.payment_method === FIADO && !v.fiado_paid_at).map((v) => v.id);
  const abonado: Record<string, number> = {};
  for (const part of chunks(ids, IN_CHUNK)) {
    const { data, error } = await supabase.from('fiado_payments').select('sale_id, amount_usd').in('sale_id', part);
    if (error) {
      console.warn('[buscar-venta] no se pudieron leer los abonos:', error.message);
      return {};
    }
    for (const p of data ?? []) {
      const key = p.sale_id as string;
      abonado[key] = (abonado[key] || 0) + (Number(p.amount_usd) || 0);
    }
  }
  return abonado;
}

/** Fecha de la venta original de cada cambio (id de la venta → created_at). */
export async function fetchFechasOrigen(
  supabase: SupabaseClient,
  ventas: VentaCompleta[],
): Promise<Record<string, string>> {
  const ids = [...new Set(ventas.map((v) => v.exchange_of_sale_id).filter((id): id is string => !!id))];
  const fechas: Record<string, string> = {};
  for (const part of chunks(ids, IN_CHUNK)) {
    const { data, error } = await supabase.from('sales').select('id, created_at').in('id', part);
    if (error) return fechas;
    for (const s of data ?? []) fechas[s.id as string] = s.created_at as string;
  }
  return fechas;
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

/** «Pago móvil», «Punto de venta»… */
export const nombreMetodo = (m: string | null | undefined): string => (m ? (METODO[m] ?? m.replace(/_/g, ' ')) : '');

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
