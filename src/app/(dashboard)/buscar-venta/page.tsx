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
// Junto al título, «Historial de devoluciones» abre la lista de los cambios de
// la tienda (HistorialDevoluciones, módulo 24).
//
// La búsqueda la hace el RPC buscar_ventas_por_producto
// (db/buscar_venta_01.sql), que comprueba rol, permiso y tienda. Sin ese SQL,
// la pantalla dice qué archivo falta.

import { useEffect, useMemo, useRef, useState } from 'react';
import { History, RefreshCw, ScanBarcode, X } from 'lucide-react';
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
  fetchFechasOrigen,
  fetchFiadoAbonado,
  fetchReturned,
  fetchSalesFull,
  findProductByCode,
  searchSales,
  type Coincidencia,
  type Periodo,
  type ProductoBuscado,
  type VentaCompleta,
} from '@/lib/buscarVenta';
import HistorialDevoluciones from './HistorialDevoluciones';
import TarjetaVenta from './TarjetaVenta';

interface Item {
  match: Coincidencia;
  venta: VentaCompleta;
}

interface Resultado {
  key: string;
  items: Item[];
  total: number;
  returned: Record<string, number>;
  /** Abonado a cada venta fiada pendiente. */
  abonado: Record<string, number>;
  /** Fecha de la venta original de cada cambio. */
  origen: Record<string, string>;
  error: string | null;
  missing: boolean;
}

type Pagina = Omit<Resultado, 'key'>;

/** Una página de resultados: el RPC, las ventas completas, lo ya devuelto y el desglose. */
async function cargarPagina(
  supabase: SupabaseClient,
  args: { storeId: string; productIds: string[]; periodo: Periodo; cliente: string; desde: number },
): Promise<Pagina> {
  const vacio = { items: [], total: 0, returned: {}, abonado: {}, origen: {} };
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
  const [returned, abonado, origen] = await Promise.all([
    fetchReturned(supabase, lineIds),
    fetchFiadoAbonado(supabase, sales),
    fetchFechasOrigen(supabase, sales),
  ]);
  return { items, total: res.rows[0]?.total ?? 0, returned, abonado, origen, error: null, missing: false };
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
  const [historial, setHistorial] = useState(false);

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
        abonado: { ...prev.abonado, ...pagina.abonado },
        origen: { ...prev.origen, ...pagina.origen },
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
          <div className="mb-1 flex flex-wrap items-center gap-x-4 gap-y-1.5 md:mb-0">
            <h1 className="text-xl font-bold text-slate-800 md:text-2xl">Buscar venta</h1>
            <button
              type="button"
              onClick={() => setHistorial(true)}
              className="inline-flex items-center gap-2 rounded-lg bg-[#0f5c5c] px-3.5 py-1 text-sm font-bold text-white transition hover:bg-[#0a4545]"
            >
              <History className="h-4 w-4" aria-hidden /> Historial de devoluciones
            </button>
          </div>
          <p className="text-sm text-slate-500">
            {currentStore ? <strong className="text-teal-700">{currentStore.name}</strong> : 'Elige una tienda'}
            {' · '}todas las ventas de un producto, sin elegir fechas
          </p>
        </div>
      </div>

      {/* Escanear */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <form onSubmit={onSubmit} className="flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border-2 border-teal-700 bg-white px-3 py-2">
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

          {items.map((it, idx) => (
            <div key={it.venta.id}>
              {idx === primeraParcial && (
                <p className="mb-2 mt-1 text-xs font-bold uppercase tracking-wider text-slate-400">
                  Tienen solo algunos de los {n}
                </p>
              )}
              <TarjetaVenta
                venta={it.venta}
                match={it.match}
                n={n}
                ids={ids}
                returned={actual?.returned ?? {}}
                abonado={actual?.abonado ?? {}}
                fechaOrigen={it.venta.exchange_of_sale_id ? (actual?.origen[it.venta.exchange_of_sale_id] ?? null) : null}
                onCambiar={() => setCambioSaleId(it.venta.id)}
              />
            </div>
          ))}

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

      <HistorialDevoluciones
        isOpen={historial}
        onClose={() => { setHistorial(false); focusInput(); }}
        storeId={storeId}
      />
    </div>
  );
}
