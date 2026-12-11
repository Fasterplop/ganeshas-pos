// Tiendas para las herramientas del asistente: cuál es «esta», cuál «la otra»
// y cómo entender «ropa», «juguetes» o «las dos» cuando el dueño lo escribe.
// El sistema asume exactamente dos tiendas activas.
import type { SupabaseClient } from '@supabase/supabase-js';

export interface Tienda {
  id: string;
  name: string;
}

export async function activeStores(db: SupabaseClient): Promise<Tienda[]> {
  const { data, error } = await db.from('stores').select('id, name').eq('is_active', true).order('name');
  if (error) throw new Error(`tiendas: ${error.message}`);
  return (data ?? []) as Tienda[];
}

const plain = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

/** «ambas», «las dos», «todas», «total»: sin filtro de tienda. */
export function meansBoth(text: string | null | undefined): boolean {
  if (!text) return false;
  return /^(ambas|las dos|los dos|todas|todo|total|general|negocio)$/.test(plain(text));
}

/**
 * La tienda que nombra el texto («ropa», «Tienda de Juguetes», «jug»), o null
 * si no coincide con ninguna o coincide con varias.
 */
export function findStore(stores: Tienda[], text: string | null | undefined): Tienda | null {
  if (!text) return null;
  const t = plain(text);
  if (!t) return null;
  const exact = stores.filter((s) => plain(s.name) === t);
  if (exact.length === 1) return exact[0];
  const partial = stores.filter((s) => plain(s.name).includes(t) || t.includes(plain(s.name).replace(/^tienda de /, '')));
  return partial.length === 1 ? partial[0] : null;
}

/**
 * Resuelve la tienda de una herramienta:
 *   - el texto de la persona manda («ropa», «las dos»);
 *   - si no dijo nada, la tienda en la que está (Gani) o las dos (ChatGPT).
 * Devuelve `undefined` si escribió una tienda que no existe.
 */
export function resolveStore(
  stores: Tienda[],
  text: string | null | undefined,
  fallbackId: string | null,
): Tienda | null | undefined {
  if (text && meansBoth(text)) return null;
  if (text) return findStore(stores, text) ?? undefined;
  if (!fallbackId) return null;
  return stores.find((s) => s.id === fallbackId) ?? null;
}

export function otherStore(stores: Tienda[], id: string | null): Tienda | null {
  if (!id) return null;
  return stores.find((s) => s.id !== id) ?? null;
}
