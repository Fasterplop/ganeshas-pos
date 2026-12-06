// Códigos automáticos de producto (PREFIJO-6 dígitos) que no chocan con uno
// que ya existe.
//
// Hasta noviembre de 2026 el número se sorteaba sin mirar la base. Con 5.705
// códigos ROP ya ocupados (de 900.000 posibles), cada talla tenía ~0,6% de
// caer en uno usado: el UNIQUE de products.sku_barcode la rechazaba y el
// modelo quedaba sin esa talla. En un modelo de 20 tallas pasaba ~1 de cada 8
// veces, y las empleadas tenían que buscar a mano cuál faltaba.
//
// Desde diciembre de 2026 el NÚMERO tampoco se repite entre tiendas: si existe
// ROP-123456, no se crea JUG-123456 (el dueño vio dos productos distintos con
// el mismo número). Por eso se comprueba el número con todos los prefijos
// (`allPrefixes`), no solo con el propio. Los traslados crean variantes con
// la misma regla, en SQL (db/codigos_01_sin_repetir.sql).
//
// La consulta mira la tabla entera, activos e inactivos, igual que el UNIQUE
// (la lectura de products es USING (true) para cualquiera con sesión).
//
// Nunca impide guardar: si la consulta falla o tarda, devuelve los códigos sin
// comprobar, que es lo que se hacía antes. El inventario igual reacciona si la
// base rechaza uno (ver el manejo del 23505 en inventory/page.tsx).

import type { SupabaseClient } from '@supabase/supabase-js';

/** El número de siempre: 100000…999999. */
function randomNumber(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

/** Mismo formato de siempre: PREFIJO-100000…999999. */
export function randomSku(prefix: string): string {
  return `${prefix}-${randomNumber()}`;
}

const CHECK_TIMEOUT_MS = 8000;
const CHUNK = 100;
const MAX_ROUNDS = 5;

/** De `numbers`, los que ya usa algún producto con alguno de `prefixes`. null si no se pudo saber. */
async function takenAmong(
  supabase: SupabaseClient,
  numbers: string[],
  prefixes: string[],
): Promise<Set<string> | null> {
  const codes = numbers.flatMap(num => prefixes.map(p => `${p}-${num}`));
  const taken = new Set<string>();
  try {
    for (let i = 0; i < codes.length; i += CHUNK) {
      const { data, error } = await supabase
        .from('products')
        .select('sku_barcode')
        .in('sku_barcode', codes.slice(i, i + CHUNK))
        .abortSignal(AbortSignal.timeout(CHECK_TIMEOUT_MS));
      if (error) return null;
      for (const r of (data ?? []) as { sku_barcode: string }[]) {
        taken.add(r.sku_barcode.slice(r.sku_barcode.indexOf('-') + 1));
      }
    }
    return taken;
  } catch {
    return null;
  }
}

/**
 * `n` códigos distintos con ese prefijo cuyo número no usa ningún producto,
 * con ninguno de `allPrefixes` (los de todas las tiendas). Si no se puede
 * comprobar, los devuelve igual (sin comprobar). Nunca falla.
 */
export async function pickFreeSkus(
  supabase: SupabaseClient,
  prefix: string,
  n: number,
  allPrefixes: string[] = [],
): Promise<string[]> {
  if (n <= 0) return [];
  const prefixes = [...new Set([prefix, ...allPrefixes])];
  const used = new Set<string>();
  const fresh = () => {
    let num = randomNumber();
    while (used.has(num)) num = randomNumber();
    used.add(num);
    return num;
  };
  const numbers = Array.from({ length: n }, fresh);

  let pending = numbers.map((_, i) => i);
  for (let round = 0; round < MAX_ROUNDS && pending.length > 0; round++) {
    const taken = await takenAmong(supabase, pending.map(i => numbers[i]), prefixes);
    if (!taken) break; // sin comprobar: como antes
    pending = pending.filter(i => taken.has(numbers[i]));
    for (const i of pending) numbers[i] = fresh();
  }
  return numbers.map(num => `${prefix}-${num}`);
}
