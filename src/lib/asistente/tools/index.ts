// Herramientas del asistente, por puerta.
//
// GANI_TOOLS: el chat del POS. El servidor le da a cada persona solo las de
// su rol (toolsForRole); las de Finanzas son las de LECTURA del conector,
// envueltas para el dueño. enviar_a_bandeja y obtener_contexto (leer
// estados de cuenta) quedan fuera: Gani solo consulta.
//
// MCP_EXTRA_TOOLS: lo que se suma a las herramientas de Finanzas en el plugin
// de ChatGPT del dueño (/api/mcp), con la forma de FinTool.
import { z } from 'zod';
import { defineAsistenteTool, TODOS, DUENO, type AsistenteTool, type AsistenteContext } from '../contexto';
import { buscarProductoTool, puntosClienteTool } from './productos';
import { ventasPorProductoTool, quePedirTool, sinVentasTool, resumenVentasTool } from './ventas';
import { ymd } from '@/lib/finanzas/agent/params';
import { caracasToday } from '@/lib/finanzas/dates';
import {
  expensesTool,
  paymentsTool,
  accountsTool,
} from '@/lib/finanzas/agent/tools/reads';
import { dueTool, monthTool, supplierSummaryTool } from '@/lib/finanzas/agent/tools/summaries';
import type { FinTool, AgentContext } from '@/lib/finanzas/agent/tool';
import type { AppRole } from '@/lib/roles';

// Tasa BCV con la sesión de quien pregunta (la caja ya la muestra a todos).
// En ChatGPT se usa la de Finanzas, que se llama igual.
const tasaBcvTool = defineAsistenteTool({
  name: 'tasa_bcv',
  title: 'Tasa BCV de un día',
  description: 'Tasa BCV guardada en el POS para una fecha (por defecto hoy). Sirve para pasar dólares a bolívares.',
  input: z.object({ fecha: ymd.optional().describe('AAAA-MM-DD. Por defecto hoy.') }),
  roles: TODOS,
  async run({ db }, { fecha }) {
    const d = fecha ?? caracasToday();
    const { data, error } = await db.from('bcv_rates').select('rate').eq('rate_date', d).maybeSingle();
    if (error) throw new Error(`tasa BCV: ${error.message}`);
    return { fecha: d, tasa_bs_por_usd: data?.rate ?? null };
  },
});

/** Una herramienta de Finanzas (escrita para el conector) usada por el dueño en Gani. */
function fromFinTool(t: FinTool): AsistenteTool {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    input: t.input,
    roles: DUENO,
    async run(ctx: AsistenteContext, input: unknown) {
      if (ctx.role !== 'owner' || !ctx.admin) throw new Error('Solo el dueño puede ver Finanzas.');
      return t.run({ admin: ctx.admin, profileId: ctx.profileId }, input as never);
    },
  };
}

const FIN_READS = [supplierSummaryTool, dueTool, monthTool, accountsTool, expensesTool, paymentsTool] as unknown as FinTool[];

export const GANI_TOOLS: AsistenteTool[] = [
  buscarProductoTool,
  puntosClienteTool,
  tasaBcvTool,
  ventasPorProductoTool,
  quePedirTool,
  sinVentasTool,
  resumenVentasTool,
  ...FIN_READS.map(fromFinTool),
] as unknown as AsistenteTool[];

export function toolsForRole(role: AppRole): AsistenteTool[] {
  return GANI_TOOLS.filter((t) => t.roles.includes(role));
}

/** Una herramienta del asistente con la forma que espera /api/mcp (siempre el dueño). */
function toFinTool(t: AsistenteTool): FinTool {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    input: t.input,
    readOnly: true,
    run(ctx: AgentContext, input: unknown) {
      return t.run({ db: ctx.admin, admin: ctx.admin, profileId: ctx.profileId, role: 'owner', storeId: null }, input as never);
    },
  };
}

export const MCP_EXTRA_TOOLS: FinTool[] = ([
  ventasPorProductoTool,
  quePedirTool,
  sinVentasTool,
  resumenVentasTool,
  buscarProductoTool,
  puntosClienteTool,
] as unknown as AsistenteTool[]).map(toFinTool);
