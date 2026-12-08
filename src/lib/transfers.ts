// Transferencias de stock entre las dos tiendas.
//
// Transferir es mover UNIDADES entre las dos filas de `store_stock` que cada
// producto ya tiene (una por tienda). El producto NO cambia de tienda dueña:
// conserva su `owner_store_id`, su código, su etiqueta y sus ofertas.
//
// REGLA DE VISIBILIDAD que sale de acá: la caja de una tienda vende lo propio
// (`owner_store_id` = tienda activa) O lo que tenga unidades traídas (stock > 0
// en la fila de esa tienda). Nada de la otra tienda se vende sin traerlo
// primero: vender un producto ajeno sin transferirlo descuenta una fila que
// ninguna pantalla muestra (el descuadre que motivó el filtro por tienda).
//
// Todo movimiento va por el RPC `transfer_stock` (db/transfer_01_…sql): son dos
// filas de dos tiendas y el cajero solo puede escribir la suya, así que desde
// el navegador no se puede hacer bien. El RPC revalida rol y tienda, mueve por
// delta con las filas bloqueadas y deja el registro en `stock_transfers`.
//
// PASAR un producto a la otra tienda (`move_product_to_store`,
// db/transfer_02_…sql) es otra cosa: cambia la tienda dueña y se lleva todas
// sus unidades. Es lo que se usa cuando el producto se muda para quedarse.

import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingFunctionError } from '@/lib/exchange';
import { isMissingColumnError, isMissingTableError } from '@/lib/supabaseErrors';

export interface StoreLite {
  id: string;
  name: string;
  is_active?: boolean | null;
}

/** Lo que la ventana de transferencia necesita saber del producto. */
export interface TransferProduct {
  id: string;
  name: string;
  sku_barcode?: string | null;
  talla?: string | null;
  color?: string | null;
  owner_store_id: string | null;
  /** Precio a cobrar; solo se muestra, no entra en ningún cálculo. */
  price?: number | null;
}

export type TransferSource = 'pos' | 'inventory' | 'ajuste';

/** Lo que devuelve `transfer_stock`. */
export interface TransferResult {
  transfer_id: string;
  product_id: string;
  from_store_id: string;
  to_store_id: string;
  quantity: number;
  from_stock: number;
  to_stock: number;
  /** true si era un reintento y se devolvió el movimiento ya hecho. */
  replayed: boolean;
}

/** Lo que devuelve `move_product_to_store`. */
export interface MoveResult {
  product_id: string;
  from_store_id: string;
  to_store_id: string;
  /** Todos los productos que cambiaron de tienda (varios si se mudó el modelo). */
  product_ids: string[];
  /** Unidades que pasaron de la tienda vieja a la nueva, sumando todos. */
  units: number;
  /** Cómo quedó cada tienda, del producto que se tocó. */
  from_stock: number;
  to_stock: number;
  group_name: string | null;
  /** Se mudó el modelo con todas sus variantes activas. */
  group_moved: boolean;
  /** Era una variante y salió de su modelo. */
  detached: boolean;
  /** true si era un reintento y se devolvió el movimiento ya hecho. */
  replayed: boolean;
}

export interface TransferHistoryRow {
  id: string;
  created_at: string;
  quantity: number;
  source: TransferSource;
  note: string | null;
  from_store_id: string;
  to_store_id: string;
  /** El producto pasó a ser de la tienda destino (false si el SQL 02 no está). */
  changes_owner: boolean;
  products: { name: string; sku_barcode: string; talla: string | null; color: string | null } | null;
  profiles: { full_name: string } | null;
}

export const TRANSFER_MIGRATION_MISSING =
  'Las transferencias todavía no están instaladas en la base de datos (falta correr db/transfer_01_stock_transfers.sql en Supabase).';

export const MOVE_MIGRATION_MISSING =
  'Pasar un producto a la otra tienda todavía no está instalado en la base de datos (falta correr db/transfer_02_move_product.sql en Supabase).';

// Mensajes para los códigos que lanza transfer_stock (RAISE EXCEPTION 'CODIGO').
// NOT_AUTHORIZED_STORE contiene a NOT_AUTHORIZED: el orden del objeto importa
// y por eso el específico va primero.
export const TRANSFER_ERRORS: Record<string, string> = {
  NOT_AUTHORIZED_STORE: 'Solo puedes transferir desde o hacia tu propia tienda.',
  NOT_AUTHORIZED: 'No tienes permiso para transferir productos.',
  INSUFFICIENT_STOCK: 'No hay suficientes unidades en la tienda de origen para esa cantidad.',
  INVALID_QUANTITY: 'La cantidad no es válida.',
  SAME_STORE: 'La tienda de origen y la de destino son la misma.',
  STORE_NOT_AVAILABLE: 'Una de las dos tiendas no está activa.',
  PRODUCT_INACTIVE: 'Este producto está eliminado del inventario: no se puede transferir.',
  PRODUCT_NOT_FOUND: 'El producto ya no existe. Refresca e intenta de nuevo.',
  INVALID_SOURCE: 'No se pudo registrar la transferencia (origen desconocido).',
  INVALID_ARGUMENTS: 'Faltan datos para hacer la transferencia.',
  // Solo de move_product_to_store.
  ALREADY_OWNER: 'Este producto ya es de esa tienda. Refresca el inventario.',
  NO_OWNER_STORE: 'Este producto no tiene tienda dueña: no se puede pasar.',
  OWNER_STOCK_NEGATIVE: 'La tienda tiene este producto (o una de sus variantes) en negativo. Corrige el conteo antes de pasarlo a la otra tienda.',
};

/** Traduce el error del RPC a un mensaje para el cajero. */
export function transferErrorMessage(
  error: { message?: string; code?: string } | null | undefined,
  fallback = 'No se pudo hacer la transferencia.',
): string {
  const msg = error?.message ?? '';
  for (const code of Object.keys(TRANSFER_ERRORS)) {
    if (msg.includes(code)) return TRANSFER_ERRORS[code];
  }
  if (isMissingFunctionError(error)) return TRANSFER_MIGRATION_MISSING;
  return msg || fallback;
}

/** ¿El producto es de otra tienda que la indicada? */
export function isForeign(ownerStoreId: string | null | undefined, storeId: string | null | undefined): boolean {
  return !!ownerStoreId && !!storeId && ownerStoreId !== storeId;
}

/**
 * La otra tienda. Devuelve null si no hay EXACTAMENTE una más activa: la
 * función está pensada para dos sucursales y con otra cantidad no sabría a
 * cuál transferir.
 */
export function otherStore<T extends StoreLite>(stores: T[], storeId: string | null | undefined): T | null {
  if (!storeId) return null;
  const others = stores.filter(s => s.id !== storeId && s.is_active !== false);
  return others.length === 1 ? others[0] : null;
}

// ¿Está aplicado el SQL de transferencias?
//
// Las migraciones se aplican A MANO en Supabase, así que el front puede estar
// desplegado antes que el SQL. Mientras no lo esté, la caja y el inventario se
// comportan exactamente como antes (sin botón, y un código de la otra tienda
// sigue siendo "no encontrado"). Es una variable de módulo a propósito, igual
// que en pricedProducts.ts: lo que descubre una pantalla sirve a las demás.
// Solo se guarda una respuesta definitiva; un fallo de red se vuelve a probar.
// (Después de aplicar el SQL hay que recargar la página para que se entere.)
let available: boolean | null = null;

export async function checkTransfersAvailable(supabase: SupabaseClient): Promise<boolean> {
  if (available !== null) return available;
  const { error } = await supabase.from('stock_transfers').select('id').limit(1);
  if (!error) {
    available = true;
    return true;
  }
  if (isMissingTableError(error)) {
    available = false;
  }
  return false;
}

/** Tiendas, para nombrar la tienda dueña de un producto ajeno. */
export async function fetchStores(supabase: SupabaseClient): Promise<StoreLite[]> {
  const { data } = await supabase.from('stores').select('id, name, is_active').order('name');
  return (data ?? []) as StoreLite[];
}

/** Stock de un producto en una tienda. null si no se pudo leer. */
export async function localStockOf(
  supabase: SupabaseClient,
  productId: string,
  storeId: string,
): Promise<number | null> {
  const { data, error } = await supabase
    .from('store_stock')
    .select('stock')
    .eq('product_id', productId)
    .eq('store_id', storeId)
    .maybeSingle();
  if (error) return null;
  return Number(data?.stock) || 0;
}

/** Stock de un producto en cada tienda: { [store_id]: stock }. null si falló. */
export async function stockByStore(
  supabase: SupabaseClient,
  productId: string,
): Promise<Record<string, number> | null> {
  const { data, error } = await supabase
    .from('store_stock')
    .select('store_id, stock')
    .eq('product_id', productId);
  if (error) return null;
  const map: Record<string, number> = {};
  for (const row of data ?? []) map[row.store_id as string] = Number(row.stock) || 0;
  return map;
}

export async function transferStock(
  supabase: SupabaseClient,
  args: {
    productId: string;
    fromStoreId: string;
    toStoreId: string;
    quantity: number;
    source: TransferSource;
    note?: string | null;
    /** Solo tiene efecto sobre la fila de la tienda dueña (ver el SQL). */
    allowNegative?: boolean;
    /** Mismo id en un reintento = no se mueve dos veces. */
    requestId?: string | null;
  },
): Promise<{ result: TransferResult | null; error: string | null }> {
  const { data, error } = await supabase.rpc('transfer_stock', {
    p_product_id: args.productId,
    p_from_store_id: args.fromStoreId,
    p_to_store_id: args.toStoreId,
    p_quantity: args.quantity,
    p_note: args.note?.trim() ? args.note.trim() : null,
    p_source: args.source,
    p_allow_negative: !!args.allowNegative,
    p_request_id: args.requestId ?? null,
  });

  if (error) {
    if (isMissingFunctionError(error)) available = false;
    return { result: null, error: transferErrorMessage(error) };
  }

  const r = (data ?? {}) as Record<string, unknown>;
  return {
    result: {
      transfer_id: String(r.transfer_id ?? ''),
      product_id: String(r.product_id ?? args.productId),
      from_store_id: String(r.from_store_id ?? args.fromStoreId),
      to_store_id: String(r.to_store_id ?? args.toStoreId),
      quantity: Number(r.quantity) || args.quantity,
      from_stock: Number(r.from_stock) || 0,
      to_stock: Number(r.to_stock) || 0,
      replayed: !!r.replayed,
    },
    error: null,
  };
}

/**
 * Pasar el producto a otra tienda: cambia la tienda dueña y se lleva todas
 * sus unidades. Si es una variante, `wholeGroup` muda el modelo entero; si no,
 * sale del modelo (salvo que sea la última variante: ahí se muda el modelo
 * igual). Las reglas viven en el SQL; ver db/transfer_02_move_product.sql.
 */
export async function moveProductToStore(
  supabase: SupabaseClient,
  args: {
    productId: string;
    toStoreId: string;
    wholeGroup?: boolean;
    note?: string | null;
    /** Mismo id en un reintento = no se muda dos veces. */
    requestId?: string | null;
  },
): Promise<{ result: MoveResult | null; error: string | null }> {
  const { data, error } = await supabase.rpc('move_product_to_store', {
    p_product_id: args.productId,
    p_to_store_id: args.toStoreId,
    p_whole_group: !!args.wholeGroup,
    p_note: args.note?.trim() ? args.note.trim() : null,
    p_request_id: args.requestId ?? null,
  });

  if (error) {
    if (isMissingFunctionError(error)) return { result: null, error: MOVE_MIGRATION_MISSING };
    return { result: null, error: transferErrorMessage(error, 'No se pudo pasar el producto a la otra tienda.') };
  }

  const r = (data ?? {}) as Record<string, unknown>;
  return {
    result: {
      product_id: String(r.product_id ?? args.productId),
      from_store_id: String(r.from_store_id ?? ''),
      to_store_id: String(r.to_store_id ?? args.toStoreId),
      product_ids: Array.isArray(r.product_ids) ? r.product_ids.map(String) : [args.productId],
      units: Number(r.units) || 0,
      from_stock: Number(r.from_stock) || 0,
      to_stock: Number(r.to_stock) || 0,
      group_name: r.group_name ? String(r.group_name) : null,
      group_moved: !!r.group_moved,
      detached: !!r.detached,
      replayed: !!r.replayed,
    },
    error: null,
  };
}

const PAGE = 1000; // tope duro de PostgREST por respuesta

/**
 * De los productos de UNA tienda, cuántas unidades están en la otra:
 * { [product_id]: unidades }. Positivo = transferidas y sin vender; negativo =
 * se vendió allá sin transferirlo. Es el aviso «N en {otra tienda}» que el
 * inventario pinta junto al stock.
 *
 * Va en una consulta aparte y NUNCA se mezcla con la lista de productos del
 * inventario, que alimenta totales, Excel y el ajuste masivo de precios.
 * No lanza: si algo falla devuelve vacío y el inventario se ve como siempre.
 */
export async function fetchAwayStock(
  supabase: SupabaseClient,
  storeId: string,
): Promise<Record<string, number>> {
  const awayByProduct: Record<string, number> = {};

  try {
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('store_stock')
        .select('product_id, stock, products!inner(owner_store_id, is_active)')
        .neq('store_id', storeId)
        .neq('stock', 0)
        .eq('products.owner_store_id', storeId)
        .eq('products.is_active', true)
        .order('product_id')
        .range(from, from + PAGE - 1);
      if (error) break;
      for (const row of data ?? []) {
        const id = row.product_id as string;
        awayByProduct[id] = (awayByProduct[id] ?? 0) + (Number(row.stock) || 0);
      }
      if ((data ?? []).length < PAGE) break;
    }
  } catch {
    // Sin conexión o respuesta rara: el inventario sigue sin estos datos.
  }

  return awayByProduct;
}

/**
 * Ids de los productos de la otra tienda que tienen unidades ACÁ, con su
 * stock. Es lo que la caja puede vender además de lo propio.
 */
export async function fetchForeignSellable(
  supabase: SupabaseClient,
  storeId: string,
): Promise<Record<string, number>> {
  const map: Record<string, number> = {};
  const { data, error } = await supabase
    .from('store_stock')
    .select('product_id, stock, products!inner(owner_store_id, is_active)')
    .eq('store_id', storeId)
    .gt('stock', 0)
    .neq('products.owner_store_id', storeId)
    .eq('products.is_active', true)
    .limit(200);
  if (error) return map;
  for (const row of data ?? []) map[row.product_id as string] = Number(row.stock) || 0;
  return map;
}

/** Un producto de la otra tienda con unidades en esta, para el inventario. */
export interface ForeignHereRow {
  id: string;
  sku_barcode: string;
  name: string;
  category: string;
  price: number;
  owner_store_id: string;
  talla: string | null;
  color: string | null;
  /** Su modelo, que es de la tienda dueña: el inventario la muestra dentro de él. */
  parent_group_id: string | null;
  /**
   * Unidades en ESTA tienda: > 0 en `fetchForeignHere`; 0 (o menos) en
   * `fetchForeignSoldOutHere`, que es la constancia de lo que se vendió aquí.
   */
  stock: number;
}

/**
 * Lo que esta tienda tiene de la otra (stock > 0 en su fila), con los datos
 * del producto. El inventario lo muestra en su tabla, marcado con la tienda
 * dueña. Va aparte de la lista de productos propios a propósito: esa alimenta
 * el ajuste masivo de precios y la eliminación masiva, que son de la dueña.
 * No lanza: si algo falla devuelve vacío y el inventario se ve como siempre.
 */
export async function fetchForeignHere(
  supabase: SupabaseClient,
  storeId: string,
): Promise<ForeignHereRow[]> {
  const rows: ForeignHereRow[] = [];
  try {
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('products')
        .select('id, sku_barcode, name, category, price, owner_store_id, talla, color, parent_group_id, store_stock!inner(stock, store_id)')
        .eq('is_active', true)
        .neq('owner_store_id', storeId)
        .eq('store_stock.store_id', storeId)
        .gt('store_stock.stock', 0)
        .order('name')
        .order('id')
        .range(from, from + PAGE - 1);
      if (error) break;
      for (const raw of data ?? []) {
        const r = raw as unknown as Omit<ForeignHereRow, 'stock'> & { store_stock?: { stock: number }[] };
        if (!r.owner_store_id) continue;
        rows.push({
          id: r.id,
          sku_barcode: r.sku_barcode ?? '',
          name: r.name ?? '',
          category: r.category ?? '',
          price: Number(r.price) || 0,
          owner_store_id: r.owner_store_id,
          talla: r.talla ?? null,
          color: r.color ?? null,
          parent_group_id: r.parent_group_id ?? null,
          stock: Number(r.store_stock?.[0]?.stock) || 0,
        });
      }
      if ((data ?? []).length < PAGE) break;
    }
  } catch {
    // Sin conexión o respuesta rara: el inventario sigue sin estas filas.
  }
  return rows;
}

const ID_CHUNK = 100; // ids por `.in(...)`, para no hacer URLs larguísimas

/**
 * Lo de la otra tienda que LLEGÓ a esta (por un traslado no deshecho o por una
 * transferencia), SE VENDIÓ aquí después de llegar y hoy ya no tiene unidades
 * aquí. `fetchForeignHere` solo trae lo que tiene stock > 0, así que al vender
 * la última pieza desaparecía del inventario sin dejar rastro. El dueño lo pidió
 * el 2026-11-04 (una media de Juguetes enviada a Ropa y vendida allí): que
 * quede en 0, como un agotado propio, «para tener constancia».
 *
 * Lo que llegó y se devolvió sin venderse NO sale: sería ruido. Deja de salir
 * cuando vuelven a llegar unidades (lo trae `fetchForeignHere`), cuando el
 * producto pasa a ser de esta tienda o cuando su tienda lo elimina.
 * No lanza: si algo falla devuelve vacío y el inventario se ve como antes.
 */
export async function fetchForeignSoldOutHere(
  supabase: SupabaseClient,
  storeId: string,
): Promise<ForeignHereRow[]> {
  try {
    // 1) Qué llegó aquí y desde cuándo (la primera llegada de cada producto).
    const firstArrival = new Map<string, number>(); // id -> ms
    const note = (productId: string | null | undefined, at: string | null | undefined) => {
      const t = at ? Date.parse(at) : NaN;
      if (!productId || Number.isNaN(t)) return;
      const prev = firstArrival.get(productId);
      if (prev === undefined || t < prev) firstArrival.set(productId, t);
    };

    // Traslados (db/traslados_01). El stock se mueve al enviar, así que cuenta
    // también el pendiente; no el deshecho ni la línea que no llegó entera.
    // Sin esa migración la consulta falla y se sigue solo con transferencias.
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('store_shipment_items')
        .select('target_product_id, quantity, missing, store_shipments!inner(to_store_id, status, created_at)')
        .eq('store_shipments.to_store_id', storeId)
        .neq('store_shipments.status', 'deshecho')
        .order('id')
        .range(from, from + PAGE - 1);
      if (error) break;
      for (const raw of data ?? []) {
        const r = raw as unknown as {
          target_product_id: string | null;
          quantity: number;
          missing: number | null;
          store_shipments: { created_at: string } | { created_at: string }[] | null;
        };
        if ((Number(r.quantity) || 0) - (Number(r.missing) || 0) <= 0) continue;
        const ship = Array.isArray(r.store_shipments) ? r.store_shipments[0] : r.store_shipments;
        note(r.target_product_id, ship?.created_at);
      }
      if ((data ?? []).length < PAGE) break;
    }

    // Transferencias (la caja al «Traer y agregar» y el ⇄ viejo del inventario).
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('stock_transfers')
        .select('product_id, created_at')
        .eq('to_store_id', storeId)
        .gt('quantity', 0)
        .order('id')
        .range(from, from + PAGE - 1);
      if (error) break;
      for (const r of (data ?? []) as { product_id: string | null; created_at: string | null }[]) note(r.product_id, r.created_at);
      if ((data ?? []).length < PAGE) break;
    }
    if (firstArrival.size === 0) return [];

    // 2) De eso, lo que sigue activo, es de la otra tienda y aquí está en 0 o menos.
    const ids = [...firstArrival.keys()];
    const candidates: ForeignHereRow[] = [];
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      const { data, error } = await supabase
        .from('products')
        .select('id, sku_barcode, name, category, price, owner_store_id, talla, color, parent_group_id, store_stock!inner(stock, store_id)')
        .in('id', ids.slice(i, i + ID_CHUNK))
        .eq('is_active', true)
        .neq('owner_store_id', storeId)
        .eq('store_stock.store_id', storeId)
        .lte('store_stock.stock', 0);
      if (error) return [];
      for (const raw of data ?? []) {
        const r = raw as unknown as Omit<ForeignHereRow, 'stock'> & { store_stock?: { stock: number }[] };
        if (!r.owner_store_id) continue;
        candidates.push({
          id: r.id,
          sku_barcode: r.sku_barcode ?? '',
          name: r.name ?? '',
          category: r.category ?? '',
          price: Number(r.price) || 0,
          owner_store_id: r.owner_store_id,
          talla: r.talla ?? null,
          color: r.color ?? null,
          parent_group_id: r.parent_group_id ?? null,
          stock: Number(r.store_stock?.[0]?.stock) || 0,
        });
      }
    }
    if (candidates.length === 0) return [];

    // 3) Y de eso, lo que se vendió AQUÍ después de su primera llegada.
    const soldHere = new Set<string>();
    const candIds = candidates.map(c => c.id);
    for (let i = 0; i < candIds.length; i += ID_CHUNK) {
      const { data, error } = await supabase
        .from('sale_items')
        .select('product_id, sales!inner(store_id, created_at)')
        .in('product_id', candIds.slice(i, i + ID_CHUNK))
        .eq('sales.store_id', storeId)
        .gt('quantity', 0);
      if (error) return [];
      for (const raw of data ?? []) {
        const r = raw as unknown as {
          product_id: string | null;
          sales: { created_at: string } | { created_at: string }[] | null;
        };
        const sale = Array.isArray(r.sales) ? r.sales[0] : r.sales;
        const arrived = r.product_id ? firstArrival.get(r.product_id) : undefined;
        if (r.product_id && arrived !== undefined && sale?.created_at && Date.parse(sale.created_at) >= arrived) soldHere.add(r.product_id);
      }
    }

    return candidates
      .filter(c => soldHere.has(c.id))
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  } catch {
    return [];
  }
}

/** Últimos movimientos, del más reciente al más antiguo. */
export async function fetchTransferHistory(
  supabase: SupabaseClient,
  limit = 100,
): Promise<{ rows: TransferHistoryRow[]; error: string | null }> {
  const query = (extra: string) => supabase
    .from('stock_transfers')
    .select(`
      id, created_at, quantity, source, note, from_store_id, to_store_id${extra},
      products (name, sku_barcode, talla, color),
      profiles (full_name)
    `)
    .order('created_at', { ascending: false })
    .limit(limit);

  // changes_owner llega con db/transfer_02; sin él, el historial se ve como antes.
  let { data, error } = await query(', changes_owner');
  if (error && isMissingColumnError(error, 'changes_owner')) {
    ({ data, error } = await query(''));
  }

  if (error) {
    return {
      rows: [],
      error: isMissingTableError(error) ? TRANSFER_MIGRATION_MISSING : (error.message || 'No se pudo cargar el historial.'),
    };
  }
  const rows = (data ?? []) as unknown as TransferHistoryRow[];
  return { rows: rows.map(r => ({ ...r, changes_owner: !!r.changes_owner })), error: null };
}

/** Texto corto de "desde dónde se hizo" para el historial. */
export const TRANSFER_SOURCE_LABEL: Record<TransferSource, string> = {
  pos: 'Caja',
  inventory: 'Inventario',
  ajuste: 'Ajuste',
};
