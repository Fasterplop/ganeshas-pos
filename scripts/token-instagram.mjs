#!/usr/bin/env node
/**
 * Crea un token nuevo para el asistente de Instagram (/api/instagram/*).
 * No toca la base ni el servidor.
 *
 *   node scripts/token-instagram.mjs
 *
 * El token va directo al portapapeles, para pegarlo en 1Password: no se
 * muestra ni se guarda en ningún archivo. Lo que sale en pantalla es su
 * huella (sha256), la línea que lleva el .env.local del servidor. La huella no
 * sirve para entrar ni para averiguar el token.
 *
 * Cada vez que se ejecuta sale uno distinto. El anterior deja de servir cuando
 * se cambia la línea en el servidor y se recarga el POS.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const token = `gig_${randomBytes(32).toString('base64url')}`;

const copia = spawnSync('clip', { input: token });
if (copia.error || copia.status !== 0) {
  console.error('No se pudo copiar al portapapeles (este script usa clip, de Windows). No se creó ningún token.');
  process.exit(1);
}

console.log('Token copiado al portapapeles. Pégalo ahora en 1Password.\n');
console.log('Línea para el .env.local del servidor:');
console.log(`INSTAGRAM_API_TOKEN_SHA256=${createHash('sha256').update(token, 'utf8').digest('hex')}`);
