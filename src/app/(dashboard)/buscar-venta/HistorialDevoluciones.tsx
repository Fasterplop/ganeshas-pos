'use client';

// Historial de devoluciones (módulo 24, pedido del dueño del 2026-12-22).
//
// Se abre con el botón que está junto al título de Buscar venta; el resto de
// esa pantalla no cambia. Lista los cambios de producto de la tienda activa:
// qué devolvió el cliente, qué se llevó y si pagó una diferencia, quedó igual o
// sobró dinero (que queda para la tienda). Se elige el período y se busca por
// producto, código o cliente. Solo lectura.
//
// «Ver venta original» muestra la venta completa dentro de esta misma ventana,
// con «Volver»: no se abre una ventana encima de otra.

import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Search } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import Modal from '@/components/Modal';
import { VentaCompletaContenido } from '@/components/VentaCompleta';
import { leftoverOf, manualDiscountOf } from '@/lib/exchange';
import { formatVariant } from '@/lib/productVariant';
import {
  cambioCoincide,
  fechaVenta,
  fetchCambios,
  fmtUsd,
  nombreMetodo,
  type LineaVenta,
  type VentaCompleta,
} from '@/lib/buscarVenta';

type Rango = 'hoy' | 'ayer' | 'semana' | 'mes' | 'fechas';
const RANGOS: { value: Rango; label: string }[] = [
  { value: 'hoy', label: 'Hoy' },
  { value: 'ayer', label: 'Ayer' },
  { value: 'semana', label: 'Últimos 7 días' },
  { value: 'mes', label: 'Este mes' },
  { value: 'fechas', label: 'Elegir fechas' },
];

/** Tarjetas que se pintan de una vez («Ver más»). */
const POR_PAGINA = 30;

/** Hoy en Caracas, AAAA-MM-DD, y ese día menos n. */
const hoyCaracas = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
const menosDias = (dia: string, n: number) => {
  const d = new Date(`${dia}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};

const num = (x: unknown) => Number(x) || 0;

/** «Jean Mom Azul · 28 · AZUL», con «2 × » delante si son varios. */
const nombreLinea = (l: LineaVenta) => {
  const qty = Math.abs(num(l.quantity));
  const variant = formatVariant(l.products?.talla, l.products?.color);
  return `${qty > 1 ? `${qty} × ` : ''}${l.custom_name || l.products?.name || 'Producto'}${variant ? ` · ${variant}` : ''}`;
};

function Resultado({ v }: { v: VentaCompleta }) {
  const sobro = leftoverOf(v);
  const total = num(v.total_amount);
  if (sobro > 0) return <strong className="text-amber-700">Sobró {fmtUsd(sobro)}: quedó para la tienda</strong>;
  if (total > 0) {
    return <strong className="text-emerald-700">Diferencia cobrada: {fmtUsd(total)} ({nombreMetodo(v.payment_method).toLowerCase()})</strong>;
  }
  return <strong className="text-slate-700">Sin diferencia</strong>;
}

function Tarjeta({ v, conFecha, onVer }: { v: VentaCompleta; conFecha: boolean; onVer: () => void }) {
  const { dia, hora } = fechaVenta(v.created_at);
  const lineas = v.sale_items ?? [];
  const devueltas = lineas.filter((l) => num(l.quantity) < 0);
  const entregadas = lineas.filter((l) => num(l.quantity) > 0);
  const credito = devueltas.reduce((acc, l) => acc - num(l.subtotal), 0);
  const unidades = entregadas.reduce((acc, l) => acc + num(l.quantity), 0);
  const descuento = v.bcv_rate !== undefined ? manualDiscountOf(v, lineas) : 0;
  const canje = num(v.redemption_discount_usd);

  return (
    <li className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <p className="text-sm text-slate-500">
        {conFecha ? `${dia} · ` : ''}{hora} · <strong className="text-teal-700">Cambio</strong>
        {' · '}{v.customers?.full_name || 'Consumidor final'}
        {v.profiles?.full_name ? ` · Atendió: ${v.profiles.full_name}` : ''}
      </p>
      <p className="mt-0.5 text-lg font-bold leading-snug text-slate-900">
        Devolvió: {devueltas.map(nombreLinea).join(', ') || '—'}
      </p>
      <p className="mt-0.5 text-sm text-slate-600">
        Crédito aplicado: {fmtUsd(credito)}
        {descuento > 0 ? ` · Descuento: ${fmtUsd(descuento)}` : ''}
        {canje > 0 ? ` · Canje de puntos: ${fmtUsd(canje)}` : ''}
        {' · '}<Resultado v={v} />
      </p>
      <p className="mt-3 text-sm font-bold text-teal-800">Artículos entregados ({unidades})</p>
      <ul className="divide-y divide-slate-200 border-b border-slate-200 text-sm text-slate-800">
        {entregadas.map((l) => (
          <li key={l.id} className="flex justify-between gap-3 py-1.5">
            <span className="min-w-0">{nombreLinea(l)}</span>
            <span className="shrink-0 tabular-nums">{fmtUsd(num(l.subtotal))}</span>
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={onVer}
        className="mt-3 rounded-lg border-2 border-teal-700 px-4 py-1.5 text-sm font-bold text-teal-700 transition hover:bg-teal-50"
      >
        Ver venta original
      </button>
    </li>
  );
}

function Contenido({ storeId }: { storeId: string }) {
  const supabase = useMemo(() => createClient(), []);
  const [rango, setRango] = useState<Rango>('hoy');
  const [fechas, setFechas] = useState(() => ({ desde: hoyCaracas(), hasta: hoyCaracas() }));
  const [texto, setTexto] = useState('');
  const [visibles, setVisibles] = useState(POR_PAGINA);
  const [verId, setVerId] = useState<string | null>(null);
  const [res, setRes] = useState<{ key: string; cambios: VentaCompleta[]; error: string | null } | null>(null);

  const hoy = hoyCaracas();
  const [desde, hasta] =
    rango === 'hoy' ? [hoy, hoy]
      : rango === 'ayer' ? [menosDias(hoy, 1), menosDias(hoy, 1)]
        : rango === 'semana' ? [menosDias(hoy, 6), hoy]
          : rango === 'mes' ? [`${hoy.slice(0, 7)}-01`, hoy]
            : [fechas.desde, fechas.hasta];
  const valido = !!desde && !!hasta && desde <= hasta;
  const key = `${storeId}|${desde}|${hasta}`;

  useEffect(() => {
    if (!valido) return;
    let cancel = false;
    fetchCambios(supabase, { storeId, desde, hasta }).then((r) => {
      if (!cancel) setRes({ key, ...r });
    });
    return () => { cancel = true; };
  }, [supabase, storeId, desde, hasta, key, valido]);

  if (verId) {
    return (
      <div className="flex flex-col gap-3">
        <button
          type="button"
          onClick={() => setVerId(null)}
          className="inline-flex items-center gap-1.5 self-start text-sm font-semibold text-teal-700 hover:underline"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden /> Volver al historial
        </button>
        <VentaCompletaContenido ventaId={verId} />
      </div>
    );
  }

  const actual = valido && res?.key === key ? res : null;
  const lista = (actual?.cambios ?? []).filter((v) => cambioCoincide(v, texto));
  const campo = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-teal-600';

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2 sm:flex-row">
        <select
          value={rango}
          onChange={(e) => { setRango(e.target.value as Rango); setVisibles(POR_PAGINA); }}
          aria-label="Período"
          className={`${campo} font-semibold`}
        >
          {RANGOS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </select>
        <label className={`${campo} flex min-w-0 flex-1 items-center gap-2 focus-within:border-teal-600`}>
          <Search className="h-4 w-4 shrink-0 text-teal-700" aria-hidden />
          <input
            value={texto}
            onChange={(e) => { setTexto(e.target.value); setVisibles(POR_PAGINA); }}
            placeholder="Buscar por producto, código o cliente"
            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-slate-400"
            autoComplete="off"
          />
        </label>
      </div>

      {rango === 'fechas' && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
          Del
          <input type="date" aria-label="Desde" value={fechas.desde} max={hoy} onChange={(e) => setFechas((f) => ({ ...f, desde: e.target.value }))} className={campo} />
          al
          <input type="date" aria-label="Hasta" value={fechas.hasta} max={hoy} onChange={(e) => setFechas((f) => ({ ...f, hasta: e.target.value }))} className={campo} />
        </div>
      )}

      {!valido ? (
        <p className="py-6 text-center text-sm text-slate-500">Elige una fecha de inicio y una de fin.</p>
      ) : !actual ? (
        <p className="py-6 text-center text-slate-500">Buscando cambios…</p>
      ) : actual.error ? (
        <p className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">{actual.error}</p>
      ) : lista.length === 0 ? (
        <p className="rounded-xl border border-slate-200 bg-slate-50 p-6 text-center text-sm text-slate-500">
          {texto.trim() && actual.cambios.length > 0
            ? 'Ningún cambio de este período coincide con lo que escribiste.'
            : 'No hay cambios de producto en este período.'}
        </p>
      ) : (
        <>
          <p className="text-sm text-slate-500">{lista.length === 1 ? '1 cambio' : `${lista.length} cambios`}</p>
          <ul className="flex flex-col gap-3">
            {lista.slice(0, visibles).map((v) => (
              <Tarjeta key={v.id} v={v} conFecha={desde !== hasta} onVer={() => setVerId(v.id)} />
            ))}
          </ul>
          {lista.length > visibles && (
            <button
              type="button"
              onClick={() => setVisibles((n) => n + POR_PAGINA)}
              className="self-center rounded-lg border border-teal-300 bg-white px-4 py-2 text-sm font-semibold text-teal-700 hover:bg-teal-50"
            >
              Ver {Math.min(POR_PAGINA, lista.length - visibles)} más
            </button>
          )}
        </>
      )}
    </div>
  );
}

export default function HistorialDevoluciones({ isOpen, onClose, storeId }: {
  isOpen: boolean;
  onClose: () => void;
  storeId: string | null;
}) {
  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Historial de devoluciones">
      {storeId
        ? <Contenido key={storeId} storeId={storeId} />
        : <p className="text-slate-500">Elige una tienda en el menú.</p>}
    </Modal>
  );
}
