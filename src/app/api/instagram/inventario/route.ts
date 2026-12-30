// GET /api/instagram/inventario?texto=&talla=&color=&limite=&offset=
//
// Precio, oferta y unidades por tienda, para el asistente de Instagram. Solo
// lectura: no hay POST ni PATCH (Next responde 405). README, módulo 26.
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { comprobarAcceso } from '@/lib/instagram/acceso';
import { buscarInventario, LIMITE_MAXIMO, LIMITE_POR_DEFECTO } from '@/lib/instagram/inventario';
import { cleanTerm } from '@/lib/search';

export const dynamic = 'force-dynamic';

const LIMITE_MAL = `debe ser un número entero, de 1 a ${LIMITE_MAXIMO}`;
const OFFSET_MAXIMO = 10_000;
const OFFSET_MAL = `debe ser un número entero, de 0 a ${OFFSET_MAXIMO}`;

const PARAMETROS = z.object({
  texto: z
    .string('escribe el nombre o el código del producto')
    .max(80, 'máximo 80 caracteres')
    .refine((s) => cleanTerm(s).length >= 2, 'escribe al menos 2 letras o números'),
  talla: z.string().max(40, 'máximo 40 caracteres').optional(),
  color: z.string().max(40, 'máximo 40 caracteres').optional(),
  // Pedir más del máximo no es un error: se devuelven 100 y `hay_mas`.
  limite: z.coerce
    .number(LIMITE_MAL)
    .int(LIMITE_MAL)
    .min(1, LIMITE_MAL)
    .default(LIMITE_POR_DEFECTO)
    .transform((n) => Math.min(n, LIMITE_MAXIMO)),
  offset: z.coerce.number(OFFSET_MAL).int(OFFSET_MAL).min(0, OFFSET_MAL).max(OFFSET_MAXIMO, OFFSET_MAL).default(0),
});

function responder(cuerpo: unknown, status = 200) {
  return NextResponse.json(cuerpo, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
    },
  });
}

export async function GET(req: NextRequest) {
  const acceso = comprobarAcceso(req);
  if (!acceso.ok) return responder({ error: acceso.error }, acceso.status);

  // Un parámetro vacío («talla=») cuenta como si no viniera.
  const recibidos = Object.fromEntries(
    [...req.nextUrl.searchParams].map(([k, v]) => [k, v.trim()]).filter(([, v]) => v !== ''),
  );
  const parametros = PARAMETROS.safeParse(recibidos);
  if (!parametros.success) {
    const error = parametros.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    return responder({ error }, 400);
  }

  try {
    return responder(await buscarInventario(parametros.data));
  } catch (err) {
    // El detalle queda en el servidor: al asistente no le sirve.
    console.error('[instagram/inventario]', err instanceof Error ? err.message : err);
    return responder({ error: 'No se pudo consultar el inventario. Intenta de nuevo.' }, 500);
  }
}
