// Crediagro: ¿sale el botón en la caja de esta tienda?
//
// Es una financiera como Cashea (propuesta «Crediagro en la caja», 27-nov-2026).
// Las cuentas de una venta son las mismas y viven en src/lib/cashea.ts; aquí
// solo está el interruptor por tienda (`store_settings.crediagro_enabled`,
// db/crediagro_02_interruptor.sql), que el dueño cambia en Usuarios.
//
// Sin el SQL aplicado se lee como apagado: la caja y Reportes quedan como antes.

import type { SupabaseClient } from '@supabase/supabase-js';

export async function fetchCrediagroEnabled(supabase: SupabaseClient, storeId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('store_settings')
    .select('crediagro_enabled')
    .eq('store_id', storeId)
    .maybeSingle();
  if (error) return false;
  // Sin fila = Sí (como el valor por defecto de la columna).
  return data?.crediagro_enabled !== false;
}
