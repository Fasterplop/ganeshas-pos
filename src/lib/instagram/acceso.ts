// Token del asistente de Instagram (/api/instagram/*).
//
// Es exclusivo de ese asistente: no es una sesión del POS ni un token de
// Finanzas (gfin_…), y ninguno de esos sirve aquí. En el servidor solo está su
// sha256, en INSTAGRAM_API_TOKEN_SHA256: quien lea ese archivo no obtiene el
// token. Se crea con scripts/token-instagram.mjs; para anularlo se cambia o se
// quita la variable y se recarga el POS.
//
// NUNCA loguear el token ni el encabezado Authorization.
import { createHash, timingSafeEqual } from 'crypto';

export type Acceso = { ok: true } | { ok: false; status: 401 | 503; error: string };

export function comprobarAcceso(req: Request): Acceso {
  const guardado = (process.env.INSTAGRAM_API_TOKEN_SHA256 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(guardado)) {
    return { ok: false, status: 503, error: 'El acceso del asistente no está configurado en el servidor.' };
  }

  const token = /^Bearer\s+(\S+)$/i.exec((req.headers.get('authorization') ?? '').trim())?.[1];
  const recibido = createHash('sha256').update(token ?? '', 'utf8').digest();
  if (!token || !timingSafeEqual(recibido, Buffer.from(guardado, 'hex'))) {
    return { ok: false, status: 401, error: 'Falta el token o no es válido.' };
  }
  return { ok: true };
}
