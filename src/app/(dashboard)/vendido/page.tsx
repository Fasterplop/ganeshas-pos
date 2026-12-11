'use client';

// Vendido y stock (módulo 20), solo el dueño.
//
// Pedido del dueño (2026-12-10): buscar un producto o una línea («bolígrafo
// pro») y ver cuántos se vendieron, cuántos quedan y cuándo se acaba, para
// pedir a tiempo lo que más se vende; y una lista de qué pedir y de lo que no
// se vende.
//
// Las cuentas NO se hacen aquí: las hacen los RPC de
// db/asistente_01_ventas.sql, los mismos que usan Gani y el ChatGPT del
// dueño. Así los tres dan el mismo número. Sin ese SQL, la pantalla dice qué
// archivo falta.

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { usePOSStore } from '@/store/usePOSStore';
import { caracasToday, formatDate } from '@/lib/finanzas/dates';
import { fmtUSD } from '@/lib/finanzas/money';
import { downloadFinWorkbook, finFilename, FMT_INT, FMT_USD, type FinColumn } from '@/lib/finanzas/excel';
import { formatVariant } from '@/lib/productVariant';
import { isMissingFunctionError } from '@/lib/supabaseErrors';

const FALTA_SQL = 'Falta correr db/asistente_01_ventas.sql en Supabase. Hasta entonces esta pantalla no tiene datos.';

interface Tienda { id: string; name: string }

interface VentaRow {
  product_id: string;
  nombre: string;
  codigo: string;
  talla: string | null;
  color: string | null;
  modelo: string | null;
  precio: number;
  vendidos: number;
  stock_aqui: number;
  stock_otra: number;
  por_dia: number;
  dias_alcanza: number | null;
}

interface PedirRow {
  product_id: string;
  nombre: string;
  codigo: string;
  talla: string | null;
  color: string | null;
  vendidos: number;
  stock_aqui: number;
  stock_otra: number;
  por_semana: number;
  dias_alcanza: number;
  pedir: number;
}

interface SinVentaRow {
  product_id: string;
  nombre: string;
  codigo: string;
  talla: string | null;
  color: string | null;
  stock_aqui: number;
  precio: number;
  ultima_venta: string | null;
  total: number;
}

type Periodo = 7 | 30 | 90 | 'fechas';

function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function rpcError(error: { code?: string; message?: string }): string {
  if (isMissingFunctionError(error)) return FALTA_SQL;
  if ((error.message ?? '').includes('NOT_AUTHORIZED')) return 'Solo el dueño puede ver esta pantalla.';
  if ((error.message ?? '').includes('INVALID_PERIOD')) return 'La fecha «desde» va antes que «hasta».';
  return `No se pudo cargar: ${error.message ?? 'error desconocido'}`;
}

/** «Se acaba en»: rojo si es pronto, ámbar si es este mes, verde si sobra. */
function AcabaPill({ dias }: { dias: number | null }) {
  if (dias == null) return <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-500">sin ventas</span>;
  const d = Math.max(0, Math.floor(Number(dias)));
  // 0 = ya no queda (o el stock está en negativo): «agotado», no «0 días».
  const label = d === 0 ? 'agotado' : d > 90 ? 'más de 3 meses' : d === 1 ? '1 día' : `${d} días`;
  const cls = d <= 15
    ? 'border-red-200 bg-red-50 text-red-700'
    : d <= 30
      ? 'border-amber-200 bg-amber-50 text-amber-800'
      : 'border-emerald-200 bg-emerald-50 text-emerald-700';
  return <span className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-semibold ${cls}`}>{label}</span>;
}

function ProductoCell({ r }: { r: { nombre: string; codigo: string; talla: string | null; color: string | null } }) {
  const variant = formatVariant(r.talla, r.color);
  return (
    <div className="min-w-0">
      <div className="font-medium text-slate-800">{r.nombre}{variant ? <span className="font-normal text-slate-500"> · {variant}</span> : null}</div>
      <div className="font-mono text-[11px] text-slate-400">{r.codigo}</div>
    </div>
  );
}

const Chip = ({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) => (
  <button
    type="button"
    onClick={onClick}
    className={`rounded-full border px-3 py-1 text-sm transition ${on ? 'border-teal-700 bg-teal-700 font-semibold text-white' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'}`}
  >
    {children}
  </button>
);

export default function VendidoPage() {
  const supabase = useMemo(() => createClient(), []);
  const currentStore = usePOSStore((s) => s.currentStore);
  const [stores, setStores] = useState<Tienda[]>([]);
  const [tab, setTab] = useState<'buscar' | 'pedir'>('buscar');
  const [ambas, setAmbas] = useState(false);

  // Buscar
  const [texto, setTexto] = useState('');
  const [buscar, setBuscar] = useState('');
  const [periodo, setPeriodo] = useState<Periodo>(30);
  const hoy = caracasToday();
  const [desde, setDesde] = useState(addDays(hoy, -29));
  const [hasta, setHasta] = useState(hoy);
  // Cada respuesta guarda la consulta que la produjo: «cargando» es que la
  // respuesta que hay no es la de la consulta actual.
  const [ventasRes, setVentasRes] = useState<{ key: string; rows: VentaRow[]; error: string | null } | null>(null);

  // Qué pedir
  const [horizonte, setHorizonte] = useState(15);
  const [cubrir, setCubrir] = useState(30);
  const [pedirRes, setPedirRes] = useState<{ key: string; pedir: PedirRow[]; sinVentas: SinVentaRow[]; error: string | null } | null>(null);
  const [verSinVentas, setVerSinVentas] = useState(false);

  useEffect(() => {
    supabase.from('stores').select('id, name').eq('is_active', true).order('name')
      .then(({ data }) => setStores((data ?? []) as Tienda[]));
  }, [supabase]);

  const storeId = ambas ? null : currentStore?.id ?? null;
  const otra = stores.find((s) => s.id !== currentStore?.id);
  const scopeLabel = ambas || !currentStore ? 'Las dos tiendas' : currentStore.name;

  // Debounce de la búsqueda.
  useEffect(() => {
    const t = setTimeout(() => setBuscar(texto.trim()), 350);
    return () => clearTimeout(t);
  }, [texto]);

  const rango = useMemo(() => {
    if (periodo === 'fechas') return { desde, hasta };
    return { desde: addDays(hoy, -(periodo - 1)), hasta: hoy };
  }, [periodo, desde, hasta, hoy]);

  const ventasKey = JSON.stringify([buscar, storeId, rango.desde, rango.hasta]);
  const ventas = ventasRes?.key === ventasKey ? ventasRes.rows : [];
  const errorVentas = ventasRes?.key === ventasKey ? ventasRes.error : null;
  const cargandoVentas = ventasRes?.key !== ventasKey;

  useEffect(() => {
    if (tab !== 'buscar' || (!ambas && !currentStore)) return;
    let cancel = false;
    supabase
      .rpc('ventas_por_producto', {
        p_buscar: buscar || null,
        p_store_id: storeId,
        p_desde: rango.desde,
        p_hasta: rango.hasta,
        p_limite: 100,
      })
      .then(({ data, error }) => {
        if (cancel) return;
        setVentasRes({ key: ventasKey, rows: error ? [] : ((data ?? []) as VentaRow[]), error: error ? rpcError(error) : null });
      });
    return () => { cancel = true; };
  }, [supabase, tab, buscar, storeId, rango, ambas, currentStore, ventasKey]);

  // Qué pedir siempre es de una tienda: la que está abierta.
  const pedirKey = JSON.stringify([currentStore?.id ?? null, horizonte, cubrir]);
  const pedir = pedirRes?.key === pedirKey ? pedirRes.pedir : [];
  const sinVentas = pedirRes?.key === pedirKey ? pedirRes.sinVentas : [];
  const errorPedir = pedirRes?.key === pedirKey ? pedirRes.error : null;
  const cargandoPedir = pedirRes?.key !== pedirKey;

  useEffect(() => {
    if (tab !== 'pedir' || !currentStore) return;
    let cancel = false;
    Promise.all([
      supabase.rpc('que_pedir', { p_store_id: currentStore.id, p_ventana: 30, p_horizonte: horizonte, p_cubrir: cubrir, p_limite: 200 }),
      supabase.rpc('sin_ventas', { p_store_id: currentStore.id, p_dias: 60, p_limite: 300 }),
    ]).then(([p, s]) => {
      if (cancel) return;
      const err = p.error ?? s.error;
      setPedirRes(err
        ? { key: pedirKey, pedir: [], sinVentas: [], error: rpcError(err) }
        : { key: pedirKey, pedir: (p.data ?? []) as PedirRow[], sinVentas: (s.data ?? []) as SinVentaRow[], error: null });
    });
    return () => { cancel = true; };
  }, [supabase, tab, currentStore, horizonte, cubrir, pedirKey]);

  const totalVendidos = ventas.reduce((a, r) => a + r.vendidos, 0);
  const totalQuedan = ventas.reduce((a, r) => a + r.stock_aqui, 0);

  async function excelVentas() {
    const columns: FinColumn[] = [
      { header: 'Producto', key: 'nombre', width: 40 },
      { header: 'Talla / color', key: 'variante', width: 18 },
      { header: 'Código', key: 'codigo', width: 16 },
      { header: 'Precio', key: 'precio', width: 11, numFmt: FMT_USD },
      { header: 'Vendidos', key: 'vendidos', width: 11, numFmt: FMT_INT },
      { header: ambas ? 'Quedan (las dos)' : 'Quedan aquí', key: 'stock_aqui', width: 14, numFmt: FMT_INT },
      ...(ambas ? [] : [{ header: 'Otra tienda', key: 'stock_otra', width: 12, numFmt: FMT_INT }]),
      { header: 'Se acaba en (días)', key: 'dias', width: 17 },
    ];
    await downloadFinWorkbook({
      filename: finFilename(`vendido_${buscar ? buscar.replace(/\W+/g, '-').toLowerCase() : 'ranking'}`, rango.desde, rango.hasta),
      cover: {
        title: 'Vendido y stock',
        periodStart: rango.desde,
        periodEnd: rango.hasta,
        scope: scopeLabel,
        extra: [['Búsqueda', buscar || 'Los más vendidos']],
      },
      sheets: [{
        name: 'Vendido y stock',
        columns,
        rows: ventas.map((r) => ({
          ...r,
          variante: formatVariant(r.talla, r.color),
          precio: Number(r.precio),
          dias: r.dias_alcanza == null ? 'sin ventas' : Math.floor(Number(r.dias_alcanza)),
        })),
        totals: { vendidos: totalVendidos, stock_aqui: totalQuedan },
        note: 'Vendidos = unidades netas (lo devuelto en un cambio de producto resta). «Se acaba en» al ritmo de venta del período.',
      }],
    });
  }

  async function excelPedir() {
    await downloadFinWorkbook({
      filename: finFilename(`que-pedir_${(currentStore?.name ?? '').replace(/\W+/g, '-').toLowerCase()}`, hoy, hoy),
      cover: {
        title: 'Qué pedir',
        scope: currentStore?.name ?? '',
        extra: [['Criterio', `Se acaba en ${horizonte} días o menos, al ritmo de los últimos 30 días; pedir para cubrir ${cubrir} días.`]],
      },
      sheets: [
        {
          name: 'Qué pedir',
          columns: [
            { header: 'Producto', key: 'nombre', width: 40 },
            { header: 'Talla / color', key: 'variante', width: 18 },
            { header: 'Código', key: 'codigo', width: 16 },
            { header: 'Te quedan', key: 'stock_aqui', width: 11, numFmt: FMT_INT },
            { header: 'Otra tienda', key: 'stock_otra', width: 12, numFmt: FMT_INT },
            { header: 'Se venden por semana', key: 'por_semana', width: 19 },
            { header: 'Se acaba en (días)', key: 'dias', width: 17 },
            { header: 'Pedir', key: 'pedir', width: 9, numFmt: FMT_INT },
          ],
          rows: pedir.map((r) => ({ ...r, variante: formatVariant(r.talla, r.color), dias: Math.floor(Number(r.dias_alcanza)) })),
          totals: { pedir: pedir.reduce((a, r) => a + r.pedir, 0) },
        },
        {
          name: 'Sin ventas en 60 días',
          columns: [
            { header: 'Producto', key: 'nombre', width: 40 },
            { header: 'Talla / color', key: 'variante', width: 18 },
            { header: 'Código', key: 'codigo', width: 16 },
            { header: 'Te quedan', key: 'stock_aqui', width: 11, numFmt: FMT_INT },
            { header: 'Precio', key: 'precio', width: 11, numFmt: FMT_USD },
            { header: 'Última venta', key: 'ultima', width: 14 },
          ],
          rows: sinVentas.map((r) => ({ ...r, variante: formatVariant(r.talla, r.color), precio: Number(r.precio), ultima: r.ultima_venta ? formatDate(r.ultima_venta) : 'nunca' })),
          note: sinVentas.length < (sinVentas[0]?.total ?? 0) ? `Se muestran ${sinVentas.length} de ${sinVentas[0]?.total}.` : undefined,
        },
      ],
    });
  }

  return (
    <div className="mx-auto max-w-5xl pb-24 text-slate-700">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-800">Vendido y stock</h1>
          <p className="mt-1 text-sm text-slate-500">Cuánto se vende de cada producto, cuánto queda y qué pedir. {currentStore ? `Tienda abierta: ${currentStore.name}.` : ''}</p>
        </div>
        <div className="flex rounded-xl border border-slate-200 bg-white p-1">
          {(['buscar', 'pedir'] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={`rounded-lg px-4 py-1.5 text-sm font-semibold ${tab === t ? 'bg-teal-700 text-white' : 'text-slate-600 hover:bg-slate-50'}`}
            >
              {t === 'buscar' ? 'Buscar' : 'Qué pedir'}
            </button>
          ))}
        </div>
      </div>

      {tab === 'buscar' && (
        <section className="mt-5">
          <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:flex-row sm:flex-wrap sm:items-center">
            <input
              value={texto}
              onChange={(e) => setTexto(e.target.value)}
              placeholder="Busca un producto o una línea: «bolígrafo pro», un código…"
              className="min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:border-teal-600 focus:outline-none sm:min-w-[260px]"
            />
            <div className="flex flex-wrap items-center gap-2">
              {([7, 30, 90] as const).map((d) => (
                <Chip key={d} on={periodo === d} onClick={() => setPeriodo(d)}>{d} días</Chip>
              ))}
              <Chip on={periodo === 'fechas'} onClick={() => setPeriodo('fechas')}>Fechas</Chip>
            </div>
            {periodo === 'fechas' && (
              <div className="flex items-center gap-2 text-sm text-slate-600">
                <input type="date" value={desde} max={hasta} onChange={(e) => setDesde(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-slate-800" />
                <span>a</span>
                <input type="date" value={hasta} min={desde} max={hoy} onChange={(e) => setHasta(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-slate-800" />
              </div>
            )}
            <label className="flex items-center gap-2 text-sm text-slate-600">
              <input type="checkbox" checked={ambas} onChange={(e) => setAmbas(e.target.checked)} className="h-4 w-4 accent-teal-700" />
              Las dos tiendas
            </label>
          </div>

          {errorVentas ? (
            <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">{errorVentas}</div>
          ) : (
            <div className="mt-4 overflow-hidden rounded-2xl border border-slate-200 bg-white">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2 text-sm text-slate-600">
                <span>
                  {buscar ? <>Resultados para <b>«{buscar}»</b></> : <b>Los más vendidos</b>} · {scopeLabel} · {formatDate(rango.desde)} a {formatDate(rango.hasta)}
                </span>
                <button type="button" onClick={excelVentas} disabled={!ventas.length} className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700 disabled:opacity-40">
                  ⬇ Excel
                </button>
              </div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-[11px] uppercase tracking-wide text-slate-500">
                    <th className="px-4 py-2 text-left">Producto</th>
                    <th className="px-3 py-2 text-right">Vendidos</th>
                    <th className="px-3 py-2 text-right">{ambas ? 'Quedan' : 'Te quedan'}</th>
                    {!ambas && <th className="hidden px-3 py-2 text-right sm:table-cell">{otra?.name ?? 'Otra tienda'}</th>}
                    <th className="px-4 py-2 text-right">Se acaba en</th>
                  </tr>
                </thead>
                <tbody>
                  {cargandoVentas && (
                    <tr><td colSpan={5} className="px-4 py-6 text-center text-slate-400">Cargando…</td></tr>
                  )}
                  {!cargandoVentas && ventas.length === 0 && (
                    <tr><td colSpan={5} className="px-4 py-6 text-center text-slate-400">{buscar ? 'Ningún producto coincide.' : 'No hubo ventas en el período.'}</td></tr>
                  )}
                  {!cargandoVentas && ventas.map((r) => (
                    <tr key={r.product_id} className="border-t border-slate-100">
                      <td className="px-4 py-2"><ProductoCell r={r} /></td>
                      <td className="px-3 py-2 text-right text-base font-bold text-slate-800">{r.vendidos}</td>
                      <td className="px-3 py-2 text-right">{r.stock_aqui}</td>
                      {!ambas && <td className="hidden px-3 py-2 text-right text-slate-500 sm:table-cell">{r.stock_otra}</td>}
                      <td className="px-4 py-2 text-right"><AcabaPill dias={r.dias_alcanza} /></td>
                    </tr>
                  ))}
                  {!cargandoVentas && ventas.length > 1 && buscar && (
                    <tr className="border-t border-slate-200 bg-slate-50 font-semibold text-slate-700">
                      <td className="px-4 py-2">Todos los que coinciden ({ventas.length})</td>
                      <td className="px-3 py-2 text-right">{totalVendidos}</td>
                      <td className="px-3 py-2 text-right">{totalQuedan}</td>
                      {!ambas && <td className="hidden sm:table-cell" />}
                      <td />
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-2 text-xs text-slate-400">
            Vendidos = unidades netas: lo devuelto en un cambio de producto resta. «Se acaba en» supone que se sigue vendiendo al mismo ritmo del período.
          </p>
        </section>
      )}

      {tab === 'pedir' && (
        <section className="mt-5">
          {!currentStore ? (
            <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-600">Elige una tienda para ver qué pedir.</div>
          ) : (
            <>
              <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:flex-row sm:flex-wrap sm:items-center">
                <span className="text-sm text-slate-600">Se acaba en</span>
                {[7, 15, 30].map((d) => <Chip key={d} on={horizonte === d} onClick={() => setHorizonte(d)}>{d} días o menos</Chip>)}
                <span className="text-sm text-slate-600 sm:ml-3">Pedir para cubrir</span>
                {[15, 30, 60].map((d) => <Chip key={d} on={cubrir === d} onClick={() => setCubrir(d)}>{d} días</Chip>)}
              </div>

              {errorPedir ? (
                <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">{errorPedir}</div>
              ) : (
                <>
                  <div className="mt-4 overflow-hidden rounded-2xl border border-slate-200 bg-white">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2 text-sm text-slate-600">
                      <span><b>Qué pedir</b> · {currentStore.name} · al ritmo de los últimos 30 días</span>
                      <button type="button" onClick={excelPedir} disabled={!pedir.length && !sinVentas.length} className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700 disabled:opacity-40">
                        ⬇ Excel para el proveedor
                      </button>
                    </div>
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-[11px] uppercase tracking-wide text-slate-500">
                          <th className="px-4 py-2 text-left">Producto</th>
                          <th className="px-3 py-2 text-right">Te quedan</th>
                          <th className="hidden px-3 py-2 text-right sm:table-cell">Se venden</th>
                          <th className="px-3 py-2 text-right">Se acaba en</th>
                          <th className="px-4 py-2 text-right">Pedir</th>
                        </tr>
                      </thead>
                      <tbody>
                        {cargandoPedir && <tr><td colSpan={5} className="px-4 py-6 text-center text-slate-400">Cargando…</td></tr>}
                        {!cargandoPedir && pedir.length === 0 && (
                          <tr><td colSpan={5} className="px-4 py-6 text-center text-slate-400">Nada se acaba en los próximos {horizonte} días. 🐘</td></tr>
                        )}
                        {!cargandoPedir && pedir.map((r) => (
                          <tr key={r.product_id} className="border-t border-slate-100">
                            <td className="px-4 py-2">
                              <ProductoCell r={r} />
                              {r.stock_otra > 0 && (
                                <div className="mt-0.5 text-[11px] text-teal-700">En {otra?.name ?? 'la otra tienda'} hay {r.stock_otra}: se puede trasladar.</div>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right">{r.stock_aqui}</td>
                            <td className="hidden px-3 py-2 text-right text-slate-500 sm:table-cell">{Number(r.por_semana).toLocaleString('es-VE')} por semana</td>
                            <td className="px-3 py-2 text-right"><AcabaPill dias={r.dias_alcanza} /></td>
                            <td className="px-4 py-2 text-right">
                              <span className="inline-block min-w-[2.5rem] rounded-lg bg-teal-700 px-2 py-0.5 text-center font-bold text-white">{r.pedir}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="mt-4 overflow-hidden rounded-2xl border border-slate-200 bg-white">
                    <button
                      type="button"
                      onClick={() => setVerSinVentas((v) => !v)}
                      className="flex w-full items-center justify-between px-4 py-3 text-left text-sm text-slate-700 hover:bg-slate-50"
                    >
                      <span>
                        <b>Y al revés:</b> {cargandoPedir ? '…' : (sinVentas[0]?.total ?? 0)} productos tienen stock y no se venden desde hace 2 meses. Esos, mejor no pedirlos.
                      </span>
                      <span className="text-slate-400">{verSinVentas ? '▲' : '▼'}</span>
                    </button>
                    {verSinVentas && sinVentas.length > 0 && (
                      <table className="w-full border-t border-slate-200 text-sm">
                        <thead>
                          <tr className="text-[11px] uppercase tracking-wide text-slate-500">
                            <th className="px-4 py-2 text-left">Producto</th>
                            <th className="px-3 py-2 text-right">Te quedan</th>
                            <th className="hidden px-3 py-2 text-right sm:table-cell">Precio</th>
                            <th className="px-4 py-2 text-right">Última venta</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sinVentas.map((r) => (
                            <tr key={r.product_id} className="border-t border-slate-100">
                              <td className="px-4 py-2"><ProductoCell r={r} /></td>
                              <td className="px-3 py-2 text-right">{r.stock_aqui}</td>
                              <td className="hidden px-3 py-2 text-right text-slate-500 sm:table-cell">{fmtUSD(r.precio)}</td>
                              <td className="px-4 py-2 text-right text-slate-500">{r.ultima_venta ? formatDate(r.ultima_venta) : 'nunca'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}
