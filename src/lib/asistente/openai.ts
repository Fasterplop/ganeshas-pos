// Ciclo de Gani con la API de OpenAI (Responses API + llamadas a funciones).
//
// SOLO servidor: usa OPENAI_API_KEY, que nunca lleva NEXT_PUBLIC_.
//
// Sin estado: el navegador manda los últimos mensajes de texto y aquí se arma
// la petición. Entre una ronda y otra (cuando el modelo pide herramientas) se
// devuelve todo lo que el modelo produjo, en orden, con toResponseInputItems;
// con store=false, los bloques de razonamiento viajan cifrados
// (include: reasoning.encrypted_content) para poder reenviarse.
//
// El modelo solo puede llamar a las herramientas que el servidor le pasó
// (las de su rol). Si pide otra, recibe un error, no datos.
import OpenAI from 'openai';
import { z } from 'zod';
import { toResponseInputItems } from 'openai/lib/responses/ResponseInputItems';
import type { ResponseInputItem, FunctionTool } from 'openai/resources/responses/responses';
import type { AsistenteContext, AsistenteTool } from './contexto';
import { zodMessage } from '@/lib/finanzas/agent/params';

/** Modelo por defecto: el más económico de la familia actual que admite funciones. */
export const DEFAULT_MODEL = 'gpt-6-luna';
export const MAX_ROUNDS = 5;
/** Lo que se le pasa al modelo de cada resultado; lo demás se corta. */
const MAX_TOOL_OUTPUT = 14_000;

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface GaniResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
}

export function openaiConfigured(): boolean {
  return Boolean(process.env.OPENAI_API_KEY);
}

export function ganiModel(): string {
  return process.env.OPENAI_MODEL?.trim() || DEFAULT_MODEL;
}

function toFunctionTool(t: AsistenteTool): FunctionTool {
  const parameters = z.toJSONSchema(t.input, { io: 'input' }) as Record<string, unknown>;
  delete parameters.$schema;
  return { type: 'function', name: t.name, description: t.description, parameters, strict: false };
}

async function runTool(tools: AsistenteTool[], ctx: AsistenteContext, name: string, rawArgs: string): Promise<string> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return JSON.stringify({ error: `La herramienta ${name} no está disponible para esta persona.` });
  let args: unknown;
  try {
    args = rawArgs ? JSON.parse(rawArgs) : {};
  } catch {
    return JSON.stringify({ error: 'Los parámetros no son JSON válido.' });
  }
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) return JSON.stringify({ error: `Parámetros inválidos: ${zodMessage(parsed.error)}` });
  try {
    const result = await tool.run(ctx, parsed.data);
    const text = JSON.stringify(result);
    return text.length > MAX_TOOL_OUTPUT ? `${text.slice(0, MAX_TOOL_OUTPUT)}… (resultado cortado)` : text;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[gani] ${name}:`, msg);
    return JSON.stringify({ error: msg });
  }
}

export async function askGani(opts: {
  instructions: string;
  history: ChatTurn[];
  tools: AsistenteTool[];
  ctx: AsistenteContext;
}): Promise<GaniResult> {
  const client = new OpenAI();
  const model = ganiModel();
  const fnTools = opts.tools.map(toFunctionTool);

  let input: ResponseInputItem[] = opts.history.map((m) => ({ role: m.role, content: m.text }));
  let inputTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;

  for (let round = 0; round <= MAX_ROUNDS; round++) {
    const last = round === MAX_ROUNDS;
    const res = await client.responses.create({
      model,
      instructions: opts.instructions,
      input,
      tools: fnTools,
      // En la última ronda ya no se aceptan más herramientas: que responda con lo que tiene.
      tool_choice: last ? 'none' : 'auto',
      parallel_tool_calls: true,
      reasoning: { effort: 'low' },
      store: false,
      include: ['reasoning.encrypted_content'],
      max_output_tokens: 2_000,
    });
    inputTokens += res.usage?.input_tokens ?? 0;
    outputTokens += res.usage?.output_tokens ?? 0;

    const calls = res.output.filter(
      (o): o is Extract<typeof o, { type: 'function_call' }> => o.type === 'function_call',
    );
    if (calls.length === 0 || last) {
      const text = res.output_text?.trim();
      return {
        text: text || 'No pude armar la respuesta. ¿Me lo preguntas de otra forma?',
        model,
        inputTokens,
        outputTokens,
        toolCalls,
      };
    }

    input = [...input, ...toResponseInputItems(res.output)];
    const outputs = await Promise.all(
      calls.map(async (c) => ({
        type: 'function_call_output' as const,
        call_id: c.call_id,
        output: await runTool(opts.tools, opts.ctx, c.name, c.arguments),
      })),
    );
    toolCalls += calls.length;
    input = [...input, ...outputs];
  }

  // No se llega: la última ronda siempre devuelve.
  return { text: 'No pude terminar la respuesta.', model, inputTokens, outputTokens, toolCalls };
}
