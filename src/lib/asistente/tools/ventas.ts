// Herramientas de ventas, solo del dueño: vendidos y stock por producto, qué
// pedir, qué no se vende y el resumen por día o por mes. Llaman a los RPC de
// db/asistente_01_ventas.sql, que comprueban el rol otra vez en la base.
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { defineAsistenteTool, DUENO } from '../contexto';
import { activeStores, otherStore, resolveStore, type Tienda } from '../tiendas';
import { ymd, addDays, diffDays } from '@/lib/finanzas/agent/params';
import { caracasToday } from '@/lib/finanzas/dates';
import { isMissingFunctionError } from '@/lib/supabaseErrors';

const FALTA_SQL = 'Falta correr db/asistente_01_ventas.sql en Supabase.';

const tienda = z
  .string()
  .max(40)
  .optional()
  .describe('"ropa", "juguetes" o "ambas". Si no se dice, la tienda en la que está el dueño (o las dos en ChatGPT).');

async function rpc<T>(db: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<T[]> {
  const { data, error } = await db.rpc(fn, args);
  if (error) {
    if (isMissingFunctionError(error)) throw new Error(FALTA_SQL);
    if ((error.message ?? '').includes('NOT_AUTHORIZED')) throw new Error('Solo el dueño puede ver esto.');
    throw new Error(`${fn}: ${error.message}`);
  }
  return (data ?? []) as T[];
}

/** Tienda pedida o error legible si nombró una que no existe. */
async function storeFor(db: SupabaseClient, text: string | undefined, fallback: string | null) {
  const stores = await activeStores(db);
  const store = resolveStore(stores, text, fallback);
  if (store === undefined) {
    throw new Error(`No reconozco la tienda "${text}". Las tiendas son: ${stores.map((s) => s.name).join(', ')}.`);
  }
  return { stores, store };
}

const round1 = (n: unknown) => (n == null ? null : Math.round(Number(n) * 10) / 10);

// ---------------------------------------------------------------------------
interface VentaRow {
  nombre: string;
  codigo: string;
  talla: string | null;
  color: string | null;
  modelo: string | null;
  tienda_duena: string | null;
  precio: number;
  vendidos: number;
  stock_aqui: number;
  stock_otra: number;
  por_dia: number;
  dias_alcanza: number | null;
}

export const ventasPorProductoTool = defineAsistenteTool({
  name: 'ventas_por_producto',
  title: 'Vendidos y stock por producto',
  description:
    'Cuántas unidades se vendieron de un producto o de una línea (ej. "bolígrafo pro") en un período, cuántas quedan y en cuántos días se acaba al ritmo de venta. Sin texto: los más vendidos. Úsala para «qué se vende más», «cuánto vendí de X», «cuál de la línea X pedir».',
  input: z.object({
    buscar: z.string().max(80).optional().describe('Nombre, parte del nombre o código. Vacío = ranking de los más vendidos.'),
    tienda,
    dias: z.number().int().min(1).max(365).optional().describe('Últimos N días (por defecto 30). Ignorado si se dan las fechas.'),
    desde: ymd.optional().describe('Desde AAAA-MM-DD.'),
    hasta: ymd.optional().describe('Hasta AAAA-MM-DD (por defecto hoy).'),
    limite: z.number().int().min(1).max(50).optional().describe('Cuántos productos como máximo. Por defecto 20.'),
  }),
  roles: DUENO,
  async run({ db, storeId }, input) {
    const { stores, store } = await storeFor(db, input.tienda, storeId);
    const hasta = input.hasta ?? caracasToday();
    const desde = input.desde ?? addDays(hasta, -((input.dias ?? 30) - 1));
    const rows = await rpc<VentaRow>(db, 'ventas_por_producto', {
      p_buscar: input.buscar?.trim() || null,
      p_store_id: store?.id ?? null,
      p_desde: desde,
      p_hasta: hasta,
      p_limite: input.limite ?? 20,
    });
    const other = otherStore(stores, store?.id ?? null);
    return {
      tienda: store?.name ?? 'Las dos tiendas',
      otra_tienda: other?.name ?? null,
      periodo: { desde, hasta, dias: diffDays(hasta, desde) + 1 },
      productos: rows.map((r) => ({
        nombre: r.nombre,
        codigo: r.codigo,
        talla: r.talla,
        color: r.color,
        modelo: r.modelo,
        precio_usd: Number(r.precio),
        vendidos: r.vendidos,
        quedan: r.stock_aqui,
        quedan_en_la_otra: store ? r.stock_otra : null,
        vendidos_por_dia: Number(r.por_dia),
        se_acaba_en_dias: round1(r.dias_alcanza),
      })),
      nota: 'Vendidos = unidades netas (lo devuelto en un cambio resta). se_acaba_en_dias = null si no se vendió en el período.',
    };
  },
});

// ---------------------------------------------------------------------------
interface PedirRow {
  nombre: string;
  codigo: string;
  talla: string | null;
  color: string | null;
  modelo: string | null;
  vendidos: number;
  stock_aqui: number;
  stock_otra: number;
  por_semana: number;
  dias_alcanza: number;
  pedir: number;
}

async function quePedirEn(db: SupabaseClient, store: Tienda, input: { ventana?: number; horizonte?: number; cubrir?: number }) {
  const rows = await rpc<PedirRow>(db, 'que_pedir', {
    p_store_id: store.id,
    p_ventana: input.ventana ?? 30,
    p_horizonte: input.horizonte ?? 15,
    p_cubrir: input.cubrir ?? 30,
    p_limite: 60,
  });
  return {
    tienda: store.name,
    productos: rows.map((r) => ({
      nombre: r.nombre,
      codigo: r.codigo,
      talla: r.talla,
      color: r.color,
      modelo: r.modelo,
      quedan: r.stock_aqui,
      quedan_en_la_otra: r.stock_otra,
      se_venden_por_semana: Number(r.por_semana),
      se_acaba_en_dias: round1(r.dias_alcanza),
      pedir: r.pedir,
    })),
  };
}

export const quePedirTool = defineAsistenteTool({
  name: 'que_pedir',
  title: 'Qué pedir',
  description:
    'Lo que se va a acabar pronto al ritmo de venta, con la cantidad sugerida para pedir. Úsala para «qué se me acaba», «qué tengo que pedir», «qué reponer».',
  input: z.object({
    tienda,
    ventana: z.number().int().min(7).max(365).optional().describe('Días de ventas para calcular el ritmo. Por defecto 30.'),
    horizonte: z.number().int().min(1).max(180).optional().describe('Mostrar lo que se acaba en N días o menos. Por defecto 15.'),
    cubrir: z.number().int().min(1).max(365).optional().describe('Pedir para cubrir N días de ventas. Por defecto 30.'),
  }),
  roles: DUENO,
  async run({ db, storeId }, input) {
    const { stores, store } = await storeFor(db, input.tienda, storeId);
    const targets = store ? [store] : stores;
    const listas = [];
    for (const t of targets) listas.push(await quePedirEn(db, t, input));
    return {
      criterio: {
        ritmo_de_los_ultimos_dias: input.ventana ?? 30,
        se_acaba_en_dias_o_menos: input.horizonte ?? 15,
        pedir_para_cubrir_dias: input.cubrir ?? 30,
      },
      tiendas: listas,
      nota: 'pedir = lo que falta para cubrir esos días al ritmo actual. Si en la otra tienda sobra, se puede trasladar en vez de comprar.',
    };
  },
});

// ---------------------------------------------------------------------------
interface SinVentaRow {
  nombre: string;
  codigo: string;
  talla: string | null;
  color: string | null;
  modelo: string | null;
  stock_aqui: number;
  precio: number;
  ultima_venta: string | null;
  creado: string | null;
  total: number;
}

export const sinVentasTool = defineAsistenteTool({
  name: 'sin_ventas',
  title: 'Productos que no se venden',
  description:
    'Productos con stock que no se venden desde hace N días (por defecto 60). Úsala para «qué no se vende», «qué está parado», «qué no debería volver a pedir».',
  input: z.object({
    tienda,
    dias: z.number().int().min(7).max(365).optional().describe('Sin ventas desde hace N días. Por defecto 60.'),
  }),
  roles: DUENO,
  async run({ db, storeId }, input) {
    const { stores, store } = await storeFor(db, input.tienda, storeId);
    const targets = store ? [store] : stores;
    const listas = [];
    for (const t of targets) {
      const rows = await rpc<SinVentaRow>(db, 'sin_ventas', { p_store_id: t.id, p_dias: input.dias ?? 60, p_limite: 40 });
      listas.push({
        tienda: t.name,
        total: rows[0]?.total ?? 0,
        mostrados: rows.length,
        productos: rows.map((r) => ({
          nombre: r.nombre,
          codigo: r.codigo,
          talla: r.talla,
          color: r.color,
          quedan: r.stock_aqui,
          precio_usd: Number(r.precio),
          ultima_venta: r.ultima_venta,
        })),
      });
    }
    return { dias: input.dias ?? 60, tiendas: listas };
  },
});

// ---------------------------------------------------------------------------
interface ResumenRow {
  periodo: string;
  tienda: string;
  ventas: number;
  cambios: number;
  total_usd: number;
  unidades: number;
}

export const resumenVentasTool = defineAsistenteTool({
  name: 'resumen_ventas',
  title: 'Resumen de ventas',
  description:
    'Ventas por día o por mes y por tienda: cantidad de ventas, cambios, total en dólares y unidades. Úsala para «cuánto vendí hoy/esta semana/en noviembre», comparar tiendas o meses.',
  input: z.object({
    tienda,
    desde: ymd.optional().describe('Desde AAAA-MM-DD. Por defecto el primer día del mes.'),
    hasta: ymd.optional().describe('Hasta AAAA-MM-DD. Por defecto hoy.'),
    agrupar: z.enum(['dia', 'mes']).optional().describe('Por defecto "dia".'),
  }),
  roles: DUENO,
  async run({ db, storeId }, input) {
    const { store } = await storeFor(db, input.tienda, storeId);
    const hasta = input.hasta ?? caracasToday();
    const desde = input.desde ?? `${hasta.slice(0, 7)}-01`;
    const rows = await rpc<ResumenRow>(db, 'resumen_ventas', {
      p_store_id: store?.id ?? null,
      p_desde: desde,
      p_hasta: hasta,
      p_agrupar: input.agrupar ?? 'dia',
    });
    const total = rows.reduce((a, r) => a + Number(r.total_usd), 0);
    return {
      tienda: store?.name ?? 'Las dos tiendas',
      periodo: { desde, hasta },
      filas: rows.map((r) => ({ ...r, total_usd: Number(r.total_usd) })),
      total_usd: Math.round(total * 100) / 100,
      nota: 'total_usd suma lo cobrado: ventas, la diferencia pagada en cambios y los fiados (aunque se deban). Montos en dólares.',
    };
  },
});
