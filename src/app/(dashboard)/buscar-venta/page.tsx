'use client';

// Buscar venta (módulo 23).
//
// Pedido del dueño (2026-12-13): para un cambio de producto, escanear el
// producto que trae el cliente y ver todas las ventas donde se vendió,
// completas, en vez de revisar el historial fecha por fecha. Se pueden
// escanear varios: la venta que los tiene todos sale primero. Cada venta lleva
// «🔁 Cambiar», que abre la misma ventana de cambio del historial
// (ExchangeModal); esta pantalla no registra nada por su cuenta.
//
// La búsqueda la hace el RPC buscar_ventas_por_producto
// (db/buscar_venta_01.sql), que comprueba rol, permiso y tienda. Sin ese SQL,
// la pantalla dice qué archivo falta.

import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, ScanBarcode, X } from 'lucide-react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/client';
import { usePOSStore } from '@/store/usePOSStore';
import CameraScanner, { ScanButton } from '@/components/CameraScanner';
import ExchangeModal from '@/components/ExchangeModal';
import { formatVariant } from '@/lib/productVariant';
import {
  MAX_PRODUCTOS,
  PAGE_SIZE,
  PERIODOS,
  fechaVenta,
  fetchReturned,
  fetchSalesFull,
  findProductByCode,
  fmtUsd,
  metodoDePago,
  searchSales,
  type Coincidencia,
  type Periodo,
  type ProductoBuscado,
  type VentaCompleta,
} from '@/lib/buscarVenta';

interface Item {
  match: Coincidencia;
  venta: VentaCompleta;
}

interface Resultado {
  key: string;
  items: Item[];
  total: number;
  returned: Record<string, number>;
  error: string | null;
  missing: boolean;
}

type Pagina = Omit<Resultado, 'key'>;

/** Una página de resultados: el RPC, las ventas completas y lo ya devuelto. */
async function cargarPagina(
  supabase: SupabaseClient,
  args: { storeId: string; productIds: string[]; periodo: Periodo; cliente: string; desde: number },
): Promise<Pagina> {
  const vacio = { items: [], total: 0, returned: {} };
  const res = await searchSales(supabase, args);
  if (res.error) return { ...vacio, error: res.error, missing: res.missing };
  const { sales, error } = await fetchSalesFull(supabase, res.rows.map((r) => r.sale_id));
  if (error) return { ...vacio, error, missing: false };
  const byId = new Map(sales.map((s) => [s.id, s]));
  const items = res.rows
    .map((match) => ({ match, venta: byId.get(match.sale_id) }))
    .filter((it): it is Item => !!it.venta);
  const lineIds = items.flatMap((it) =>
    (it.venta.sale_items ?? []).filter((l) => Number(l.quantity) > 0).map((l) => l.id));
  const returned = await fetchReturned(supabase, lineIds);
  return { items, total: res.rows[0]?.total ?? 0, returned, error: null, missing: false };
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

export default function BuscarVentaPage() {
  const supabase = useMemo(() => createClient(), []);
  const currentStore = usePOSStore((s) => s.currentStore);
  const storeId = currentStore?.id ?? null;

  const inputRef = useRef<HTMLInputElement>(null);
  const [codigo, setCodigo] = useState('');
  const [productos, setProductos] = useState<ProductoBuscado[]>([]);
  const [aviso, setAviso] = useState<string | null>(null);
  const [buscandoCodigo, setBuscandoCodigo] = useState(false);
  const [camara, setCamara] = useState(false);

  const [periodo, setPeriodo] = useState<Periodo>('todas');
  const [clienteTexto, setClienteTexto] = useState('');
  const [cliente, setCliente] = useState('');

  const [refresh, setRefresh] = useState(0);
  const [res, setRes] = useState<Resultado | null>(null);
  const [cargandoMas, setCargandoMas] = useState(false);
  const [cambioSaleId, setCambioSaleId] = useState<string | null>(null);

  // La lista de ids como texto: una dependencia estable para el efecto.
  const idsKey = productos.map((p) => p.id).join(',');
  const resKey = JSON.stringify([storeId, idsKey, periodo, cliente, refresh]);
  const actual = res?.key === resKey ? res : null;
  const cargando = !!storeId && idsKey !== '' && !actual;

  // El cliente se busca cuando deja de escribir.
  useEffect(() => {
    const t = setTimeout(() => setCliente(clienteTexto.trim()), 300);
    return () => clearTimeout(t);
  }, [clienteTexto]);

  useEffect(() => {
    if (!storeId || idsKey === '') return;
    let cancel = false;
    const key = JSON.stringify([storeId, idsKey, periodo, cliente, refresh]);
    cargarPagina(supabase, { storeId, productIds: idsKey.split(','), periodo, cliente, desde: 0 })
      .then((pagina) => {
        if (!cancel) setRes({ key, ...pagina });
      });
    return () => { cancel = true; };
  }, [supabase, storeId, idsKey, periodo, cliente, refresh]);

  const focusInput = () => setTimeout(() => inputRef.current?.focus(), 0);

  /** Agrega el producto de un código. Devuelve el texto para el visor de la cámara. */
  const agregar = async (raw: string): Promise<string | null> => {
    const code = raw.trim();
    if (!code) return null;
    if (productos.length >= MAX_PRODUCTOS) {
      const msg = `Puedes buscar hasta ${MAX_PRODUCTOS} productos a la vez.`;
      setAviso(msg);
      return `✗ ${msg}`;
    }
    setBuscandoCodigo(true);
    const { product, error } = await findProductByCode(supabase, code);
    setBuscandoCodigo(false);
    if (error) {
      setAviso(`No se pudo buscar el código: ${error}`);
      return '✗ No se pudo buscar';
    }
    if (!product) {
      setAviso(`No hay ningún producto con el código ${code}.`);
      return `✗ No encontrado ${code}`;
    }
    setAviso(null);
    setProductos((prev) => (prev.some((p) => p.id === product.id) ? prev : [...prev, product]));
    return `✓ Agregado ${product.name}`;
  };

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = codigo;
    setCodigo('');
    await agregar(code);
    focusInput();
  };

  const quitar = (id: string) => {
    setProductos((prev) => prev.filter((p) => p.id !== id));
    focusInput();
  };

  const verMas = async () => {
    if (!actual || !storeId) return;
    const key = actual.key;
    setCargandoMas(true);
    const pagina = await cargarPagina(supabase, {
      storeId, productIds: idsKey.split(','), periodo, cliente, desde: actual.items.length,
    });
    setCargandoMas(false);
    setRes((prev) => {
      if (!prev || prev.key !== key) return prev;
      if (pagina.error) return { ...prev, error: pagina.error };
      return {
        ...prev,
        items: [...prev.items, ...pagina.items.filter((it) => !prev.items.some((p) => p.venta.id === it.venta.id))],
        returned: { ...prev.returned, ...pagina.returned },
        total: pagina.total || prev.total,
      };
    });
  };

  const ids = new Set(productos.map((p) => p.id));
  const n = productos.length;
  const items = actual?.items ?? [];
  const primeraParcial = n > 1 ? items.findIndex((it) => it.match.coincidencias < n) : -1;

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 pb-10">
      <CameraScanner
        isOpen={camara}
        onClose={() => { setCamara(false); focusInput(); }}
        onScan={(code) => agregar(code)}
        continuous
        title="Buscar venta"
      />

      {/* Encabezado */}
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-teal-700 text-white">
          <ScanBarcode className="h-5 w-5" aria-hidden />
        </div>
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-slate-800 md:text-2xl">Buscar venta</h1>
          <p className="text-sm text-slate-500">
            {currentStore ? <strong className="text-teal-700">{currentStore.name}</strong> : 'Elige una tienda'}
            {' · '}todas las ventas de un producto, sin elegir fechas
          </p>
        </div>
      </div>

      {/* Escanear */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <form onSubmit={onSubmit} className="flex items-center gap-2">
          <div className="flex flex-1 items-center gap-2 rounded-lg border-2 border-teal-700 bg-white px-3 py-2">
            <ScanBarcode className="h-5 w-5 shrink-0 text-teal-700" aria-hidden />
            <input
              ref={inputRef}
              autoFocus
              value={codigo}
              onChange={(e) => setCodigo(e.target.value)}
              placeholder="Escanea el producto o escribe el código"
              className="min-w-0 flex-1 bg-transparent text-base text-slate-800 outline-none placeholder:text-slate-400"
              autoComplete="off"
              enterKeyHint="search"
            />
            {buscandoCodigo && <span className="text-xs text-slate-400">Buscando…</span>}
          </div>
          <ScanButton onClick={() => setCamara(true)} className="py-2.5" label="Cámara" />
        </form>

        {productos.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {productos.map((p) => {
              const variant = formatVariant(p.talla, p.color);
              return (
                <span key={p.id} className="inline-flex items-center gap-2 rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-1 text-sm">
                  <span className="font-mono text-xs font-bold text-slate-700">{p.sku_barcode}</span>
                  <span className="text-slate-700">{p.name}{variant ? ` · ${variant}` : ''}</span>
                  <button
                    type="button"
                    onClick={() => quitar(p.id)}
                    title="Quitar"
                    aria-label={`Quitar ${p.name}`}
                    className="text-slate-400 hover:text-rose-600"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </span>
              );
            })}
            {productos.length > 1 && (
              <button type="button" onClick={() => { setProductos([]); focusInput(); }} className="text-xs font-semibold text-slate-500 hover:text-rose-600">
                Quitar todos
              </button>
            )}
          </div>
        )}

        {aviso && (
          <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{aviso}</p>
        )}
      </div>

      {/* Filtros */}
      {productos.length > 0 && (
        <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-3 shadow-sm md:flex-row md:items-center">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-slate-600">¿Cuándo lo compró?</span>
            {PERIODOS.map((p) => (
              <Chip key={p.value} on={periodo === p.value} onClick={() => setPeriodo(p.value)}>{p.label}</Chip>
            ))}
          </div>
          <input
            value={clienteTexto}
            onChange={(e) => setClienteTexto(e.target.value)}
            placeholder="🔍 Cliente: nombre o cédula"
            className="min-w-0 rounded-lg border border-slate-300 px-3 py-1.5 text-sm outline-none focus:border-teal-600 md:ml-auto md:w-64"
          />
        </div>
      )}

      {/* Resultados */}
      {!storeId ? (
        <p className="rounded-xl border border-slate-200 bg-white p-6 text-center text-slate-500">Elige una tienda en el menú.</p>
      ) : productos.length === 0 ? (
        <div className="rounded-xl border-2 border-dashed border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Aquí salen <strong className="text-slate-700">las ventas donde se vendió</strong>, de la más reciente a la más vieja,
          cada una con su botón <strong className="text-slate-700">🔁 Cambiar</strong>.
          <br />Si el cliente trae varios productos, escanéalos todos: la venta que los tiene todos sale primero.
        </div>
      ) : cargando ? (
        <p className="py-8 text-center text-slate-500">Buscando ventas…</p>
      ) : actual?.error ? (
        <p className={`rounded-xl border p-4 text-sm ${actual.missing ? 'border-amber-200 bg-amber-50 text-amber-800' : 'border-rose-200 bg-rose-50 text-rose-700'}`}>
          {actual.error}
        </p>
      ) : items.length === 0 ? (
        <p className="rounded-xl border border-slate-200 bg-white p-6 text-center text-slate-500">
          No hay ventas {n > 1 ? 'de estos productos' : 'de este producto'} en {currentStore?.name} con estos filtros.
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between text-sm text-slate-500">
            <span>
              {actual?.total === 1 ? '1 venta' : `${actual?.total ?? items.length} ventas`}
              {actual && actual.total > items.length ? ` · se ven ${items.length}` : ''}
            </span>
            <button type="button" onClick={() => setRefresh((r) => r + 1)} className="inline-flex items-center gap-1 text-teal-700 hover:underline">
              <RefreshCw className="h-3.5 w-3.5" /> Actualizar
            </button>
          </div>

          {items.map((it, idx) => {
            const v = it.venta;
            const { dia, hora } = fechaVenta(v.created_at);
            const lineas = (v.sale_items ?? []).filter((l) => Number(l.quantity) > 0);
            const buscadas = lineas.filter((l) => l.product_id && ids.has(l.product_id));
            const yaCambiada = buscadas.length > 0
              && buscadas.every((l) => (actual?.returned[l.id] ?? 0) >= Number(l.quantity));
            const completa = n > 1 && it.match.coincidencias >= n;
            return (
              <div key={v.id}>
                {idx === primeraParcial && (
                  <p className="mb-2 mt-1 text-xs font-bold uppercase tracking-wider text-slate-400">
                    Tienen solo algunos de los {n}
                  </p>
                )}
                <div className={`grid grid-cols-1 gap-3 rounded-xl border bg-white p-4 shadow-sm md:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto] md:items-center ${
                  completa ? 'border-2 border-emerald-500' : 'border-slate-200'
                } ${yaCambiada ? 'opacity-70' : ''}`}>
                  <div>
                    {completa && (
                      <span className="mb-1 inline-block rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-bold text-emerald-700">✓ Tiene los {n}</span>
                    )}
                    {n > 1 && !completa && (
                      <span className="mb-1 inline-block rounded-full bg-slate-100 px-2 py-0.5 text-xs font-bold text-slate-500">Tiene {it.match.coincidencias} de los {n}</span>
                    )}
                    <div className="font-bold text-slate-800">{dia}</div>
                    <div className="text-sm font-semibold text-slate-500">{hora}</div>
                    <div className="mt-1 text-xs text-slate-500">
                      {v.customers?.full_name || 'Consumidor final'}
                      {metodoDePago(v) ? ` · ${metodoDePago(v)}` : ''}
                    </div>
                    {v.kind === 'exchange' && (
                      <span className="mt-1 inline-block rounded-full bg-sky-50 px-2 py-0.5 text-xs font-semibold text-sky-700">Cambio de producto</span>
                    )}
                  </div>

                  <div className="text-sm">
                    {lineas.map((l) => {
                      const nombre = l.custom_name || l.products?.name || 'Producto';
                      const variant = formatVariant(l.products?.talla, l.products?.color);
                      const devueltas = actual?.returned[l.id] ?? 0;
                      const hl = !!l.product_id && ids.has(l.product_id);
                      return (
                        <div key={l.id} className={`flex justify-between gap-3 ${hl ? '-mx-1 rounded bg-yellow-100 px-1 font-semibold text-slate-900' : 'text-slate-600'}`}>
                          <span className="min-w-0">
                            {l.quantity} × {nombre}{variant ? ` · ${variant}` : ''}
                            {devueltas > 0 && (
                              <span className="ml-1 text-xs font-normal text-slate-500">
                                ({devueltas >= Number(l.quantity) ? 'ya cambiado' : `${devueltas} ya cambiado${devueltas > 1 ? 's' : ''}`})
                              </span>
                            )}
                          </span>
                          <span className="shrink-0">{fmtUsd(Number(l.subtotal))}</span>
                        </div>
                      );
                    })}
                    <div className="mt-1 flex justify-between border-t border-dashed border-slate-300 pt-1 font-bold text-slate-800">
                      <span className="font-semibold text-slate-500">Total</span>
                      <span>{fmtUsd(Number(v.total_amount))}</span>
                    </div>
                  </div>

                  <div className="flex md:justify-end">
                    {yaCambiada ? (
                      <span className="rounded-lg bg-slate-100 px-3 py-2 text-sm font-semibold text-slate-500">Ya se cambió</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setCambioSaleId(v.id)}
                        className="rounded-lg bg-[#0f5c5c] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#0a4545]"
                      >
                        🔁 Cambiar
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

          {actual && actual.total > items.length && (
            <button
              type="button"
              onClick={verMas}
              disabled={cargandoMas}
              className="self-center rounded-lg border border-teal-300 bg-white px-4 py-2 text-sm font-semibold text-teal-700 hover:bg-teal-50 disabled:opacity-50"
            >
              {cargandoMas ? 'Cargando…' : `Ver ${Math.min(PAGE_SIZE, actual.total - items.length)} más`}
            </button>
          )}
        </div>
      )}

      <ExchangeModal
        isOpen={cambioSaleId !== null}
        onClose={() => { setCambioSaleId(null); focusInput(); }}
        initialSaleId={cambioSaleId}
        onDone={() => setRefresh((r) => r + 1)}
      />
    </div>
  );
}
