// /api/asistente: Gani 🐘, el chat del POS (API de OpenAI con la cuenta del dueño).
//
// Quién es y qué puede: SIEMPRE del perfil en la base, nunca del navegador.
//   1. Sesión por cookies (la misma del POS). Sin sesión: 401.
//   2. Perfil activo con un rol conocido. La tienda de un empleado es la
//      suya (assigned_store_id); el dueño manda la que tiene abierta.
//   3. Herramientas = las de su rol (src/lib/asistente/tools). Un empleado lee
//      con SU sesión, así que también aplica la RLS; las cuentas de ventas
//      viven en RPC que vuelven a comprobar que sea el dueño.
//   4. Tope diario de preguntas por persona (assistant_usage); cada respuesta
//      deja ahí los tokens gastados, nunca el texto.
//
// Degrada: sin OPENAI_API_KEY responde 503 con un mensaje claro; sin la tabla
// assistant_usage responde igual, sin tope ni registro.
import { z } from 'zod';
import OpenAI from 'openai';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { isAppRole, tieneTiendaFija } from '@/lib/roles';
import { caracasToday } from '@/lib/finanzas/dates';
import { isMissingTableError } from '@/lib/supabaseErrors';
import { toolsForRole } from '@/lib/asistente/tools';
import { ganiInstructions } from '@/lib/asistente/gani';
import { askGani, openaiConfigured, ganiModel } from '@/lib/asistente/openai';
import { activeStores } from '@/lib/asistente/tiendas';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_TURNS = 10;
const MAX_QUESTION = 500;

const bodySchema = z.object({
  mensajes: z
    .array(z.object({ rol: z.enum(['usuario', 'gani']), texto: z.string().min(1).max(4_000) }))
    .min(1)
    .max(40),
  tiendaId: z.uuid().nullable().optional(),
});

function dailyLimit(): number {
  const n = Number(process.env.ASISTENTE_LIMITE_DIARIO);
  return Number.isFinite(n) && n > 0 ? n : 120;
}

const fail = (status: number, error: string) => Response.json({ error }, { status });

export async function POST(req: Request) {
  if (!openaiConfigured()) {
    return fail(503, 'Gani todavía no está configurado: falta la clave de OpenAI en el servidor.');
  }

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return fail(401, 'Tu sesión venció. Vuelve a entrar al POS.');

  const { data: profile } = await supabase
    .from('profiles')
    .select('role, is_active, assigned_store_id, full_name')
    .eq('id', user.id)
    .maybeSingle();
  if (!profile || profile.is_active === false || !isAppRole(profile.role)) {
    return fail(403, 'Tu usuario no puede usar a Gani.');
  }
  const role = profile.role;

  let body: z.infer<typeof bodySchema>;
  try {
    const parsed = bodySchema.safeParse(await req.json());
    if (!parsed.success) return fail(400, 'Mensaje inválido.');
    body = parsed.data;
  } catch {
    return fail(400, 'Mensaje inválido.');
  }

  const turns = body.mensajes.slice(-MAX_TURNS);
  const question = turns[turns.length - 1];
  if (question.rol !== 'usuario') return fail(400, 'Falta tu pregunta.');
  if (question.texto.trim().length > MAX_QUESTION) {
    return fail(400, `La pregunta es muy larga (máximo ${MAX_QUESTION} caracteres).`);
  }

  // Tienda: la del empleado es fija; la del dueño, la que tiene abierta (si existe).
  const stores = await activeStores(supabase);
  let storeId: string | null = null;
  if (tieneTiendaFija(role)) {
    storeId = profile.assigned_store_id ?? null;
  } else if (body.tiendaId && stores.some((s) => s.id === body.tiendaId)) {
    storeId = body.tiendaId;
  }
  const storeName = stores.find((s) => s.id === storeId)?.name ?? null;

  // Tope diario por persona.
  const admin = createAdminClient();
  let canLog = true;
  const { count, error: countError } = await admin
    .from('assistant_usage')
    .select('id', { count: 'exact', head: true })
    .eq('profile_id', user.id)
    .gte('created_at', `${caracasToday()}T00:00:00-04:00`);
  if (countError) {
    canLog = false;
    console.warn(
      isMissingTableError(countError)
        ? '[gani] falta db/asistente_02_uso.sql: sin tope diario ni registro de uso'
        : `[gani] no se pudo leer el uso: ${countError.message}`,
    );
  } else if ((count ?? 0) >= dailyLimit()) {
    return fail(429, 'Por hoy ya hiciste muchas preguntas. Gani descansa y vuelve mañana 🐘');
  }

  const tools = toolsForRole(role);
  try {
    const result = await askGani({
      instructions: ganiInstructions({
        role,
        nombre: profile.full_name?.split(' ')[0] ?? null,
        tienda: storeName,
        hoy: caracasToday(),
      }),
      history: turns.map((m) => ({ role: m.rol === 'usuario' ? 'user' : 'assistant', text: m.texto.trim() })),
      tools,
      ctx: {
        db: supabase,
        admin: role === 'owner' ? admin : null,
        profileId: user.id,
        role,
        storeId,
      },
    });

    if (canLog) {
      const { error } = await admin.from('assistant_usage').insert({
        profile_id: user.id,
        channel: 'pos',
        model: result.model,
        input_tokens: result.inputTokens,
        output_tokens: result.outputTokens,
        tool_calls: result.toolCalls,
      });
      if (error) console.warn(`[gani] no se pudo registrar el uso: ${error.message}`);
    }

    return Response.json({ texto: result.text });
  } catch (err) {
    if (err instanceof OpenAI.APIError) {
      console.error(`[gani] OpenAI ${err.status} (${ganiModel()}): ${err.message}`);
      if (err.status === 429) {
        return fail(503, 'Gani no puede responder ahora: se acabó el saldo de OpenAI o hay demasiadas preguntas. Avísale al dueño.');
      }
      if (err.status === 401) return fail(503, 'Gani no puede responder: la clave de OpenAI no es válida.');
      return fail(502, 'Gani no pudo responder. Intenta de nuevo en un momento.');
    }
    console.error('[gani] error:', err instanceof Error ? err.message : err);
    return fail(500, 'Gani tuvo un problema. Intenta de nuevo.');
  }
}
