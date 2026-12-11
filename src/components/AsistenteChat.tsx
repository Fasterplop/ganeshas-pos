'use client';

// Gani 🐘: el chat del POS, en todas las pantallas del panel y para todos los
// roles. En la computadora se abre con el botón flotante de abajo a la
// derecha; en el teléfono, con «Gani», al final del menú de arriba
// (TopBarMenu), para no tapar la pantalla (pedido del 2026-12-11). Qué puede
// responder lo decide el servidor (/api/asistente) según el rol, no esta pantalla.
//
// La conversación vive solo en esta pestaña (estado de React): no se guarda
// en la base ni en el navegador. Al servidor se le mandan los últimos turnos.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { usePOSStore } from '@/store/usePOSStore';
import { useGaniStore } from '@/store/useGaniStore';
import { GANI_EMOJI, GANI_NAME } from '@/lib/asistente/gani';
import type { AppRole } from '@/lib/roles';

interface Msg {
  rol: 'usuario' | 'gani';
  texto: string;
  error?: boolean;
}

const SUGERENCIAS: Record<AppRole, string[]> = {
  owner: ['¿Qué se me acaba esta semana?', '¿Qué se vendió más este mes?', '¿Cuánto les debo a proveedores esta semana?'],
  cashier: ['¿Cuánto cuesta…?', '¿Hay en la otra tienda…?', '¿Cuántos puntos tiene la cédula…?'],
  vendedor: ['¿Cuánto cuesta…?', '¿Hay en la otra tienda…?', '¿Cuántos puntos tiene la cédula…?'],
  consulta: ['¿Cuánto cuesta…?', '¿Hay en la otra tienda…?', '¿Qué ofertas hay de…?'],
};

const MAX_LEN = 500;

/** **negritas** y saltos de línea; nada de HTML del modelo. */
function renderTexto(texto: string): ReactNode[] {
  return texto.split('\n').map((line, i) => (
    <span key={i} className="block min-h-[0.5em]">
      {line.split(/(\*\*[^*]+\*\*)/g).map((part, j) =>
        part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
          <strong key={j} className="font-semibold text-slate-900">{part.slice(2, -2)}</strong>
        ) : (
          <span key={j}>{part}</span>
        ),
      )}
    </span>
  ));
}

export default function AsistenteChat({ role, nombre }: { role: AppRole; nombre?: string | null }) {
  const currentStore = usePOSStore((s) => s.currentStore);
  // Abierto/cerrado compartido con el menú del teléfono (TopBarMenu).
  const open = useGaniStore((s) => s.open);
  const setOpen = useGaniStore((s) => s.setOpen);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [texto, setTexto] = useState('');
  const [enviando, setEnviando] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [msgs, enviando]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  async function enviar(pregunta: string) {
    const q = pregunta.trim();
    if (!q || enviando) return;
    const historial: Msg[] = [...msgs.filter((m) => !m.error), { rol: 'usuario', texto: q }];
    setMsgs((prev) => [...prev, { rol: 'usuario', texto: q }]);
    setTexto('');
    setEnviando(true);
    try {
      const res = await fetch('/api/asistente', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mensajes: historial.slice(-10).map(({ rol, texto: t }) => ({ rol, texto: t })),
          tiendaId: currentStore?.id ?? null,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { texto?: string; error?: string };
      if (!res.ok || !data.texto) {
        setMsgs((prev) => [...prev, { rol: 'gani', texto: data.error ?? 'Gani no pudo responder. Intenta de nuevo.', error: true }]);
      } else {
        setMsgs((prev) => [...prev, { rol: 'gani', texto: data.texto! }]);
      }
    } catch {
      setMsgs((prev) => [...prev, { rol: 'gani', texto: 'Sin conexión. Revisa el internet e intenta de nuevo.', error: true }]);
    } finally {
      setEnviando(false);
    }
  }

  const saludo = `¡Hola${nombre ? `, ${nombre}` : ''}! Soy ${GANI_NAME} ${GANI_EMOJI}. Un elefante nunca olvida: pregúntame por precios, stock${
    role === 'owner' ? ', ventas, qué pedir o Finanzas' : role === 'consulta' ? ' u ofertas' : ', ofertas o los puntos de un cliente'
  }.`;

  return (
    <div className="print:hidden">
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="fixed bottom-5 right-5 z-40 hidden md:flex items-center gap-2 rounded-full bg-teal-700 px-4 py-3 text-white shadow-lg shadow-teal-900/20 hover:bg-teal-800 active:scale-95 transition"
          aria-label={`Abrir ${GANI_NAME}, el asistente`}
        >
          <span className="text-xl leading-none">{GANI_EMOJI}</span>
          <span className="font-semibold">{GANI_NAME}</span>
        </button>
      )}

      {open && (
        <div
          className="fixed z-50 inset-x-2 bottom-2 top-16 sm:inset-auto sm:bottom-5 sm:right-5 sm:w-[380px] sm:h-[560px] flex flex-col rounded-2xl border border-slate-200 bg-white text-slate-800 shadow-2xl"
          role="dialog"
          aria-label={`${GANI_NAME}, el asistente`}
        >
          <div className="flex items-center gap-3 rounded-t-2xl bg-teal-700 px-4 py-3 text-white">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-white/15 text-xl">{GANI_EMOJI}</span>
            <div className="min-w-0 flex-1">
              <div className="font-bold leading-tight">{GANI_NAME}</div>
              <div className="text-xs text-teal-100 truncate">
                Tu asistente{currentStore ? ` · ${currentStore.name}` : ''}
              </div>
            </div>
            {msgs.length > 0 && (
              <button
                type="button"
                onClick={() => setMsgs([])}
                className="rounded-md px-2 py-1 text-xs text-teal-100 hover:bg-white/10"
                title="Empezar una conversación nueva"
              >
                Nueva
              </button>
            )}
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-full p-1.5 text-teal-100 hover:bg-white/10"
              aria-label="Cerrar"
            >
              ✕
            </button>
          </div>

          <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto bg-slate-50 px-3 py-3">
            <div className="max-w-[88%] rounded-2xl rounded-bl-sm border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700">
              {saludo}
            </div>
            {msgs.length === 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {SUGERENCIAS[role].map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => (s.endsWith('…?') ? (setTexto(s.replace('…?', ' ')), inputRef.current?.focus()) : enviar(s))}
                    className="rounded-full border border-teal-200 bg-white px-3 py-1 text-xs text-teal-800 hover:bg-teal-50"
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
            {msgs.map((m, i) =>
              m.rol === 'usuario' ? (
                <div key={i} className="ml-auto max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-slate-700 px-3 py-2 text-sm text-white">
                  {m.texto}
                </div>
              ) : (
                <div
                  key={i}
                  className={`max-w-[88%] rounded-2xl rounded-bl-sm border px-3 py-2 text-sm ${
                    m.error ? 'border-amber-200 bg-amber-50 text-amber-800' : 'border-slate-200 bg-white text-slate-700'
                  }`}
                >
                  {renderTexto(m.texto)}
                </div>
              ),
            )}
            {enviando && (
              <div className="max-w-[88%] rounded-2xl rounded-bl-sm border border-slate-200 bg-white px-3 py-2 text-sm text-slate-400">
                {GANI_EMOJI} buscando…
              </div>
            )}
          </div>

          <form
            className="flex items-end gap-2 border-t border-slate-200 p-2"
            onSubmit={(e) => {
              e.preventDefault();
              enviar(texto);
            }}
          >
            <textarea
              ref={inputRef}
              value={texto}
              onChange={(e) => setTexto(e.target.value.slice(0, MAX_LEN))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  enviar(texto);
                }
              }}
              rows={1}
              placeholder={`Pregúntale a ${GANI_NAME}…`}
              className="max-h-28 min-h-[40px] flex-1 resize-none rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:border-teal-600 focus:outline-none"
              disabled={enviando}
            />
            <button
              type="submit"
              disabled={enviando || !texto.trim()}
              className="h-10 rounded-xl bg-teal-700 px-4 text-sm font-semibold text-white disabled:opacity-40"
            >
              Enviar
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
