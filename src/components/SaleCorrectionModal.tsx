'use client';

// Corregir una venta (módulo 21), solo el dueño, desde el Historial.
//
// Esta pantalla solo arma el pedido. Las reglas viven en el RPC correct_sale
// (db/ventas_correccion_01.sql): qué se puede cambiar en cada tipo de venta,
// que el pago dividido cuadre, el recargo de Punto de Venta, los puntos y el
// gasto del cliente, y el registro con el motivo. Aquí se repiten solo para
// no ofrecer lo que el RPC va a rechazar.
//
// Producto o cantidad equivocados no se corrigen aquí: Anular venta devuelve
// el stock y se cobra de nuevo.
//
// En una venta con Cashea o Crediagro el método de la venta queda fijo, pero sí se
// corrige con qué se pagó la inicial, dividida o no
// (db/ventas_correccion_02_inicial_cashea.sql). El monto de la inicial no.
import { useEffect, useMemo, useState } from 'react';
import Modal from '@/components/Modal';
import { createClient } from '@/lib/supabase/client';
import { isMissingFunctionError, isMissingTableError } from '@/lib/supabaseErrors';
import { formatDateTime } from '@/lib/finanzas/dates';
import {
  CASHEA_INITIAL_METHODS,
  CASHEA_INITIAL_SINCE,
  FINANCIERA_LABEL,
  INITIAL_METHOD_COLS,
  casheaInitialOf,
  financieraDe,
  isMissingInitialMethodColumn,
} from '@/lib/cashea';

const INITIAL_KEYS = ['cashea_initial_method', 'cashea_initial_method_2', 'cashea_initial_amount_2'];
const SQL_INICIAL = 'db/ventas_correccion_02_inicial_cashea.sql';

const SIMPLE_METHODS = [
  { value: 'efectivo', label: 'Efectivo' },
  { value: 'zelle', label: 'Zelle' },
  { value: 'pago_movil', label: 'Pago Móvil' },
  { value: 'punto_de_venta', label: 'Punto de Venta' },
];

const METHOD_LABEL: Record<string, string> = {
  efectivo: 'Efectivo',
  zelle: 'Zelle',
  pago_movil: 'Pago Móvil',
  punto_de_venta: 'Punto de Venta',
  cashea: 'Cashea',
  crediagro: 'Crediagro',
  fiado: 'Fiado',
  cambio: 'Cambio',
};

const FIELD_LABEL: Record<string, string> = {
  payment_method: 'Método de pago',
  payment_method_2: 'Segundo método',
  payment_amount_1: 'Monto del método 1',
  payment_amount_2: 'Monto del método 2',
  payment_ref: 'Referencia',
  bcv_rate: 'Tasa BCV',
  customer_id: 'Cliente',
  total_amount: 'Total',
  punto_de_venta_surcharge_usd: 'Recargo Punto de Venta',
  cashea_initial_method: 'Inicial: método',
  cashea_initial_method_2: 'Inicial: 2º método',
  cashea_initial_amount_2: 'Inicial: monto del 2º método',
};

const ERRORS: Record<string, string> = {
  NOT_AUTHORIZED: 'Solo el dueño puede corregir ventas.',
  REASON_REQUIRED: 'Escribe el motivo (al menos 5 letras).',
  NOTHING_TO_CHANGE: 'No cambiaste ningún dato.',
  FIELD_NOT_ALLOWED: 'Ese dato no se puede corregir aquí.',
  SALE_NOT_FOUND: 'La venta ya no existe (quizás se anuló).',
  INVALID_VALUE: 'Algún número no es válido.',
  FIADO_ONLY_REF: 'En un fiado solo se corrige la referencia: lo demás va por los abonos.',
  EXCHANGE_ONLY_REF_RATE: 'En un cambio de producto solo se corrigen la referencia y la tasa.',
  CASHEA_METHOD_LOCKED: 'En una venta con Cashea o Crediagro el método no se cambia. Si se cobró de otra forma, anúlala y cóbrala de nuevo.',
  METHOD_NOT_ALLOWED: 'Ese método no se puede poner corrigiendo.',
  INVALID_TOTAL: 'El total tiene que ser mayor que 0.',
  SALE_HAS_EXCHANGES: 'Esta venta tiene cambios de producto: su total ya no se puede cambiar.',
  TOTAL_ABOVE_ITEMS: 'El total quedaría por encima de lo que valen los productos (más el recargo de Punto de Venta, si aplica). Revisa el total.',
  CASHEA_INITIAL_ABOVE_TOTAL: 'La inicial no puede ser mayor que el total.',
  SPLIT_SAME_METHOD: 'Los dos métodos del pago dividido tienen que ser distintos.',
  SPLIT_MISMATCH: 'Los dos montos del pago dividido tienen que sumar el total.',
  INVALID_RATE: 'La tasa BCV no es válida.',
  REF_TOO_LONG: 'La referencia es muy larga (máximo 50 caracteres).',
  CUSTOMER_REDEEMED: 'Esta venta canjeó puntos del cliente: no se le puede cambiar el cliente.',
  CUSTOMER_NOT_IN_STORE: 'Ese cliente no está registrado en esta tienda. Regístralo primero en Clientes.',
  INITIAL_NOT_CASHEA: 'Esta venta no lleva Cashea ni Crediagro: no tiene inicial que corregir.',
  CASHEA_NO_INITIAL: 'Esta venta no tiene inicial anotada: no hay método que corregir.',
  INITIAL_METHOD_NOT_ALLOWED: 'Elige con qué se pagó la inicial (efectivo, Zelle, pago móvil o Punto de Venta).',
  INITIAL_SPLIT_SAME_METHOD: 'Los dos métodos de la inicial tienen que ser distintos.',
  INITIAL_SPLIT_MISMATCH: 'Los dos montos de la inicial tienen que ser mayores que 0 y sumar la inicial.',
};

interface SaleData {
  id: string;
  created_at: string;
  store_id: string;
  kind?: string | null;
  total_amount: number;
  bcv_rate: number;
  payment_method: string;
  payment_method_2: string | null;
  payment_amount_1: number | null;
  payment_amount_2: number | null;
  payment_ref: string | null;
  customer_id: string | null;
  redemption_points: number | null;
  redemption_discount_usd: number | null;
  punto_de_venta_surcharge_usd: number | null;
  cashea_initial_usd?: number | null;
  cashea_initial_method?: string | null;
  cashea_initial_method_2?: string | null;
  cashea_initial_amount_2?: number | null;
  customers?: { full_name?: string | null } | null;
  sale_items?: { quantity: number; unit_price: number }[];
}

interface Correction {
  id: string;
  corrected_at: string;
  reason: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

const num = (v: string) => (v.trim() === '' || isNaN(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
const money = (v: unknown) => (v == null ? '—' : `$${Number(v).toFixed(2)}`);

function showValue(field: string, v: unknown): string {
  if (v == null || v === '') {
    if (field === 'customer_id') return 'Consumidor final';
    if (field === 'cashea_initial_method') return 'Sin indicar';
    if (field === 'cashea_initial_method_2') return 'No dividida';
    return '—';
  }
  if (field === 'payment_method' || field === 'payment_method_2' || field === 'cashea_initial_method' || field === 'cashea_initial_method_2') {
    return METHOD_LABEL[String(v)] ?? String(v);
  }
  if (field === 'bcv_rate') return `Bs. ${Number(v).toFixed(2)}`;
  if (field === 'payment_ref' || field === 'customer_id') return String(v);
  return money(v);
}

function errorMessage(error: { code?: string; message?: string }, touchesInitial: boolean, conFinanciera: boolean): string {
  if (isMissingFunctionError(error)) return 'Falta correr db/ventas_correccion_01.sql en Supabase.';
  const msg = error.message ?? '';
  // Con la función de antes, las claves de la inicial no existen.
  // Con la de antes del 2026-12-23, Crediagro no cuenta como financiera.
  if (touchesInitial && (msg.includes('FIELD_NOT_ALLOWED') || (conFinanciera && msg.includes('INITIAL_NOT_CASHEA')))) return `Para corregir la inicial falta correr ${SQL_INICIAL} en Supabase.`;
  const code = Object.keys(ERRORS).find((k) => msg.includes(k));
  return code ? ERRORS[code] : `No se pudo corregir: ${msg}`;
}

export default function SaleCorrectionModal({
  saleId,
  onClose,
  onSaved,
}: {
  saleId: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [sale, setSale] = useState<SaleData | null>(null);
  const [history, setHistory] = useState<Correction[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [method, setMethod] = useState('');
  const [split, setSplit] = useState(false);
  const [method2, setMethod2] = useState('');
  const [amt1, setAmt1] = useState('');
  const [ref, setRef] = useState('');
  const [rate, setRate] = useState('');
  const [customer, setCustomer] = useState('');
  // Nombre de un cliente nuevo que se escribió, para confirmar la cédula.
  const [lookup, setLookup] = useState<{ doc: string; name: string | null } | null>(null);
  const [total, setTotal] = useState('');
  // Inicial de Cashea: con qué se pagó. initialCols = false si la base todavía
  // no tiene las columnas (db/cashea_initial_method.sql): entonces no se ofrece.
  const [initialCols, setInitialCols] = useState(true);
  const [iniM1, setIniM1] = useState('');
  const [iniSplit, setIniSplit] = useState(false);
  const [iniM2, setIniM2] = useState('');
  const [iniAmt1, setIniAmt1] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!saleId) return;
    // El padre monta un modal nuevo por venta (key), así que el estado ya
    // arranca limpio: aquí solo se carga.
    let cancel = false;
    (async () => {
      const base = 'id, created_at, store_id, kind, total_amount, bcv_rate, payment_method, payment_method_2, payment_amount_1, payment_amount_2, payment_ref, customer_id, redemption_points, redemption_discount_usd, punto_de_venta_surcharge_usd, cashea_initial_usd, customers (full_name), sale_items (quantity, unit_price)';
      const load = (cols: string) => supabase.from('sales').select(cols).eq('id', saleId).maybeSingle();
      let { data, error } = await load(`${base}, ${INITIAL_METHOD_COLS}`);
      let withInitial = true;
      if (error && isMissingInitialMethodColumn(error)) {
        withInitial = false;
        ({ data, error } = await load(base));
      }
      if (cancel) return;
      if (error || !data) {
        setLoadError(error ? `No se pudo cargar la venta: ${error.message}` : 'La venta ya no existe.');
        return;
      }
      const s = data as unknown as SaleData;
      setSale(s);
      setMethod(s.payment_method);
      setSplit(!!s.payment_method_2);
      setMethod2(s.payment_method_2 ?? '');
      setAmt1(s.payment_amount_1 != null ? String(s.payment_amount_1) : '');
      setRef(s.payment_ref ?? '');
      setRate(String(s.bcv_rate));
      setCustomer(s.customer_id ?? '');
      setTotal(Number(s.total_amount).toFixed(2));
      setInitialCols(withInitial);
      setIniM1(s.cashea_initial_method ?? '');
      setIniSplit(!!s.cashea_initial_method_2);
      setIniM2(s.cashea_initial_method_2 ?? '');
      setIniAmt1(s.cashea_initial_method_2 && s.cashea_initial_amount_2 != null
        ? (casheaInitialOf(s) - Number(s.cashea_initial_amount_2)).toFixed(2)
        : '');

      const { data: corr, error: corrError } = await supabase
        .from('sale_corrections')
        .select('id, corrected_at, reason, before, after')
        .eq('sale_id', saleId)
        .order('corrected_at', { ascending: true });
      if (cancel) return;
      if (!corrError) setHistory((corr ?? []) as Correction[]);
      else if (!isMissingTableError(corrError)) console.warn('[corregir] historial:', corrError.message);
    })();
    return () => { cancel = true; };
  }, [saleId, supabase]);

  // Nombre del cliente nuevo, para confirmar que la cédula es la correcta.
  useEffect(() => {
    if (!sale) return;
    const doc = customer.trim();
    if (!doc || doc === sale.customer_id) return;
    const timer = setTimeout(async () => {
      const { data } = await supabase
        .from('customers')
        .select('full_name')
        .eq('document_id', doc)
        .eq('store_id', sale.store_id)
        .maybeSingle();
      setLookup({ doc, name: data?.full_name ?? null });
    }, 350);
    return () => clearTimeout(timer);
  }, [customer, sale, supabase]);

  const docTyped = customer.trim();
  const customerName: string | null | undefined = !sale || !docTyped
    ? null
    : docTyped === sale.customer_id
      ? sale.customers?.full_name ?? null
      : lookup?.doc === docTyped ? lookup.name : undefined;

  if (!saleId) return null;

  const isFiado = sale?.payment_method === 'fiado';
  const isExchange = sale?.kind === 'exchange';
  const financiera = sale ? financieraDe(sale) : null;
  const conFinanciera = financiera !== null;
  const methodLocked = isFiado || isExchange || conFinanciera;
  const onlyRef = isFiado;
  const lockOthers = isFiado || isExchange;

  const totalNum = num(total);
  const amt1Num = num(amt1);
  const amt2Num = split && totalNum != null && amt1Num != null ? Math.round((totalNum - amt1Num) * 100) / 100 : null;

  // Inicial de Cashea o Crediagro. Solo se corrige el método (o los dos, si se dividió);
  // el monto de la inicial queda como está.
  const initial = sale ? casheaInitialOf(sale) : 0;
  const initialEditable = conFinanciera && !isExchange && initialCols && initial > 0;
  const iniAmt1Num = num(iniAmt1);
  const iniAmt2Num = iniSplit && iniAmt1Num != null ? Math.round((initial - iniAmt1Num) * 100) / 100 : null;
  const iniSplitInvalid = iniSplit && (iniAmt1Num == null || iniAmt1Num <= 0 || iniAmt2Num == null || iniAmt2Num <= 0);
  // Venta de antes de que la caja anotara la inicial (cashea.ts).
  const initialNotRecorded = !!sale && new Date(sale.created_at).toLocaleDateString('en-CA', { timeZone: 'America/Caracas' }) < CASHEA_INITIAL_SINCE;

  // Lo que cambió, con el mismo criterio que el RPC.
  const changes: Record<string, unknown> = {};
  if (sale) {
    if (!methodLocked && method !== sale.payment_method) changes.payment_method = method;
    const newMethod2 = split ? method2 || null : null;
    if (!methodLocked && newMethod2 !== (sale.payment_method_2 ?? null)) changes.payment_method_2 = newMethod2;
    if (split && (amt1Num !== sale.payment_amount_1 || amt2Num !== sale.payment_amount_2 || 'payment_method_2' in changes || totalNum !== Number(sale.total_amount))) {
      changes.payment_amount_1 = amt1Num;
      changes.payment_amount_2 = amt2Num;
    }
    if (initialEditable) {
      const newIniM1 = iniM1 || null;
      const newIniM2 = iniSplit ? iniM2 || null : null;
      const newIniA2 = iniSplit ? iniAmt2Num : null;
      const oldIniA2 = sale.cashea_initial_amount_2 != null ? Number(sale.cashea_initial_amount_2) : null;
      if (newIniM1 !== (sale.cashea_initial_method ?? null)) changes.cashea_initial_method = newIniM1;
      if (newIniM2 !== (sale.cashea_initial_method_2 ?? null)) changes.cashea_initial_method_2 = newIniM2;
      if (newIniA2 !== oldIniA2) changes.cashea_initial_amount_2 = newIniA2;
    }
    if ((ref.trim() || null) !== (sale.payment_ref ?? null)) changes.payment_ref = ref.trim() || null;
    if (!onlyRef && num(rate) !== Number(sale.bcv_rate)) changes.bcv_rate = num(rate);
    if (!lockOthers && (customer.trim() || null) !== (sale.customer_id ?? null)) changes.customer_id = customer.trim() || null;
    if (!lockOthers && totalNum !== Number(sale.total_amount)) changes.total_amount = totalNum;
  }
  const changedKeys = Object.keys(changes).filter((k) => !(k.startsWith('payment_amount') && sale && changes[k] === sale[k as keyof SaleData]));
  const touchesInitial = INITIAL_KEYS.some((k) => k in changes);
  // Lo que el RPC va a rechazar de la inicial, para no ofrecer el botón.
  const initialInvalid = touchesInitial && (!iniM1 || (iniSplit && (!iniM2 || iniSplitInvalid)));

  async function guardar() {
    if (!sale) return;
    setSaving(true);
    setSaveError(null);
    const { error } = await supabase.rpc('correct_sale', {
      p_sale_id: sale.id,
      p_cambios: changes,
      p_motivo: reason.trim(),
    });
    setSaving(false);
    if (error) {
      setSaveError(errorMessage(error, touchesInitial, conFinanciera));
      return;
    }
    onSaved();
  }

  const select = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:border-teal-600 focus:outline-none disabled:bg-slate-100 disabled:text-slate-400';
  const label = 'block text-xs font-semibold uppercase tracking-wide text-slate-500 mb-1';
  // Montos de la inicial dividida: angostos, al lado del método.
  const amountBox = select.replace('w-full', 'w-28 shrink-0');

  return (
    <Modal isOpen onClose={onClose} title="✎ Corregir venta">
      {loadError && <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">{loadError}</div>}
      {!sale && !loadError && <div className="py-6 text-center text-slate-400">Cargando…</div>}
      {sale && (
        <div className="space-y-5 text-slate-700">
          <div className="rounded-xl bg-slate-50 px-4 py-3 text-sm text-slate-600">
            {formatDateTime(sale.created_at)} · Total {money(sale.total_amount)} · {METHOD_LABEL[sale.payment_method] ?? sale.payment_method}
            {sale.payment_method_2 ? ` + ${METHOD_LABEL[sale.payment_method_2] ?? sale.payment_method_2}` : ''}
            {isExchange && <div className="mt-1 text-xs text-slate-500">Es un cambio de producto: solo se corrigen la referencia y la tasa.</div>}
            {isFiado && <div className="mt-1 text-xs text-slate-500">Es un fiado: solo se corrige la referencia. Lo demás va por los abonos.</div>}
            {financiera && <div className="mt-1 text-xs text-slate-500">Lleva {FINANCIERA_LABEL[financiera]}: el método de la venta no se cambia; con qué se pagó la inicial, sí.</div>}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={label}>Método de pago</label>
              <select className={select} value={method} disabled={methodLocked} onChange={(e) => setMethod(e.target.value)}>
                {methodLocked
                  ? <option value={method}>{METHOD_LABEL[method] ?? method}</option>
                  : SIMPLE_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
              {!methodLocked && (
                <label className="mt-2 flex items-center gap-2 text-sm text-slate-600">
                  <input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} className="h-4 w-4 accent-teal-700" />
                  Pago dividido
                </label>
              )}
            </div>
            <div>
              <label className={label}>Referencia</label>
              <input className={select} value={ref} maxLength={50} onChange={(e) => setRef(e.target.value)} placeholder="Sin referencia" />
            </div>

            {split && (
              <>
                <div>
                  <label className={label}>Segundo método</label>
                  <select className={select} value={method2} disabled={methodLocked} onChange={(e) => setMethod2(e.target.value)}>
                    {methodLocked
                      ? <option value={method2}>{METHOD_LABEL[method2] ?? method2}</option>
                      : <>
                          <option value="">Elige…</option>
                          {SIMPLE_METHODS.filter((m) => m.value !== method).map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                        </>}
                  </select>
                </div>
                <div>
                  <label className={label}>Monto del primer método ($)</label>
                  <input className={select} inputMode="decimal" value={amt1} disabled={onlyRef} onChange={(e) => setAmt1(e.target.value)} />
                  <p className="mt-1 text-xs text-slate-500">El segundo método cubre el resto: {money(amt2Num)}</p>
                </div>
              </>
            )}

            {conFinanciera && !isExchange && initialCols && (
              <div className="sm:col-span-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">¿Cómo pagó la inicial? {initial > 0 && <span className="normal-case tracking-normal text-slate-700">· {money(initial)}</span>}</span>
                  {initialEditable && (
                    <label className="flex items-center gap-2 text-sm text-slate-600">
                      <input
                        type="checkbox"
                        checked={iniSplit}
                        onChange={(e) => {
                          setIniSplit(e.target.checked);
                          if (!e.target.checked) { setIniM2(''); setIniAmt1(''); }
                        }}
                        className="h-4 w-4 accent-teal-700"
                      />
                      Inicial dividida
                    </label>
                  )}
                </div>

                {!initialEditable ? (
                  <p className="mt-1 text-xs text-slate-600">
                    Esta venta no tiene inicial anotada{initialNotRecorded ? ' (antes del 7-sep la caja no la anotaba)' : ''}: no hay método que corregir.
                  </p>
                ) : (
                  <div className="mt-2 space-y-2">
                    <div className="flex gap-2">
                      <select
                        className={select}
                        value={iniM1}
                        onChange={(e) => {
                          setIniM1(e.target.value);
                          if (iniM2 === e.target.value) setIniM2('');
                        }}
                      >
                        {!iniM1 && <option value="" disabled>Sin indicar: elige…</option>}
                        {CASHEA_INITIAL_METHODS.map((o) => <option key={o.value} value={o.value}>{o.icon} {o.label}</option>)}
                      </select>
                      {iniSplit && (
                        <input
                          className={amountBox}
                          inputMode="decimal"
                          value={iniAmt1}
                          onChange={(e) => setIniAmt1(e.target.value)}
                          placeholder="$ 0.00"
                          aria-label="Monto del primer método de la inicial"
                        />
                      )}
                    </div>
                    {iniSplit && (
                      <>
                        <div className="flex gap-2">
                          <select className={select} value={iniM2} onChange={(e) => setIniM2(e.target.value)}>
                            <option value="" disabled>Segundo método…</option>
                            {CASHEA_INITIAL_METHODS.filter((o) => o.value !== iniM1).map((o) => <option key={o.value} value={o.value}>{o.icon} {o.label}</option>)}
                          </select>
                          <input className={amountBox} value={iniAmt2Num != null ? iniAmt2Num.toFixed(2) : ''} readOnly disabled aria-label="Monto del segundo método de la inicial" />
                        </div>
                        <p className={`text-xs ${iniSplitInvalid && iniAmt1 !== '' ? 'text-red-600' : 'text-slate-500'}`}>
                          {iniSplitInvalid && iniAmt1 !== ''
                            ? `El monto del primer método tiene que ser mayor que $0 y menor que ${money(initial)}.`
                            : `Escribe cuánto fue por el primer método; el segundo cubre el resto de los ${money(initial)}.`}
                        </p>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            <div>
              <label className={label}>Total ($)</label>
              <input className={select} inputMode="decimal" value={total} disabled={lockOthers} onChange={(e) => setTotal(e.target.value)} />
            </div>
            <div>
              <label className={label}>Tasa BCV (Bs.)</label>
              <input className={select} inputMode="decimal" value={rate} disabled={onlyRef} onChange={(e) => setRate(e.target.value)} />
            </div>
            <div className="sm:col-span-2">
              <label className={label}>Cliente (cédula)</label>
              <input
                className={select}
                value={customer}
                disabled={lockOthers || (Number(sale.redemption_points) || 0) > 0}
                onChange={(e) => setCustomer(e.target.value.toUpperCase())}
                placeholder="Vacío = Consumidor final. Ej: V-12345678"
              />
              <p className="mt-1 text-xs text-slate-500">
                {(Number(sale.redemption_points) || 0) > 0
                  ? 'Esta venta canjeó puntos: el cliente no se puede cambiar.'
                  : docTyped
                    ? customerName === undefined ? 'Buscando…' : customerName ?? 'No está registrado en esta tienda.'
                    : 'Consumidor final.'}
                {' '}Los puntos y el gasto pasan solos al cliente correcto.
              </p>
            </div>
          </div>

          {changedKeys.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-slate-200">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <tr><th className="px-3 py-2 text-left">Dato</th><th className="px-3 py-2 text-left">Decía</th><th className="px-3 py-2 text-left">Queda</th></tr>
                </thead>
                <tbody>
                  {changedKeys.map((k) => (
                    <tr key={k} className="border-t border-slate-100">
                      <td className="px-3 py-2 text-slate-700">{FIELD_LABEL[k] ?? k}</td>
                      <td className="px-3 py-2 text-slate-400 line-through">{showValue(k, sale[k as keyof SaleData])}</td>
                      <td className="px-3 py-2 font-semibold text-emerald-700">{showValue(k, changes[k])}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div>
            <label className={label}>Motivo (obligatorio)</label>
            <textarea
              className={`${select} min-h-[64px]`}
              value={reason}
              maxLength={300}
              onChange={(e) => setReason(e.target.value)}
              placeholder={conFinanciera
                ? 'Ej: La inicial se pagó en efectivo, no por pago móvil.'
                : 'Ej: La cajera marcó pago móvil y el cliente pagó por Zelle.'}
            />
          </div>

          {saveError && <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{saveError}</div>}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-500">¿Producto o cantidad equivocados? Usa Anular venta: devuelve el stock y se cobra de nuevo.</p>
            <div className="flex gap-2">
              <button type="button" onClick={onClose} className="rounded-lg px-4 py-2 text-sm text-slate-600 hover:bg-slate-100">Cancelar</button>
              <button
                type="button"
                onClick={guardar}
                disabled={saving || changedKeys.length === 0 || initialInvalid || reason.trim().length < 5}
                className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
              >
                {saving ? 'Guardando…' : 'Guardar corrección'}
              </button>
            </div>
          </div>

          {history.length > 0 && (
            <div className="border-t border-slate-200 pt-4">
              <h3 className="mb-2 text-sm font-bold text-slate-700">Correcciones anteriores</h3>
              <ul className="space-y-2">
                {history.map((h) => (
                  <li key={h.id} className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
                    <div className="font-semibold text-slate-700">✎ {formatDateTime(h.corrected_at)} · {h.reason}</div>
                    {Object.keys(h.after).map((k) => (
                      <div key={k}>
                        {FIELD_LABEL[k] ?? k}: <span className="line-through text-slate-400">{showValue(k, h.before[k])}</span> → <b>{showValue(k, h.after[k])}</b>
                      </div>
                    ))}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
