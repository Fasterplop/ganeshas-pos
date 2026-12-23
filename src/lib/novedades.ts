// Cambios de precio por cajero y Novedades del dueño.
//
// Un cajero con el permiso «Subir precios» (profiles.can_raise_prices) cambia
// un precio SOLO con el RPC `raise_product_price` (hoy en
// db/precios_bajar_01.sql): ahí se valida que el precio nuevo sea mayor y
// queda el registro en `price_changes`. Con «Subir y bajar»
// (profiles.can_lower_prices, que el dueño enciende y apaga en Usuarios)
// también puede bajarlo, y la bajada se anota igual. Un trigger en `products`
// rechaza cualquier otro cambio de precio que no sea del dueño, así que sin el
// permiso no se baja un precio ni desde la consola del navegador.
//
// Novedades junta, para el dueño, esos cambios, las transferencias entre
// tiendas que hicieron otros (`stock_transfers`, cuya nota es el motivo) y los
// traslados (`store_shipments`, db/traslados_01.sql): los envíos de las
// cajeras, cada «Falta algo» y lo que se deshizo. También los cambios de
// producto en los que sobró dinero y quedó para la tienda
// (sales.exchange_leftover_usd, db/exchange_03_discount.sql). Lo "nuevo" es lo
// posterior a profiles.novedades_seen_at.
//
// Sin el SQL aplicado todo degrada: la lista sale vacía, el contador en 0 y
// subir un precio avisa qué archivo falta correr.

import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingFunctionError } from '@/lib/exchange';
import { isMissingColumnError, isMissingTableError } from '@/lib/supabaseErrors';

export const NOVEDADES_MIGRATION_MISSING =
  'Novedades todavía no está instalado en la base de datos (falta correr db/novedades_01_precios_y_telefono.sql en Supabase).';

/** Evento de ventana: el dueño marcó todo como visto (el menú baja el contador). */
export const NOVEDADES_SEEN_EVENT = 'novedades-seen';

// Mensajes para los códigos que lanza raise_product_price.
const RAISE_ERRORS: Record<string, string> = {
  PRICE_NOT_HIGHER: 'El precio nuevo tiene que ser mayor que el actual: tu usuario solo puede subir precios.',
  PRICE_CHANGE_NOT_ALLOWED: 'Solo el dueño puede cambiar este precio.',
  NOT_AUTHORIZED: 'No tienes permiso para cambiar precios.',
  NOTHING_TO_CHANGE: 'El producto ya tiene ese precio.',
  PRODUCT_INACTIVE: 'Este producto está eliminado del inventario.',
  PRODUCT_NOT_FOUND: 'El producto ya no existe. Refresca e intenta de nuevo.',
  INVALID_ARGUMENTS: 'El precio no es válido.',
};

export async function raiseProductPrice(
  supabase: SupabaseClient,
  productId: string,
  newPrice: number,
): Promise<{ oldPrice: number; newPrice: number } | { error: string }> {
  const { data, error } = await supabase.rpc('raise_product_price', {
    p_product_id: productId,
    p_new_price: newPrice,
  });
  if (error) {
    if (isMissingFunctionError(error)) return { error: NOVEDADES_MIGRATION_MISSING };
    const msg = error.message ?? '';
    const code = Object.keys(RAISE_ERRORS).find(k => msg.includes(k));
    return { error: code ? RAISE_ERRORS[code] : `No se pudo cambiar el precio: ${msg}` };
  }
  const r = (data ?? {}) as Record<string, unknown>;
  return { oldPrice: Number(r.old_price) || 0, newPrice: Number(r.new_price) || newPrice };
}

// --- Novedades ----------------------------------------------------------------

export type NovedadKind = 'price' | 'transfer' | 'traslado' | 'exchange';

/**
 * Hacia dónde fue un cambio de precio: 'mixed' cuando el 💲 de un modelo subió
 * unas variantes y bajó otras («todas al mismo precio» con tallas distintas).
 */
export function priceDirection(r: Pick<Novedad, 'raised' | 'lowered'>): 'up' | 'down' | 'mixed' {
  const up = r.raised ?? 0;
  const down = r.lowered ?? 0;
  if (down === 0) return 'up';
  return up === 0 ? 'down' : 'mixed';
}

/** Qué pasó con un traslado. */
export type TrasladoEvent = 'enviado' | 'incompleto' | 'deshecho';

/** Una pieza de un traslado, con el código que tiene en la tienda que envió. */
export interface TrasladoItem {
  name: string;
  sku: string;
  talla: string | null;
  color: string | null;
  quantity: number;
}

export interface Novedad {
  id: string;
  kind: NovedadKind;
  created_at: string;
  who: string;
  productName: string;
  sku: string;
  talla: string | null;
  color: string | null;
  // Cambio de precio. Si vino del 💲 de un modelo (db/precio_modelo_01.sql), es
  // UNA línea para todas sus variantes: `variants` > 0, productName es el
  // nombre del modelo y oldPrice/newPrice son el más bajo (…Max, el más alto).
  oldPrice?: number;
  newPrice?: number;
  variants?: number;
  oldPriceMax?: number;
  newPriceMax?: number;
  // Cuántas filas subieron y cuántas bajaron (bajar: db/precios_bajar_01.sql).
  // Ver priceDirection.
  raised?: number;
  lowered?: number;
  // Transferencia
  quantity?: number;
  fromStoreId?: string;
  toStoreId?: string;
  note?: string | null;
  source?: string;
  changesOwner?: boolean;
  // Traslado (fromStoreId, toStoreId y note se comparten con la transferencia)
  event?: TrasladoEvent;
  pieces?: number;
  missing?: number;
  /** Las piezas del envío; en «Falta algo», solo las que faltaron. */
  items?: TrasladoItem[];
  // Cambio de producto en el que sobró dinero
  leftover?: number;
  storeId?: string;
  customer?: string | null;
  returned?: CambioLinea[];
  delivered?: CambioLinea[];
}

/** Una línea de un cambio: lo devuelto (con su crédito) o lo que se llevó. */
export interface CambioLinea {
  name: string;
  quantity: number;
  amount: number;
}

type ProductEmbed = { name: string; sku_barcode: string; talla: string | null; color: string | null } | null;

const LIMIT = 200;
// Las subidas de un modelo son una fila por variante (un modelo puede tener
// 92): se leen más filas para que esas líneas no se coman el resto.
const PRICE_LIMIT = 1000;

const PRICE_COLS = 'id, created_at, old_price, new_price, products (name, sku_barcode, talla, color), profiles (full_name)';

// Con db/precio_modelo_01.sql cada fila trae su lote y su modelo; sin él, la
// consulta de siempre.
async function fetchPriceRows(supabase: SupabaseClient) {
  const withBatch = await supabase
    .from('price_changes')
    .select(`${PRICE_COLS}, batch_id, group_id`)
    .order('created_at', { ascending: false })
    .limit(PRICE_LIMIT);
  if (!withBatch.error || !isMissingColumnError(withBatch.error, 'batch_id')) return withBatch;
  return supabase
    .from('price_changes')
    .select(PRICE_COLS)
    .order('created_at', { ascending: false })
    .limit(PRICE_LIMIT);
}

/**
 * Lo último de las cuatro fuentes, mezclado del más reciente al más antiguo. Lo
 * que hizo el propio dueño no entra: no es novedad para él.
 */
export async function fetchNovedades(
  supabase: SupabaseClient,
  ownerId: string,
): Promise<{ rows: Novedad[]; error: string | null }> {
  const [prices, transfers, shipments, leftovers] = await Promise.all([
    fetchPriceRows(supabase),
    supabase
      .from('stock_transfers')
      .select('id, created_at, quantity, source, note, from_store_id, to_store_id, changes_owner, products (name, sku_barcode, talla, color), profiles (full_name)')
      .neq('created_by', ownerId)
      .order('created_at', { ascending: false })
      .limit(LIMIT),
    // Sin db/traslados_01.sql la tabla no existe: el error se ignora abajo.
    supabase
      .from('store_shipments')
      .select(
        'id, created_at, created_by, received_at, undone_at, undone_by, status, pieces, note, from_store_id, to_store_id, ' +
          'author:profiles!store_shipments_author_fkey (full_name), receiver:profiles!store_shipments_receiver_fkey (full_name), ' +
          'undoer:profiles!store_shipments_undoer_fkey (full_name), ' +
          'store_shipment_items (sort, quantity, missing, size, product:products!store_shipment_items_product_fkey (name, sku_barcode, talla, color))',
      )
      .order('created_at', { ascending: false })
      .limit(LIMIT),
    // Sin la columna (db/exchange_03_discount.sql sin aplicar) da error: se ignora abajo.
    supabase
      .from('sales')
      .select(
        'id, created_at, store_id, exchange_leftover_usd, customers (full_name), profiles (full_name), ' +
          'sale_items (quantity, subtotal, custom_name, products (name, talla))',
      )
      .gt('exchange_leftover_usd', 0)
      .neq('cashier_id', ownerId)
      .order('created_at', { ascending: false })
      .limit(LIMIT),
  ]);

  if (prices.error && isMissingTableError(prices.error)) {
    return { rows: [], error: NOVEDADES_MIGRATION_MISSING };
  }
  if (prices.error) return { rows: [], error: prices.error.message || 'No se pudieron cargar las novedades.' };
  if (transfers.error) return { rows: [], error: transfers.error.message || 'No se pudieron cargar las transferencias.' };

  const rows: Novedad[] = [];
  // Cambios del 💲 de un modelo: una línea por lote, con el nombre del modelo.
  const batches = new Map<string, Novedad>();
  const batchGroup = new Map<string, string>();
  for (const raw of prices.data ?? []) {
    const p = raw as unknown as {
      id: string; created_at: string; old_price: number; new_price: number;
      products: ProductEmbed; profiles: { full_name: string } | null;
      batch_id?: string | null; group_id?: string | null;
    };
    const oldP = Number(p.old_price) || 0;
    const newP = Number(p.new_price) || 0;
    const up = newP > oldP ? 1 : 0;
    const down = newP < oldP ? 1 : 0;
    if (p.batch_id) {
      const b = batches.get(p.batch_id);
      if (b) {
        b.variants = (b.variants ?? 0) + 1;
        b.oldPrice = Math.min(b.oldPrice ?? oldP, oldP);
        b.oldPriceMax = Math.max(b.oldPriceMax ?? oldP, oldP);
        b.newPrice = Math.min(b.newPrice ?? newP, newP);
        b.newPriceMax = Math.max(b.newPriceMax ?? newP, newP);
        b.raised = (b.raised ?? 0) + up;
        b.lowered = (b.lowered ?? 0) + down;
        if (p.created_at > b.created_at) b.created_at = p.created_at;
      } else {
        const row: Novedad = {
          id: `pb-${p.batch_id}`,
          kind: 'price',
          created_at: p.created_at,
          who: p.profiles?.full_name ?? 'Desconocido',
          productName: p.products?.name ?? 'Producto eliminado',
          sku: '',
          talla: null,
          color: null,
          oldPrice: oldP,
          oldPriceMax: oldP,
          newPrice: newP,
          newPriceMax: newP,
          variants: 1,
          raised: up,
          lowered: down,
        };
        batches.set(p.batch_id, row);
        if (p.group_id) batchGroup.set(p.batch_id, p.group_id);
        rows.push(row);
      }
      continue;
    }
    rows.push({
      id: `p-${p.id}`,
      kind: 'price',
      created_at: p.created_at,
      who: p.profiles?.full_name ?? 'Desconocido',
      productName: p.products?.name ?? 'Producto eliminado',
      sku: p.products?.sku_barcode ?? '',
      talla: p.products?.talla ?? null,
      color: p.products?.color ?? null,
      oldPrice: oldP,
      newPrice: newP,
      raised: up,
      lowered: down,
    });
  }
  // El nombre del modelo (las variantes pueden llamarse distinto si se
  // vincularon productos que ya existían). Si falla, queda el de la variante.
  const groupIds = [...new Set(batchGroup.values())];
  for (let i = 0; i < groupIds.length; i += 100) {
    const { data } = await supabase.from('product_groups').select('id, name').in('id', groupIds.slice(i, i + 100));
    const names = new Map(((data ?? []) as { id: string; name: string }[]).map(g => [g.id, g.name]));
    for (const [batch, gid] of batchGroup) {
      const name = names.get(gid);
      const row = batches.get(batch);
      if (name && row) row.productName = name;
    }
  }
  for (const raw of transfers.data ?? []) {
    const t = raw as unknown as {
      id: string; created_at: string; quantity: number; source: string; note: string | null;
      from_store_id: string; to_store_id: string; changes_owner: boolean | null;
      products: ProductEmbed; profiles: { full_name: string } | null;
    };
    rows.push({
      id: `t-${t.id}`,
      kind: 'transfer',
      created_at: t.created_at,
      who: t.profiles?.full_name ?? 'Desconocido',
      productName: t.products?.name ?? 'Producto eliminado',
      sku: t.products?.sku_barcode ?? '',
      talla: t.products?.talla ?? null,
      color: t.products?.color ?? null,
      quantity: Number(t.quantity) || 0,
      fromStoreId: t.from_store_id,
      toStoreId: t.to_store_id,
      note: t.note,
      source: t.source,
      changesOwner: !!t.changes_owner,
    });
  }
  if (!shipments.error) {
    type Who = { full_name: string } | { full_name: string }[] | null;
    const nameOf = (w: Who) => (Array.isArray(w) ? w[0]?.full_name : w?.full_name) ?? 'Desconocido';
    type RawItem = { sort: number; quantity: number; missing: number; size: string | null; product: ProductEmbed | ProductEmbed[] };
    for (const raw of shipments.data ?? []) {
      const s = raw as unknown as {
        id: string; created_at: string; created_by: string; received_at: string | null; undone_at: string | null;
        undone_by: string | null; status: string; pieces: number; note: string; from_store_id: string; to_store_id: string;
        author: Who; receiver: Who; undoer: Who; store_shipment_items: RawItem[] | null;
      };
      const raws = [...(s.store_shipment_items ?? [])].sort((a, b) => (Number(a.sort) || 0) - (Number(b.sort) || 0));
      // La talla anotada al enviar (un código con varias tallas) gana a la del producto.
      const toItem = (it: RawItem, quantity: number): TrasladoItem => {
        const p = Array.isArray(it.product) ? (it.product[0] ?? null) : it.product;
        return {
          name: p?.name ?? 'Producto eliminado',
          sku: p?.sku_barcode ?? '',
          talla: it.size ?? p?.talla ?? null,
          color: p?.color ?? null,
          quantity,
        };
      };
      const allItems = raws.map(it => toItem(it, Number(it.quantity) || 0));
      const base = {
        kind: 'traslado' as const, productName: '', sku: '', talla: null, color: null,
        pieces: Number(s.pieces) || 0, fromStoreId: s.from_store_id, toStoreId: s.to_store_id, note: s.note,
      };
      if (s.created_by !== ownerId) {
        rows.push({ ...base, id: `s-${s.id}`, event: 'enviado', created_at: s.created_at, who: nameOf(s.author), items: allItems });
      }
      if (s.status === 'incompleto' && s.received_at) {
        const missingItems = raws.filter(it => Number(it.missing) > 0).map(it => toItem(it, Number(it.missing)));
        const missing = missingItems.reduce((a, it) => a + it.quantity, 0);
        rows.push({
          ...base, id: `si-${s.id}`, event: 'incompleto', created_at: s.received_at, who: nameOf(s.receiver), missing, items: missingItems,
        });
      }
      if (s.status === 'deshecho' && s.undone_at && s.undone_by !== ownerId) {
        rows.push({ ...base, id: `sd-${s.id}`, event: 'deshecho', created_at: s.undone_at, who: nameOf(s.undoer), items: allItems });
      }
    }
  }
  if (leftovers.error) {
    if (!isMissingColumnError(leftovers.error, 'exchange_leftover_usd')) {
      console.warn('[novedades] no se pudieron leer los cambios con sobrante:', leftovers.error.message);
    }
  } else {
    for (const raw of leftovers.data ?? []) {
      const s = raw as unknown as {
        id: string; created_at: string; store_id: string; exchange_leftover_usd: number;
        customers: { full_name: string } | null; profiles: { full_name: string } | null;
        sale_items: { quantity: number; subtotal: number; custom_name: string | null; products: { name: string; talla: string | null } | null }[] | null;
      };
      const lines: CambioLinea[] = (s.sale_items ?? []).map(it => ({
        name: [it.custom_name || it.products?.name || 'Producto', it.products?.talla?.trim()].filter(Boolean).join(' · '),
        quantity: Number(it.quantity) || 0,
        amount: Math.abs(Number(it.subtotal) || 0),
      }));
      rows.push({
        id: `x-${s.id}`,
        kind: 'exchange',
        created_at: s.created_at,
        who: s.profiles?.full_name ?? 'Desconocido',
        productName: '',
        sku: '',
        talla: null,
        color: null,
        leftover: Number(s.exchange_leftover_usd) || 0,
        storeId: s.store_id,
        customer: s.customers?.full_name ?? null,
        returned: lines.filter(l => l.quantity < 0).map(l => ({ ...l, quantity: -l.quantity })),
        delivered: lines.filter(l => l.quantity > 0),
      });
    }
  }
  rows.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  return { rows, error: null };
}

/** Hasta dónde vio el dueño (null = nunca marcó; todo cuenta como nuevo). */
export async function fetchNovedadesSeenAt(
  supabase: SupabaseClient,
  ownerId: string,
): Promise<{ seenAt: string | null; installed: boolean }> {
  const { data, error } = await supabase
    .from('profiles')
    .select('novedades_seen_at')
    .eq('id', ownerId)
    .single();
  if (error) return { seenAt: null, installed: !isMissingColumnError(error, 'novedades_seen_at') };
  return { seenAt: (data?.novedades_seen_at as string | null) ?? null, installed: true };
}

/**
 * Subidas de precio sin ver, contadas como las muestra la lista: una por cada
 * subida suelta y UNA por cada modelo cambiado con el 💲 (sus filas comparten
 * batch_id). Sin esa columna (SQL sin aplicar), el conteo de siempre.
 */
async function countPriceNovedades(supabase: SupabaseClient, seenAt: string | null): Promise<number> {
  let rows = supabase.from('price_changes').select('id, batch_id').limit(PRICE_LIMIT);
  if (seenAt) rows = rows.gt('created_at', seenAt);
  const { data, error } = await rows;
  if (!error) {
    const batches = new Set<string>();
    let loose = 0;
    for (const r of (data ?? []) as { batch_id: string | null }[]) {
      if (r.batch_id) batches.add(r.batch_id); else loose++;
    }
    return loose + batches.size;
  }
  let head = supabase.from('price_changes').select('id', { count: 'exact', head: true });
  if (seenAt) head = head.gt('created_at', seenAt);
  const r = await head;
  return r.error ? 0 : r.count ?? 0;
}

/** Cuántas novedades no ha visto el dueño. 0 si algo falla. */
export async function fetchNovedadesCount(
  supabase: SupabaseClient,
  ownerId: string,
): Promise<number> {
  try {
    const { seenAt, installed } = await fetchNovedadesSeenAt(supabase, ownerId);
    if (!installed) return 0;
    const head = { count: 'exact' as const, head: true };
    let transfers = supabase.from('stock_transfers').select('id', head).neq('created_by', ownerId);
    // Traslados: los mismos tres hechos que fetchNovedades.
    let sent = supabase.from('store_shipments').select('id', head).neq('created_by', ownerId);
    let incomplete = supabase.from('store_shipments').select('id', head).eq('status', 'incompleto');
    let undone = supabase.from('store_shipments').select('id', head).eq('status', 'deshecho').neq('undone_by', ownerId);
    let leftovers = supabase.from('sales').select('id', head).gt('exchange_leftover_usd', 0).neq('cashier_id', ownerId);
    if (seenAt) {
      leftovers = leftovers.gt('created_at', seenAt);
      transfers = transfers.gt('created_at', seenAt);
      sent = sent.gt('created_at', seenAt);
      incomplete = incomplete.gt('received_at', seenAt);
      undone = undone.gt('undone_at', seenAt);
    }
    const [prices, ...results] = await Promise.all([
      countPriceNovedades(supabase, seenAt), transfers, sent, incomplete, undone, leftovers,
    ]);
    // Una fuente que falla (p. ej. traslados sin instalar, o la columna del
    // sobrante sin crear) cuenta 0.
    return prices + results.reduce((a, r) => a + (r.error ? 0 : r.count ?? 0), 0);
  } catch {
    return 0;
  }
}

export async function markNovedadesSeen(
  supabase: SupabaseClient,
): Promise<{ seenAt: string | null; error: string | null }> {
  const { data, error } = await supabase.rpc('mark_novedades_seen');
  if (error) {
    if (isMissingFunctionError(error)) return { seenAt: null, error: NOVEDADES_MIGRATION_MISSING };
    return { seenAt: null, error: error.message || 'No se pudo marcar como visto.' };
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(NOVEDADES_SEEN_EVENT));
  return { seenAt: (data as string | null) ?? new Date().toISOString(), error: null };
}
