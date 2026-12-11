// Contexto y forma de las herramientas del asistente.
//
// Las mismas herramientas (precio y stock, puntos, ventas por producto, qué
// pedir...) las usan dos puertas:
//   - Gani, el chat dentro del POS (/api/asistente), para el dueño y los
//     empleados. Cada herramienta declara qué roles la pueden usar y el
//     servidor arma la lista según el rol del perfil, nunca según lo que diga
//     el modelo.
//   - El plugin de ChatGPT del dueño (/api/mcp), junto a las de Finanzas.
//
// `db` es el cliente con el que lee la herramienta. En Gani es la sesión de
// quien pregunta, así que la RLS de la base se aplica también al chat; en el
// conector de ChatGPT es la service_role (el conector ya exige un token del
// dueño). Las cuentas de ventas viven en RPC que vuelven a comprobar el rol
// (db/asistente_01_ventas.sql).
import type { SupabaseClient } from '@supabase/supabase-js';
import type { z } from 'zod';
import type { createAdminClient } from '@/lib/supabase/admin';
import type { AppRole } from '@/lib/roles';

export interface AsistenteContext {
  db: SupabaseClient;
  /** Solo para el dueño (herramientas de Finanzas). null para un empleado. */
  admin: ReturnType<typeof createAdminClient> | null;
  profileId: string;
  role: AppRole;
  /** Tienda en la que está la persona. null = las dos (o no se sabe). */
  storeId: string | null;
}

export interface AsistenteTool<S extends z.ZodType = z.ZodType> {
  /** Nombre de la herramienta (snake_case), igual en Gani y en ChatGPT. */
  name: string;
  /** Título corto para la interfaz de ChatGPT. */
  title: string;
  /** Cuándo usarla. La lee el modelo: clara y corta. */
  description: string;
  input: S;
  /** Quién la puede usar en Gani. En ChatGPT solo entra el dueño. */
  roles: AppRole[];
  run(ctx: AsistenteContext, input: z.infer<S>): Promise<Record<string, unknown>>;
}

export function defineAsistenteTool<S extends z.ZodType>(tool: AsistenteTool<S>): AsistenteTool<S> {
  return tool;
}

/** Todos los roles: lo que cualquiera ya ve en Consultar precio. */
export const TODOS: AppRole[] = ['owner', 'cashier', 'vendedor', 'consulta'];
/** Quien cobra en la caja (y por eso ve los puntos de un cliente). */
export const CAJA: AppRole[] = ['owner', 'cashier', 'vendedor'];
export const DUENO: AppRole[] = ['owner'];
