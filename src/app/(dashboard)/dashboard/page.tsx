'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createClient } from '@/lib/supabase/client';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import Modal from '@/components/Modal';
import CasheaLogo from '@/components/CasheaLogo';
import CrediagroLogo from '@/components/CrediagroLogo';
import { fetchCrediagroEnabled } from '@/lib/crediagro';
import LoyaltySettingsCard from '@/components/LoyaltySettingsCard';
import { usePOSStore } from '@/store/usePOSStore'; // <-- 1. Importamos el contexto
import { deleteSaleAction } from './actions';
import ExcelJS from 'exceljs';
import { ChevronDown, Eye, Maximize2 } from 'lucide-react';
import { formatVariant } from '@/lib/productVariant';
import { isMissingColumnError, isMissingTableError } from '@/lib/supabaseErrors';
import {
  CASHEA_INITIAL_NO_METHOD,
  FINANCIERA_LABEL,
  INITIAL_METHOD_COLS,
  addCasheaInitialByMethod,
  casheaInitialByMethodList,
  casheaInitialMethodLabel,
  casheaInitialMethodText,
  casheaInitialOf,
  casheaInitialParts,
  casheaLeg,
  financieraDe,
  isMissingInitialMethodColumn,
} from '@/lib/cashea';
import ExchangeModal from '@/components/ExchangeModal';
import SaleCorrectionModal from '@/components/SaleCorrectionModal';
import VentaCompletaModal from '@/components/VentaCompleta';
import {
  EXCHANGE_NO_DIFF_METHOD,
  exchangeCounts,
  isExchange,
  isMissingExchangeColumn,
  isMissingLeftoverColumn,
  leftoverOf,
  manualDiscountOf,
} from '@/lib/exchange';
import { FIADO_CHANGED_EVENT } from '@/lib/fiado';

// Venta fiada (db/fiado_01_enum.sql): cuenta como venta del día, pero su dinero
// NO entró en caja. Lo que entra son sus abonos (`fiado_payments`), el día que
// se cobran y en su método.
const FIADO_METHOD = 'fiado';

// PostgREST corta cada respuesta en 1000 filas (y trunca en silencio): las
// consultas de ventas se paginan con .range() de a SALES_PAGE.
const SALES_PAGE = 1000;
// Fila de `sales` tal como la devuelve PostgREST (el proyecto no tiene tipos
// generados de la BD; los campos se leen con Number()/casts puntuales).
type SaleRow = Record<string, unknown>;

// Icono de "inicial de Cashea": el logo de Cashea con una mini insignia de
// tienda (🏪) en la esquina, para distinguirlo de "Ventas con Cashea".
const CasheaInicialIcon = ({ className = 'w-9 h-9' }: { className?: string }) => (
  <div className={`relative shrink-0 ${className}`}>
    <CasheaLogo className="w-full h-full rounded-lg" />
    <span className="absolute -bottom-1 -right-1 w-4.5 h-4.5 rounded-full bg-white border border-amber-300 text-[10px] leading-none flex items-center justify-center shadow-sm">
      🏪
    </span>
  </div>
);

// Nombre legible de un método de pago ('punto_de_venta' -> 'punto de venta')
const prettyMethod = (m?: string | null) => (m ? m.replace(/_/g, ' ') : '');

// Texto del/los método(s) de pago de una venta (usado en el Excel).
// Pago simple: "punto de venta". Pago dividido: "efectivo ($50.00), cashea ($80.00)".
const paymentToText = (sale: any) => {
  // Cambio de producto sin diferencia de precio: no hubo cobro. Si sobró
  // dinero, se dice cuánto quedó para la tienda (no suma en ninguna columna).
  if (sale.payment_method === EXCHANGE_NO_DIFF_METHOD) {
    const sobro = leftoverOf(sale);
    return sobro > 0 ? `sin diferencia (cambio), $${sobro.toFixed(2)} para la tienda` : 'sin diferencia (cambio)';
  }
  if (sale.payment_method === FIADO_METHOD) return 'Fiado';
  const m1 = prettyMethod(sale.payment_method) || 'N/A';
  if (!sale.payment_method_2) return m1;
  const a1 = Number(sale.payment_amount_1) || 0;
  const a2 = Number(sale.payment_amount_2) || 0;
  return `${m1} ($${a1.toFixed(2)}), ${prettyMethod(sale.payment_method_2)} ($${a2.toFixed(2)})`;
};

// Métodos de pago que se muestran en el desglose de "Ventas de Hoy"
// (mismos valores del enum que usa el POS). El orden es el de la lista.
// icon: emoji, o un nodo React (Cashea usa su logo oficial).
const PAYMENT_METHODS: { key: string; label: string; icon: ReactNode; iconBg: string; bar: string; text: string }[] = [
  { key: 'efectivo',       label: 'Efectivo',       icon: '💵', iconBg: 'bg-emerald-100', bar: 'bg-emerald-600', text: 'text-emerald-700' },
  { key: 'punto_de_venta', label: 'Punto de Venta', icon: '💳', iconBg: 'bg-blue-100',    bar: 'bg-blue-500',    text: 'text-blue-600' },
  { key: 'zelle',          label: 'Zelle',          icon: '🔄', iconBg: 'bg-purple-100',  bar: 'bg-purple-500',  text: 'text-purple-600' },
  { key: 'pago_movil',     label: 'Pago Móvil',     icon: '📱', iconBg: 'bg-indigo-100',  bar: 'bg-indigo-500',  text: 'text-indigo-600' },
  { key: 'cashea',         label: 'Cashea (Procesado)', icon: <CasheaLogo className="w-9 h-9 rounded-lg" />, iconBg: '', bar: 'bg-amber-400', text: 'text-amber-600' },
  // Solo si la tienda cobra con Crediagro (o ya cobró hoy): ver showCrediagro.
  { key: 'crediagro',      label: 'Crediagro (Procesado)', icon: <CrediagroLogo className="w-9 h-9 rounded-lg" />, iconBg: '', bar: 'bg-green-500', text: 'text-green-700' },
];
// La inicial de Cashea suma en el método con que se pagó (Pago Móvil, Punto…,
// db/cashea_initial_method.sql). Esta fila solo junta la inicial SIN método:
// ventas de antes de que la caja lo preguntara (o si falta la migración). Va
// justo debajo de "Cashea (Procesado)" y solo aparece si es mayor que 0, para
// que el desglose siga sumando el total del día.
const CASHEA_INITIAL_ROW: (typeof PAYMENT_METHODS)[number] = {
  key: 'cashea_inicial', label: 'Inicial Cashea (sin método)', icon: <CasheaInicialIcon />, iconBg: '', bar: 'bg-amber-600', text: 'text-amber-700',
};

// Suma el monto de una venta al acumulado por método de pago.
// Pago simple: todo el total al método. Pago dividido: cada parte a su método.
const addSaleToBreakdown = (acc: Record<string, number>, sale: any) => {
  // Un cambio sin diferencia no movió dinero: no crea una fila "$0.00" en el desglose.
  if (sale.payment_method === EXCHANGE_NO_DIFF_METHOD) return;
  // Un fiado no trajo dinero al venderse: sus abonos se suman aparte, en su
  // método (ver todayAbonosByMethod). Sin esto saldría una fila «fiado».
  if (sale.payment_method === FIADO_METHOD) return;
  if (sale.payment_method_2) {
    const a1 = Number(sale.payment_amount_1) || 0;
    const a2 = Number(sale.payment_amount_2) || 0;
    acc[sale.payment_method] = (acc[sale.payment_method] || 0) + a1;
    acc[sale.payment_method_2] = (acc[sale.payment_method_2] || 0) + a2;
  } else {
    const m = sale.payment_method || 'otro';
    acc[m] = (acc[m] || 0) + (Number(sale.total_amount) || 0);
  }
};

// casheaLeg / casheaInitialOf: en src/lib/cashea.ts, compartidos con la
// pestaña Cashea de Finanzas para que los dos sumen igual.

// Columnas opcionales de `sales` que dependen de migraciones aplicadas a mano:
//   cashea       -> sales.cashea_initial_usd (db/cashea_initial.sql)
//   casheaMethod -> cómo se pagó la inicial (db/cashea_initial_method.sql)
//   exchange     -> sales.kind / exchange_of_sale_id, sale_items.source_sale_item_id
//                   (db/exchange_02_schema_and_rpc.sql)
//   fiado        -> sales.fiado_paid_at (db/fiado_02_schema.sql)
//   leftover     -> sales.exchange_leftover_usd (db/exchange_03_discount.sql)
type ColFlags = { cashea: boolean; casheaMethod: boolean; exchange: boolean; fiado: boolean; leftover: boolean };
const DEFAULT_FLAGS: ColFlags = { cashea: true, casheaMethod: true, exchange: true, fiado: true, leftover: true };

// Ejecuta un select y, si la BD todavía no tiene alguna de esas columnas,
// reintenta sin ella (cada reintento apaga un flag, así que termina siempre).
// Devuelve también los flags con los que se logró la consulta.
async function selectWithFallback(
  initial: ColFlags,
  run: (flags: ColFlags) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>,
): Promise<{ data: unknown; error: { code?: string; message?: string } | null; flags: ColFlags }> {
  let flags = { ...initial };
  for (;;) {
    const res = await run(flags);
    if (res.error && flags.leftover && isMissingLeftoverColumn(res.error)) {
      console.warn('[dashboard] sales.exchange_leftover_usd no existe aún (aplicar db/exchange_03_discount.sql); historial sin lo que sobró en los cambios.');
      flags = { ...flags, leftover: false };
      continue;
    }
    if (res.error && flags.fiado && isMissingColumnError(res.error, 'fiado_paid_at')) {
      console.warn('[dashboard] sales.fiado_paid_at no existe aún (aplicar db/fiado_02_schema.sql); historial sin estado de fiado.');
      flags = { ...flags, fiado: false };
      continue;
    }
    if (res.error && flags.exchange && isMissingExchangeColumn(res.error)) {
      console.warn('[dashboard] columnas de cambios de producto no existen aún (aplicar db/exchange_02_schema_and_rpc.sql); historial sin cambios.');
      flags = { ...flags, exchange: false };
      continue;
    }
    if (res.error && flags.casheaMethod && isMissingInitialMethodColumn(res.error)) {
      console.warn('[dashboard] columnas del método de la inicial de Cashea no existen aún (aplicar db/cashea_initial_method.sql); iniciales sin método.');
      flags = { ...flags, casheaMethod: false };
      continue;
    }
    if (res.error && flags.cashea && isMissingColumnError(res.error, 'cashea_initial_usd')) {
      console.warn('[dashboard] sales.cashea_initial_usd no existe aún (aplicar db/cashea_initial.sql); historial sin inicial de Cashea.');
      flags = { ...flags, cashea: false };
      continue;
    }
    return { data: res.data, error: res.error, flags };
  }
}

// Columnas del historial y del export (ver ColFlags para las opcionales).
const historySelect = (flags: ColFlags) => `
  id,
  created_at,
  total_amount,
  redemption_discount_usd,
  punto_de_venta_surcharge_usd,
  ${flags.cashea ? 'cashea_initial_usd,' : ''}
  ${flags.cashea && flags.casheaMethod ? `${INITIAL_METHOD_COLS},` : ''}
  ${flags.exchange ? 'kind, exchange_of_sale_id,' : ''}
  ${flags.fiado ? 'fiado_paid_at,' : ''}
  ${flags.leftover ? 'exchange_leftover_usd,' : ''}
  bcv_rate,
  payment_method,
  payment_ref,
  payment_method_2,
  payment_amount_1,
  payment_amount_2,
  customers (full_name),
  profiles (full_name),
  sale_items (
    id,
    product_id,
    quantity,
    unit_price,
    custom_name,
    ${flags.exchange ? 'source_sale_item_id,' : ''}
    products (name, sku_barcode, talla, color)
  )
`;

// Línea de venta tal como la trae historySelect.
type HistoryItem = {
  id?: string;
  product_id?: string | null;
  quantity?: unknown;
  unit_price?: unknown;
  custom_name?: string | null;
  products?: { name?: string | null; sku_barcode?: string | null; talla?: string | null; color?: string | null } | null;
};

const itemName = (item: HistoryItem) => item.custom_name || item.products?.name || 'Desconocido';

// Código de la línea. Los productos rápidos (⚡, sin product_id) se escriben a
// mano en la caja y no tienen código ni talla guardados: se dice para que no
// parezca que falta un dato.
const itemCode = (item: HistoryItem) =>
  item.products?.sku_barcode?.trim() || (item.product_id ? '' : 'sin código');

// Texto de una línea en la celda "Productos comprados" del Excel:
// «1x TRAJE DE BAÑO CARTER (9MESES · LIMON) · Cód. ROP-881422».
const itemExcelText = (item: HistoryItem) => {
  const qty = Number(item.quantity) || 0;
  const variant = formatVariant(item.products?.talla, item.products?.color);
  const code = item.products?.sku_barcode?.trim();
  const base = `${qty < 0 ? `↩ ${-qty}x` : `${qty}x`} ${itemName(item)}`
    + (variant ? ` (${variant})` : '')
    + (code ? ` · Cód. ${code}` : item.product_id ? '' : ' · sin código');
  return qty < 0 ? `${base} (devuelto)` : base;
};

// Ancho de la columna "Productos comprados" del Excel (cada línea ahora lleva
// también la talla y el código).
const PRODUCTS_COL_WIDTH = 58;

// Renglones que ocupa un texto en una celda con ajuste de texto de `width`
// (ancho de columna de Excel). Las mayúsculas son más anchas que el "0" con
// el que Excel mide el ancho, de ahí el 0.85: mejor una fila holgada que una
// que esconda la última línea.
const wrappedLines = (text: string, width: number) =>
  text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / (width * 0.85))), 0);

// Encabezado de una hoja del Excel: azul oscuro, letra blanca y en negrita.
const styleHeaderRow = (ws: ExcelJS.Worksheet) => {
  const headerRow = ws.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  headerRow.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  headerRow.height = 30;
  headerRow.eachCell(cell => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3864' } };
    cell.border = { bottom: { style: 'thin', color: { argb: 'FF334155' } } };
  });
};

// Consulta `.in()` por lotes: 100 ventas × varias líneas superan el largo de URL cómodo.
const IN_CHUNK = 100;
const chunks = <T,>(arr: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

// Lo que necesita la ficha de "referencia de pago completa" del historial.
type RefSale = {
  created_at: string;
  payment_ref: string | null;
  total_amount: number | string;
  customers?: { full_name?: string | null } | null;
};

// Cantidad total de artículos vendidos en una venta.
const saleItemCount = (sale: any) =>
  sale.sale_items?.reduce((acc: number, it: any) => acc + (it.quantity || 0), 0) || 0;

export default function DashboardPage() {
  const supabase = createClient();
  const { currentStore } = usePOSStore(); // <-- 2. Obtenemos la tienda activa
  
  const [loading, setLoading] = useState(true);
  // Tienda cuyas métricas ya se cargaron una vez (ver fetchDashboardData).
  const loadedStoreRef = useRef<string | null>(null);
  const [role, setRole] = useState<string>('');

  // Estados para métricas principales
  const [todayUSD, setTodayUSD] = useState(0);
  const [todayVES, setTodayVES] = useState(0);
  const [todayTx, setTodayTx] = useState(0);
  const [todayByMethod, setTodayByMethod] = useState<Record<string, number>>({});
  // Iniciales de Cashea cobradas hoy en tienda (suma de sales.cashea_initial_usd).
  const [todayCasheaInitial, setTodayCasheaInitial] = useState(0);
  // Esas iniciales repartidas por el método con que se pagaron
  // (CASHEA_INITIAL_NO_METHOD = ventas sin método, de antes de la migración).
  const [todayInitialByMethod, setTodayInitialByMethod] = useState<Record<string, number>>({});
  // Lo mismo para Crediagro, aparte: cada financiera con sus iniciales.
  const [todayCrediagroInitial, setTodayCrediagroInitial] = useState(0);
  const [todayCrediagroInitialByMethod, setTodayCrediagroInitialByMethod] = useState<Record<string, number>>({});
  // ¿Esta tienda cobra con Crediagro? (interruptor de Usuarios)
  const [crediagroEnabled, setCrediagroEnabled] = useState(false);
  // Cambios de producto registrados hoy (no cuentan como transacciones de venta).
  const [todayExchanges, setTodayExchanges] = useState(0);
  // Fiado (db/fiado_02_schema.sql): lo vendido fiado hoy (no entró en caja) y
  // los abonos cobrados hoy (sí entraron, en su método; también los de fiados
  // de otros días). Sin el SQL aplicado quedan en 0 y Reportes queda como antes.
  const [todayFiadoSold, setTodayFiadoSold] = useState(0);
  const [todayAbonos, setTodayAbonos] = useState(0);
  const [todayAbonosByMethod, setTodayAbonosByMethod] = useState<Record<string, number>>({});
  // Lo que deben los clientes (solo para quien puede fiar), con la tienda a la
  // que corresponde: al cambiar de tienda no se muestra el de la anterior.
  // El desglose por método de pago va cerrado: ocupa mucho y empuja el historial hacia abajo.
  const [showBreakdown, setShowBreakdown] = useState(false);

  const [thisWeekUSD, setThisWeekUSD] = useState(0);
  const [weekGrowth, setWeekGrowth] = useState(0);
  
  const [thisMonthUSD, setThisMonthUSD] = useState(0);
  const [monthGrowth, setMonthGrowth] = useState(0);

  // Estados para listas de Top 50
  const [topCustomers, setTopCustomers] = useState<any[]>([]);
  const [topProducts, setTopProducts] = useState<any[]>([]);
  
  // Estados para Modales de "Ver más"
  const [isProductsModalOpen, setIsProductsModalOpen] = useState(false);
  const [isCustomersModalOpen, setIsCustomersModalOpen] = useState(false);

  // Rango de fechas para el GRÁFICO
  const defaultEnd = new Date();
  const defaultStart = new Date();
  defaultStart.setDate(defaultEnd.getDate() - 7);
  
  const [dateRange, setDateRange] = useState({
    start: defaultStart.toISOString().split('T')[0],
    end: defaultEnd.toISOString().split('T')[0],
  });
  
  const [chartData, setChartData] = useState<any[]>([]);
  const chartTotalSales = chartData.reduce((acc, curr) => acc + curr.Ventas, 0);

  // Estados para el HISTORIAL DE TRANSACCIONES
  const [salesHistory, setSalesHistory] = useState<any[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [exporting, setExporting] = useState(false);
  // Cambios de producto: unidades ya devueltas por línea (id de sale_items) y
  // fecha de la venta origen de cada cambio (id de sales) para las filas del historial.
  const [returnedByLine, setReturnedByLine] = useState<Record<string, number>>({});
  const [sourceSaleDates, setSourceSaleDates] = useState<Record<string, string>>({});
  // Venta sobre la que se abre el modal de cambio (null = cerrado).
  const [exchangeSaleId, setExchangeSaleId] = useState<string | null>(null);
  // Venta que se está viendo completa, con el ojo de su fila (null = cerrada).
  const [viewSaleId, setViewSaleId] = useState<string | null>(null);
  // Venta cuya referencia de pago se está viendo COMPLETA (null = cerrado).
  // En la tabla la referencia va recortada; el botón "ver" abre esta ficha.
  const [refSale, setRefSale] = useState<RefSale | null>(null);
  // Abonado de cada venta fiada visible en el historial (id de sales -> $).
  const [fiadoPaidBySale, setFiadoPaidBySale] = useState<Record<string, number>>({});
  // Corregir una venta (módulo 21, solo el dueño): la que está abierta en el
  // modal y cuántas correcciones tiene cada venta visible.
  const [correctSaleId, setCorrectSaleId] = useState<string | null>(null);
  const [correctionsBySale, setCorrectionsBySale] = useState<Record<string, number>>({});
  // Se incrementa tras registrar un cambio para recargar métricas, gráfico e historial.
  const [refreshKey, setRefreshKey] = useState(0);
  // Un abono registrado o borrado (Cuentas por cobrar) recarga lo mismo.
  useEffect(() => {
    const onFiado = () => setRefreshKey(k => k + 1);
    window.addEventListener(FIADO_CHANGED_EVENT, onFiado);
    return () => window.removeEventListener(FIADO_CHANGED_EVENT, onFiado);
  }, []);
  // El historial arranca en el DÍA ACTUAL (calculado en zona horaria de Caracas
  // para no correrse un día si se usa de noche — toISOString() usa UTC).
  const todayCaracas = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
  const [historyDateRange, setHistoryDateRange] = useState({
    start: todayCaracas,
    end: todayCaracas,
  });
  const historyRef = useRef<HTMLDivElement>(null);

  // "Ver todas" de la card Transacciones hoy: filtra el historial al día de hoy y baja hasta él.
  const goToTodayHistory = () => {
    setHistoryDateRange({ start: todayCaracas, end: todayCaracas });
    historyRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // «⤢ Ver en grande»: el mismo historial (mismas fechas, mismas filas) a
  // pantalla completa y con letra más grande. Se cierra con ✕ o con Esc; Esc no
  // la cierra mientras el cambio de producto o la referencia están abiertos
  // encima (esos se cierran primero). La venta completa (el ojo) sí se cierra
  // con Esc, y la vista en grande queda.
  const [historyBig, setHistoryBig] = useState(false);
  useEffect(() => {
    if (viewSaleId === null) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setViewSaleId(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [viewSaleId]);
  useEffect(() => {
    if (!historyBig) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (exchangeSaleId !== null || refSale !== null || viewSaleId !== null) return;
      setHistoryBig(false);
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [historyBig, exchangeSaleId, refSale, viewSaleId]);

  const parseSupabaseDate = (dateStr: string) => {
    if (!dateStr) return new Date();
    let formatted = dateStr;
    if (formatted.includes(' ') && !formatted.includes('T')) {
      formatted = formatted.replace(' ', 'T');
    }
    if (!formatted.endsWith('Z') && !formatted.includes('+') && !formatted.match(/-\d{2}:\d{2}$/)) {
      formatted = formatted + 'Z';
    }
    return new Date(formatted);
  };

  // Interruptor de Crediagro de la tienda activa.
  const crediagroStoreId = currentStore?.id ?? null;
  useEffect(() => {
    if (!crediagroStoreId) return;
    let cancelled = false;
    fetchCrediagroEnabled(createClient(), crediagroStoreId).then((on) => {
      if (!cancelled) setCrediagroEnabled(on);
    });
    return () => { cancelled = true; };
  }, [crediagroStoreId]);

  // =======================================================
  // 1. MÉTRICAS PRINCIPALES Y TOP 50
  // =======================================================
  useEffect(() => {
    async function fetchDashboardData() {
      if (!currentStore) return; // Bloqueo de seguridad si no hay tienda
      
      // Pantalla de carga completa solo la primera vez por tienda. En un
      // refresco (tras un cambio de producto o una anulación) la página NO se
      // desmonta: así un modal abierto y la posición del scroll se conservan.
      if (loadedStoreRef.current !== currentStore.id) setLoading(true);
      
      const { data: { user } } = await supabase.auth.getUser();
      if (user) {
        const { data: profile } = await supabase
          .from('profiles')
          .select('role')
          .eq('id', user.id)
          .single();
        if (profile) setRole(profile.role);
      }

      const now = new Date();

      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dayOfWeek = now.getDay() === 0 ? 6 : now.getDay() - 1; 
      const startOfThisWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayOfWeek);
      const startOfLastWeek = new Date(startOfThisWeek.getFullYear(), startOfThisWeek.getMonth(), startOfThisWeek.getDate() - 7);
      const endOfLastWeek = new Date(startOfThisWeek.getFullYear(), startOfThisWeek.getMonth(), startOfThisWeek.getDate() - 1, 23, 59, 59);
      
      const startOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);

      // A. Obtener todas las ventas desde el mes pasado AISLADAS POR TIENDA.
      // Paginado con .range() (PostgREST corta en 1000 filas y trunca en
      // silencio). Se intenta primero CON sales.cashea_initial_usd y, si esa
      // columna todavía no existe (db/cashea_initial.sql se aplica a mano),
      // se vuelve a pedir sin ella: las iniciales de Cashea quedan en 0.
      const METRIC_COLS = 'total_amount, bcv_rate, created_at, payment_method, payment_method_2, payment_amount_1, payment_amount_2';
      // `kind` distingue ventas de cambios de producto (db/exchange_02_schema_and_rpc.sql);
      // si tampoco existe, los cambios se cuentan como transacciones.
      let recentSales: SaleRow[] | null = null;
      for (const cols of [
        // Primero con cómo se pagó la inicial (db/cashea_initial_method.sql);
        // si esas columnas faltan, las combinaciones de abajo como antes.
        `${METRIC_COLS}, cashea_initial_usd, ${INITIAL_METHOD_COLS}, kind`,
        `${METRIC_COLS}, cashea_initial_usd, kind`,
        `${METRIC_COLS}, cashea_initial_usd`,
        `${METRIC_COLS}, kind`,
        METRIC_COLS,
      ]) {
        const rows: SaleRow[] = [];
        let failed = false;
        for (let from = 0; ; from += SALES_PAGE) {
          const { data, error } = await supabase
            .from('sales')
            .select(cols)
            .eq('store_id', currentStore.id) // <-- FILTRO MULTI-TIENDA
            .gte('created_at', startOfLastMonth.toISOString())
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(from, from + SALES_PAGE - 1);
          if (error) {
            if (isMissingInitialMethodColumn(error)) {
              console.warn('[dashboard] columnas del método de la inicial de Cashea no existen aún (aplicar db/cashea_initial_method.sql); iniciales sin método.');
            } else if (isMissingColumnError(error, 'cashea_initial_usd')) {
              console.warn('[dashboard] sales.cashea_initial_usd no existe aún (aplicar db/cashea_initial.sql); iniciales de Cashea en 0.');
            } else if (isMissingExchangeColumn(error)) {
              console.warn('[dashboard] sales.kind no existe aún (aplicar db/exchange_02_schema_and_rpc.sql); los cambios cuentan como transacciones.');
            }
            failed = true;
            break;
          }
          // El select es dinámico (string), así que supabase-js no puede inferir la fila.
          rows.push(...((data ?? []) as unknown as SaleRow[]));
          if (!data || data.length < SALES_PAGE) break;
        }
        if (!failed) { recentSales = rows; break; }
      }

      if (recentSales) {
        let tUSD = 0, tVES = 0, tWeek = 0, lWeek = 0, tMonth = 0, lMonth = 0;
        let tTx = 0, tCasheaInitial = 0, tCrediagroInitial = 0, tExchanges = 0, tFiado = 0;
        const byMethod: Record<string, number> = {};
        const initialByMethod: Record<string, number> = {};
        const crediagroInitialByMethod: Record<string, number> = {};

        recentSales.forEach(sale => {
          const saleDate = parseSupabaseDate(sale.created_at as string);
          const amount = Number(sale.total_amount);

          if (saleDate >= startOfToday) {
            // La diferencia cobrada en un cambio es ingreso del día, pero el
            // cambio no es una transacción de venta.
            tUSD += amount;
            tVES += amount * Number(sale.bcv_rate);
            if (isExchange(sale)) tExchanges += 1; else tTx += 1;
            if (sale.payment_method === FIADO_METHOD) tFiado += amount;
            if (financieraDe(sale) === 'crediagro') {
              tCrediagroInitial += casheaInitialOf(sale);
              addCasheaInitialByMethod(crediagroInitialByMethod, sale);
            } else {
              tCasheaInitial += casheaInitialOf(sale);
              addCasheaInitialByMethod(initialByMethod, sale);
            }
            addSaleToBreakdown(byMethod, sale);
          }
          if (saleDate >= startOfThisWeek) tWeek += amount;
          if (saleDate >= startOfLastWeek && saleDate <= endOfLastWeek) lWeek += amount;
          if (saleDate >= startOfThisMonth) tMonth += amount;
          if (saleDate >= startOfLastMonth && saleDate <= endOfLastMonth) lMonth += amount;
        });

        setTodayUSD(tUSD);
        setTodayVES(tVES);
        setTodayTx(tTx);
        setTodayExchanges(tExchanges);
        setTodayByMethod(byMethod);
        setTodayCasheaInitial(tCasheaInitial);
        setTodayInitialByMethod(initialByMethod);
        setTodayCrediagroInitial(tCrediagroInitial);
        setTodayCrediagroInitialByMethod(crediagroInitialByMethod);
        setTodayFiadoSold(tFiado);
        setThisWeekUSD(tWeek);
        setThisMonthUSD(tMonth);
        setWeekGrowth(lWeek ? ((tWeek - lWeek) / lWeek) * 100 : 0);
        setMonthGrowth(lMonth ? ((tMonth - lMonth) / lMonth) * 100 : 0);
      } else {
        // Reset a cero si no hay ventas en la nueva tienda
        setTodayUSD(0); setTodayVES(0); setTodayTx(0); setTodayExchanges(0); setTodayByMethod({}); setTodayCasheaInitial(0); setTodayInitialByMethod({}); setTodayCrediagroInitial(0); setTodayCrediagroInitialByMethod({}); setTodayFiadoSold(0); setThisWeekUSD(0); setThisMonthUSD(0); setWeekGrowth(0); setMonthGrowth(0);
      }

      // A2. Abonos de fiado cobrados hoy en esta tienda (el inicial incluido):
      // entraron en caja hoy, en su método, aunque la venta fiada sea de otro
      // día. Sin db/fiado_02_schema.sql la tabla no existe: todo queda en 0 y
      // Reportes se ve como antes.
      {
        let tAbonos = 0;
        const abonosByMethod: Record<string, number> = {};
        const { data: abonos, error: abonosError } = await supabase
          .from('fiado_payments')
          .select('amount_usd, payment_method')
          .eq('store_id', currentStore.id)
          .gte('created_at', startOfToday.toISOString())
          .limit(SALES_PAGE);
        if (abonosError) {
          if (!isMissingTableError(abonosError)) console.warn('[dashboard] no se pudieron leer los abonos de hoy:', abonosError.message);
        } else {
          for (const a of abonos ?? []) {
            const v = Number(a.amount_usd) || 0;
            tAbonos += v;
            const m = String(a.payment_method);
            abonosByMethod[m] = (abonosByMethod[m] || 0) + v;
          }
        }
        setTodayAbonos(tAbonos);
        setTodayAbonosByMethod(abonosByMethod);
      }

      // B. Mejores Clientes AISLADOS POR TIENDA
      const { data: customers } = await supabase
        .from('customers')
        .select('full_name, total_spent')
        .eq('store_id', currentStore.id) // <-- FILTRO MULTI-TIENDA
        .order('total_spent', { ascending: false })
        .limit(50);
      
      setTopCustomers(customers || []);

      // C. Top Productos usando un Inner Join con Sales para AISLAR POR TIENDA
      // ⚡ CORRECCIÓN: Solicitamos custom_name y unit_price para los productos rápidos
      // Paginado con .range() y orden fijo por id: PostgREST corta en 1000
      // filas en silencio, y sin orden cada página podría repetir o saltarse
      // líneas. Si una página falla, el ranking no se muestra a medias.
      const itemRows: unknown[] = [];
      let itemsFailed = false;
      for (let from = 0; ; from += SALES_PAGE) {
        const { data, error } = await supabase
          .from('sale_items')
          .select('product_id, quantity, custom_name, unit_price, products(name, price, talla, color, is_active), sales!inner(store_id)')
          .eq('sales.store_id', currentStore.id)
          .order('id', { ascending: true })
          .range(from, from + SALES_PAGE - 1);
        if (error) {
          console.warn('[dashboard] no se pudo leer sale_items para Top Productos:', error.message);
          itemsFailed = true;
          break;
        }
        itemRows.push(...(data ?? []));
        if (!data || data.length < SALES_PAGE) break;
      }
      const saleItems = itemsFailed ? null : itemRows;

      if (saleItems) {
        const productCounts: Record<string, { id: string, name: string, variant: string, price: number, qty: number }> = {};

        saleItems.forEach((item: any) => {
          // Producto eliminado (is_active = false es borrado lógico): no entra
          // al ranking. Los productos rápidos (sin product_id) sí cuentan.
          if (item.product_id && item.products?.is_active === false) return;

          // Si no hay product_id, usamos el custom_name como ID temporal
          const pId = item.product_id || `quick-${item.custom_name}`;

          const productName = item.custom_name || item.products?.name || 'Desconocido';
          const qty = Number(item.quantity) || 0;
          // Una línea devuelta en un cambio (cantidad negativa) trae el crédito,
          // no el precio: el precio se toma solo de líneas vendidas.
          const price = qty > 0
            ? (item.unit_price ?? item.products?.price ?? 0)
            : (item.products?.price ?? 0);
          const variant = formatVariant(item.products?.talla, item.products?.color);

          if (!productCounts[pId]) {
            productCounts[pId] = { id: pId, name: productName, variant, price: price, qty: 0 };
          } else if (qty > 0 && item.unit_price != null) {
            productCounts[pId].price = item.unit_price;
          }
          // Las devoluciones restan: el ranking refleja lo que realmente quedó vendido.
          productCounts[pId].qty += qty;
        });

        const sortedProducts = Object.values(productCounts)
          .filter(p => p.qty > 0)
          .sort((a, b) => b.qty - a.qty)
          .slice(0, 50);
        setTopProducts(sortedProducts);
      } else {
        setTopProducts([]);
      }

      loadedStoreRef.current = currentStore.id;
      setLoading(false);
    }
    fetchDashboardData();
  }, [supabase, currentStore?.id, refreshKey]); // <-- Se vuelve a ejecutar si cambia la tienda o tras un cambio de producto

  // =======================================================
  // 2. GRÁFICO DE RECHARTS
  // =======================================================
  useEffect(() => {
    async function fetchChartData() {
      if (!currentStore) return;
      
      const { data: chartSales } = await supabase
        .from('sales')
        .select('created_at, total_amount')
        .eq('store_id', currentStore.id) // <-- FILTRO MULTI-TIENDA
        .gte('created_at', `${dateRange.start}T00:00:00.000-04:00`)
        .lte('created_at', `${dateRange.end}T23:59:59.999-04:00`);

      if (chartSales) {
        const grouped: Record<string, number> = {};
        chartSales.forEach(sale => {
          const dateStr = parseSupabaseDate(sale.created_at)
            .toLocaleDateString('es-VE', { timeZone: 'America/Caracas', year: 'numeric', month: '2-digit', day: '2-digit' })
            .split('/')
            .reverse()
            .join('-');
          grouped[dateStr] = (grouped[dateStr] || 0) + Number(sale.total_amount);
        });

        const formattedData = Object.keys(grouped).sort().map(date => ({
          fecha: date,
          Ventas: Number(grouped[date].toFixed(2))
        }));

        setChartData(formattedData);
      } else {
        setChartData([]);
      }
    }
    fetchChartData();
  }, [dateRange, supabase, currentStore?.id, refreshKey]); // <-- Se vuelve a ejecutar si cambia la tienda o tras un cambio de producto

  // =======================================================
  // 3. HISTORIAL DE TRANSACCIONES
  // =======================================================
  useEffect(() => {
    async function fetchHistory() {
      if (!currentStore) return;
      
      setLoadingHistory(true);
      // Con fallback si sales.cashea_initial_usd o las columnas de cambios
      // todavía no existen (ver selectWithFallback / historySelect).
      const res = await selectWithFallback(DEFAULT_FLAGS, (flags) => supabase
        .from('sales')
        .select(historySelect(flags))
        .eq('store_id', currentStore.id)
        .gte('created_at', `${historyDateRange.start}T00:00:00.000-04:00`)
        .lte('created_at', `${historyDateRange.end}T23:59:59.999-04:00`)
        .order('created_at', { ascending: false })
        .limit(100));

      const rows = (res.data as SaleRow[] | null) ?? [];

      // Abonado de cada venta fiada visible, para la etiqueta «Fiado · debe $X».
      // Se lee ANTES de mostrar la tabla para que no parpadee «debe el total»;
      // casi siempre no hay fiados en la lista y no se consulta nada.
      const fiadoIds = rows
        .filter((s) => s.payment_method === FIADO_METHOD)
        .map((s) => s.id as string);
      const paidBySale: Record<string, number> = {};
      for (const ids of chunks(fiadoIds, IN_CHUNK)) {
        const { data: pays, error: payError } = await supabase
          .from('fiado_payments')
          .select('sale_id, amount_usd')
          .in('sale_id', ids);
        if (payError) {
          console.warn('[dashboard] no se pudieron leer los abonos del historial:', payError.message);
          break;
        }
        for (const p of pays ?? []) {
          const key = p.sale_id as string;
          paidBySale[key] = (paidBySale[key] || 0) + (Number(p.amount_usd) || 0);
        }
      }
      setFiadoPaidBySale(paidBySale);

      // Ventas corregidas (db/ventas_correccion_01.sql). La RLS solo se las da
      // al dueño; sin el SQL, simplemente no hay marcas.
      const corrections: Record<string, number> = {};
      for (const ids of chunks(rows.map((s) => s.id as string), IN_CHUNK)) {
        const { data: corr, error: corrError } = await supabase
          .from('sale_corrections')
          .select('sale_id')
          .in('sale_id', ids);
        if (corrError) break;
        for (const c of corr ?? []) {
          const key = c.sale_id as string;
          corrections[key] = (corrections[key] || 0) + 1;
        }
      }
      setCorrectionsBySale(corrections);

      setSalesHistory(rows);
      setLoadingHistory(false);

      // Marcas de cambio para las filas visibles: qué líneas ya fueron devueltas
      // y la fecha de la venta origen de cada cambio. Van en consultas aparte
      // (el embed auto-referenciado de PostgREST es ambiguo); el historial está
      // capado a 100 ventas así que son consultas chicas.
      if (!res.flags.exchange) {
        setReturnedByLine({});
        setSourceSaleDates({});
        return;
      }
      type HistoryLine = { id: string; quantity: unknown };
      type HistoryRow = { sale_items?: HistoryLine[]; exchange_of_sale_id?: string | null };
      const typedRows = rows as unknown as HistoryRow[];
      const lineIds: string[] = typedRows.flatMap((s) =>
        (s.sale_items ?? []).filter((it) => Number(it.quantity) > 0).map((it) => it.id));
      const sourceIds: string[] = typedRows
        .map((s) => s.exchange_of_sale_id)
        .filter((id): id is string => typeof id === 'string' && id !== '');

      const returned: Record<string, number> = {};
      for (const ids of chunks(lineIds, IN_CHUNK)) {
        const { data: rets } = await supabase
          .from('sale_items')
          .select('source_sale_item_id, quantity')
          .in('source_sale_item_id', ids);
        for (const r of rets ?? []) {
          const key = r.source_sale_item_id as string;
          returned[key] = (returned[key] || 0) + Math.max(0, -Number(r.quantity));
        }
      }
      const dates: Record<string, string> = {};
      for (const ids of chunks(sourceIds, IN_CHUNK)) {
        const { data: srcs } = await supabase.from('sales').select('id, created_at').in('id', ids);
        for (const s of srcs ?? []) dates[s.id as string] = s.created_at as string;
      }
      setReturnedByLine(returned);
      setSourceSaleDates(dates);
    }
    fetchHistory();
  }, [historyDateRange, supabase, currentStore?.id, refreshKey]); // <-- Se vuelve a ejecutar si cambia la tienda o tras un cambio de producto

  const handleExportCSV = async () => {
    if (!currentStore || exporting) return;
    setExporting(true);

    try {
      // Límites anclados a Caracas (UTC-4 fijo). Funciona porque created_at ya es timestamptz.
      const fromISO = `${historyDateRange.start}T00:00:00.000-04:00`;
      const toISO   = `${historyDateRange.end}T23:59:59.999-04:00`;

      // Query PROPIA del export: trae TODO el rango paginando con .range()
      // (la tabla sí está capada a 100). Con fallback si sales.cashea_initial_usd
      // todavía no existe (ver historySelect).
      const fetchExportPage = (flags: ColFlags, from: number) => supabase
        .from('sales')
        .select(historySelect(flags))
        .eq('store_id', currentStore.id)
        .gte('created_at', fromISO)
        .lte('created_at', toISO)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, from + SALES_PAGE - 1);

      const rows: SaleRow[] = [];
      let flags: ColFlags = { ...DEFAULT_FLAGS };
      for (let from = 0; ; from += SALES_PAGE) {
        // Los flags con los que funcionó la primera página se reutilizan en las siguientes.
        const page = await selectWithFallback(flags, (f) => fetchExportPage(f, from));
        flags = page.flags;
        if (page.error) throw page.error;
        const data = (page.data as SaleRow[] | null) ?? [];
        rows.push(...data);
        if (data.length < SALES_PAGE) break;
      }

      if (rows.length === 0) {
        alert('No hay transacciones en el rango seleccionado.');
        return;
      }

      const workbook = new ExcelJS.Workbook();
      const ws = workbook.addWorksheet('Historial de Ventas', {
        views: [{ state: 'frozen', ySplit: 1 }],
      });

      ws.columns = [
        { header: 'Fecha',                 key: 'fecha',      width: 20 },
        { header: 'Cliente',               key: 'cliente',    width: 22 },
        { header: 'Cajero',                key: 'cajero',     width: 20 },
        { header: 'Productos comprados',   key: 'productos',  width: PRODUCTS_COL_WIDTH },
        { header: 'Método de Pago',        key: 'metodo',     width: 26 },
        { header: 'Cantidad de artículos', key: 'cantidad',   width: 13, style: { numFmt: '#,##0' } },
        { header: 'Referencia',            key: 'referencia', width: 16 },
        { header: 'Descuento USD',         key: 'descuento',  width: 14, style: { numFmt: '"$"#,##0.00' } },
        { header: 'Canje puntos USD',      key: 'canje',      width: 16, style: { numFmt: '"$"#,##0.00' } },
        { header: 'Recargo PDV USD',       key: 'recargo',    width: 16, style: { numFmt: '"$"#,##0.00' } },
        { header: 'Inicial USD',           key: 'inicial',    width: 17, style: { numFmt: '"$"#,##0.00' } },
        { header: 'Inicial pagada con',    key: 'inicialMetodo', width: 24 },
        { header: 'Total USD',             key: 'usd',        width: 14, style: { numFmt: '"$"#,##0.00' } },
        { header: 'Total Bs',              key: 'bs',         width: 16, style: { numFmt: '#,##0.00 "Bs"' } },
      ];

      // Las columnas de texto largo se ajustan (wrap) y se alinean arriba.
      ws.getColumn('productos').alignment = { wrapText: true, vertical: 'top' };
      ws.getColumn('metodo').alignment = { wrapText: true, vertical: 'top' };
      ws.getColumn('inicialMetodo').alignment = { wrapText: true, vertical: 'top' };
      ws.getColumn('cantidad').alignment = { horizontal: 'center', vertical: 'top' };
      styleHeaderRow(ws);

      // Segunda hoja: UNA FILA POR PRODUCTO, con código, talla y color en
      // columnas propias para poder filtrarlos y ordenarlos.
      const wsItems = workbook.addWorksheet('Productos vendidos', {
        views: [{ state: 'frozen', ySplit: 1 }],
      });
      wsItems.columns = [
        { header: 'Fecha',           key: 'fecha',    width: 20 },
        { header: 'Cliente',         key: 'cliente',  width: 22 },
        { header: 'Cajero',          key: 'cajero',   width: 20 },
        { header: 'Código',          key: 'codigo',   width: 15 },
        { header: 'Producto',        key: 'producto', width: 42 },
        { header: 'Talla',           key: 'talla',    width: 12 },
        { header: 'Color',           key: 'color',    width: 16 },
        { header: 'Cantidad',        key: 'cantidad', width: 10, style: { numFmt: '#,##0' } },
        { header: 'Precio unit. USD', key: 'precio',  width: 14, style: { numFmt: '"$"#,##0.00' } },
        { header: 'Tipo',            key: 'tipo',     width: 20 },
      ];
      wsItems.getColumn('producto').alignment = { wrapText: true, vertical: 'top' };
      wsItems.getColumn('cantidad').alignment = { horizontal: 'center', vertical: 'top' };
      styleHeaderRow(wsItems);
      let totalItemsCantidad = 0;

      let totalSumaUSD = 0;
      let totalSumaVES = 0;
      let totalDescuento = 0;
      let totalCanje = 0;
      let totalRecargo = 0;
      let totalInicial = 0;
      let totalCantidad = 0;

      rows.forEach((sale: any) => {
        const fecha = parseSupabaseDate(sale.created_at).toLocaleString('es-VE', {
          timeZone: 'America/Caracas',
          day: '2-digit', month: '2-digit', year: 'numeric',
          hour: '2-digit', minute: '2-digit', hour12: true,
        }).replace(/,/g, '');

        // Celda "Productos comprados": una línea por artículo con formato
        // "Nx nombre (talla · color) · Cód. XXX".
        const itemCount = saleItemCount(sale);
        // Un cambio de producto lista lo devuelto (↩, cantidad negativa en la BD)
        // y lo entregado; la fila se marca como CAMBIO para distinguirla de una venta.
        const items: HistoryItem[] = sale.sale_items ?? [];
        const productoLines = items.map(itemExcelText).join('\n');
        const exchange = isExchange(sale);
        const productos = exchange ? `CAMBIO DE PRODUCTO\n${productoLines}` : productoLines;
        const cliente = sale.customers?.full_name || 'Anónimo';
        const cajero = sale.profiles?.full_name || 'Desconocido';

        const amountUSD = Number(sale.total_amount) || 0;
        const amountVES = amountUSD * (Number(sale.bcv_rate) || 0);
        // Descuento = el que puso la cajera (% o $); el canje de puntos va aparte.
        const descuentoUSD = manualDiscountOf(sale, items);
        const canjeUSD = Number(sale.redemption_discount_usd) || 0;
        const recargoUSD = Number(sale.punto_de_venta_surcharge_usd) || 0;
        const inicialUSD = casheaInitialOf(sale);
        totalSumaUSD += amountUSD;
        totalSumaVES += amountVES;
        totalDescuento += descuentoUSD;
        totalCanje += canjeUSD;
        totalRecargo += recargoUSD;
        totalInicial += inicialUSD;
        totalCantidad += itemCount;

        const metodo = paymentToText(sale);
        // «Pago móvil», «Pago móvil ($20.00), efectivo ($8.00)», «sin indicar» (venta vieja) o vacío.
        const inicialMetodo = casheaInitialMethodText(sale);
        const row = ws.addRow({
          fecha,
          cliente,
          cajero,
          productos,
          metodo,
          referencia: sale.payment_ref || 'N/A',
          cantidad: itemCount,
          descuento: descuentoUSD,
          canje: canjeUSD,
          recargo: recargoUSD,
          inicial: inicialUSD,
          inicialMetodo,
          usd: amountUSD,
          bs: amountVES,
        });
        // Alto de la fila según su celda más larga: sin esto Excel (y sobre
        // todo los visores del teléfono) muestran un solo renglón y esconden
        // el resto de los productos, con su talla y su código.
        const lines = Math.max(
          wrappedLines(productos, PRODUCTS_COL_WIDTH),
          wrappedLines(metodo, 26),
          wrappedLines(inicialMetodo, 24),
        );
        if (lines > 1) row.height = lines * 15;

        for (const item of items) {
          const qty = Number(item.quantity) || 0;
          totalItemsCantidad += qty;
          wsItems.addRow({
            fecha,
            cliente,
            cajero,
            codigo: itemCode(item),
            producto: itemName(item),
            talla: item.products?.talla?.trim() || '',
            color: item.products?.color?.trim() || '',
            cantidad: qty,
            precio: Number(item.unit_price) || 0,
            tipo: exchange ? (qty < 0 ? 'Cambio · devuelto' : 'Cambio · entregado') : 'Venta',
          });
        }
      });

      // Total de unidades de la hoja por producto (las devueltas restan, igual
      // que la columna "Cantidad de artículos" de la primera hoja).
      const itemsTotalRow = wsItems.addRow({ fecha: 'TOTAL DE UNIDADES', cantidad: totalItemsCantidad });
      wsItems.mergeCells(`A${itemsTotalRow.number}:G${itemsTotalRow.number}`);
      itemsTotalRow.font = { bold: true, color: { argb: 'FF274E13' } };
      itemsTotalRow.getCell('fecha').alignment = { horizontal: 'center', vertical: 'middle' };
      for (let c = 1; c <= wsItems.columnCount; c++) {
        itemsTotalRow.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9EAD3' } };
      }
      wsItems.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: wsItems.columnCount } };

      // Fila de totales generales (etiqueta combinada A:E, verde claro).
      // Cantidad de artículos (F) lleva su total; Referencia (G) queda vacía.
      const totalRow = ws.addRow({
        fecha: 'TOTALES GENERALES',
        cantidad: totalCantidad,
        descuento: totalDescuento,
        canje: totalCanje,
        recargo: totalRecargo,
        inicial: totalInicial,
        usd: totalSumaUSD,
        bs: totalSumaVES,
      });
      ws.mergeCells(`A${totalRow.number}:E${totalRow.number}`);
      totalRow.font = { bold: true, color: { argb: 'FF274E13' } };
      totalRow.height = 20;
      totalRow.getCell('fecha').alignment = { horizontal: 'center', vertical: 'middle' };
      for (let c = 1; c <= ws.columnCount; c++) {
        totalRow.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9EAD3' } };
      }

      ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const storeName = currentStore.name?.replace(/\s+/g, '_').toLowerCase() || 'tienda';
      link.download = `historial_ventas_${storeName}_${historyDateRange.start}_al_${historyDateRange.end}.xlsx`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Export error:', err);
      alert(err instanceof Error ? err.message : 'Error al exportar el reporte.');
    } finally {
      setExporting(false);
    }
  };
  // Bloqueo de seguridad visual mientras carga el contexto de la tienda
  if (!currentStore) {
    return <div className="h-full flex items-center justify-center text-slate-500 font-sans">Sincronizando reportes de sucursal...</div>;
  }

  if (loading) {
    return <div className="flex h-full items-center justify-center text-slate-500">Cargando analíticas...</div>;
  }

  // Desglose de hoy: con/sin Cashea y Crediagro, y por método de pago (porcentajes sobre el total del día).
  //   Ventas con Cashea  = todo lo vendido a través de Cashea (inicial incluida)
  //   Cashea (Procesado) = lo que Cashea le paga al comercio = con Cashea − iniciales
  //   Crediagro: las mismas dos cuentas, aparte.
  //   Recibido en tienda = lo que entró en caja hoy = total − Cashea y Crediagro (Procesado)
  // Cada inicial suma en el método con que se pagó (pedido del dueño): así
  // Pago Móvil, Punto, etc. dicen todo lo que entró por ahí, inicial incluida.
  // Fiado: lo vendido fiado hoy está en el total pero NO entró en caja; lo que
  // entra son los abonos cobrados hoy (de ventas de hoy o de otros días), que
  // suman en Recibido y en su método. Sin el SQL del fiado los dos son 0.
  const todayCashea = todayByMethod['cashea'] || 0;
  const todayCrediagro = todayByMethod['crediagro'] || 0;
  // Con el interruptor apagado y sin ventas con Crediagro, Reportes queda como antes.
  const showCrediagro = crediagroEnabled || todayCrediagro > 0;
  // «Ventas sin Cashea» incluye lo fiado. Con Crediagro la tarjeta se llama
  // «Ventas de contado» (propuesta del 27-nov): ahí lo fiado no va.
  const todaySinCashea = Math.max(0, todayUSD - todayCashea - todayCrediagro - (showCrediagro ? todayFiadoSold : 0));
  const todayCasheaProcesado = Math.max(0, todayCashea - todayCasheaInitial);
  const todayCrediagroProcesado = Math.max(0, todayCrediagro - todayCrediagroInitial);
  const todayRecibidoTienda = Math.max(0, todayUSD - todayCasheaProcesado - todayCrediagroProcesado - todayFiadoSold + todayAbonos);
  const todayInitialNoMethod = todayInitialByMethod[CASHEA_INITIAL_NO_METHOD] || 0;
  // Tarjeta «Iniciales cobradas»: las de las dos financieras juntas, por método.
  const todayInitialTotal = todayCasheaInitial + todayCrediagroInitial;
  const todayAllInitialByMethod = { ...todayInitialByMethod };
  for (const [k, v] of Object.entries(todayCrediagroInitialByMethod)) {
    todayAllInitialByMethod[k] = (todayAllInitialByMethod[k] || 0) + v;
  }
  const todayInitialList = casheaInitialByMethodList(todayAllInitialByMethod);
  const pctOfToday = (v: number) => (todayUSD > 0 ? Math.min(100, (v / todayUSD) * 100) : 0);
  const todayBreakdown = [
    // La fila Cashea muestra lo procesado por Cashea. La inicial sin método
    // (ventas viejas) va en su propia fila justo debajo, solo si hay; así el
    // desglose sigue sumando el total del día.
    ...PAYMENT_METHODS
      .filter(m => m.key !== 'crediagro' || showCrediagro)
      .flatMap(m => (m.key === 'cashea' && todayInitialNoMethod > 0 ? [m, CASHEA_INITIAL_ROW] : [m])),
    // Cualquier método que no esté en la lista (p. ej. valores viejos del enum) se muestra igual.
    ...Object.keys(todayByMethod)
      .filter(k => !PAYMENT_METHODS.some(m => m.key === k))
      .map(k => ({ key: k, label: prettyMethod(k), icon: '💠', iconBg: 'bg-slate-100', bar: 'bg-slate-400', text: 'text-slate-600' })),
  ].map(m => {
    const inStore = m.key !== 'cashea' && m.key !== 'cashea_inicial' && m.key !== 'crediagro';
    const initialIncluded = inStore ? (todayInitialByMethod[m.key] || 0) : 0;
    const crediagroIncluded = inStore ? (todayCrediagroInitialByMethod[m.key] || 0) : 0;
    const abonosIncluded = inStore ? (todayAbonosByMethod[m.key] || 0) : 0;
    const amount = m.key === 'cashea'
      ? todayCasheaProcesado
      : m.key === 'cashea_inicial'
        ? todayInitialNoMethod
        : m.key === 'crediagro'
          ? todayCrediagroProcesado
          : (todayByMethod[m.key] || 0) + initialIncluded + crediagroIncluded + abonosIncluded;
    return { ...m, amount, initialIncluded, crediagroIncluded, abonosIncluded, pct: pctOfToday(amount) };
  });

  // Cards compartidas por la vista del dueño y la del cajero.
  // gridClass: clases de posición dentro de la grilla que las contiene.
  const renderTodaySalesCard = (title: string, gridClass = '') => (
    <div className={`${gridClass} bg-white p-6 rounded-xl shadow-sm border border-slate-200 flex flex-col min-w-0`}>
      <p className="text-slate-500 font-medium mb-1">{title}</p>
      <h2 className="text-3xl font-bold text-slate-800">${todayUSD.toFixed(2)}</h2>
      <p className="text-sm text-slate-500 mt-1">
        Ventas totales <span className="text-slate-300 mx-1">|</span> {todayTx} {todayTx === 1 ? 'transacción' : 'transacciones'}
      </p>
      <p className="text-sm font-bold text-teal-700 mt-1 truncate">
        Bs. {todayVES.toFixed(2)} <span className="text-slate-400 font-normal">Equivalente</span>
      </p>

      {/* Recibido en tienda hoy: todo lo que entró en caja (incluye la inicial de Cashea y de Crediagro) */}
      <div className="flex items-center gap-3 bg-emerald-50 border border-emerald-100 rounded-lg p-3 mt-4 min-w-0">
        <div className="w-11 h-11 rounded-lg bg-emerald-100 flex items-center justify-center text-xl shrink-0">🏪</div>
        <div className="min-w-0 flex-1">
          <p className="text-xs text-slate-500 truncate">Recibido en Tienda Hoy</p>
          <p className="text-2xl font-bold text-emerald-700 truncate">${todayRecibidoTienda.toFixed(2)}</p>
          <p className="text-xs text-slate-500 truncate">
            {Math.round(pctOfToday(todayRecibidoTienda))}% del total <span className="text-slate-300 mx-1">|</span> Incluyendo pago inicial{todayAbonos > 0 ? ' y abonos' : ''}
          </p>
        </div>
      </div>

      {/* Fiado: sin tarjetas propias (pedido del dueño, 23-nov). Los abonos ya
          suman en Recibido y en su método; lo que deben está en Cuentas por cobrar. */}

      {/* Con / sin Cashea (y Crediagro, si la tienda lo usa) + iniciales cobradas.
          Los títulos hacen salto de línea (no se truncan). El cajero no ve
          "Ventas sin Cashea" / "Ventas de contado". */}
      <div className={`grid grid-cols-1 ${(role === 'cashier') === showCrediagro ? 'sm:grid-cols-3' : 'sm:grid-cols-2'} gap-3 mt-4`}>
        {role !== 'cashier' && (
          <div className="flex items-center gap-3 bg-slate-50 border border-slate-100 rounded-lg p-3 min-w-0">
            <div className="w-11 h-11 rounded-lg bg-emerald-100 flex items-center justify-center text-xl shrink-0">🧾</div>
            <div className="min-w-0">
              <p className="text-xs text-slate-500 leading-tight">{showCrediagro ? 'Ventas de contado' : 'Ventas sin Cashea'}</p>
              <p className="text-xl font-bold text-emerald-600 truncate">${todaySinCashea.toFixed(2)}</p>
              <p className="text-xs text-slate-500">{Math.round(pctOfToday(todaySinCashea))}% del total</p>
              {showCrediagro && todayFiadoSold > 0 && (
                <p className="text-xs text-slate-500">sin contar ${todayFiadoSold.toFixed(2)} fiado</p>
              )}
            </div>
          </div>
        )}
        <div className="flex items-center gap-3 bg-slate-50 border border-slate-100 rounded-lg p-3 min-w-0">
          <CasheaLogo className="w-11 h-11 rounded-lg shrink-0" />
          <div className="min-w-0">
            <p className="text-xs text-slate-500 leading-tight">Ventas con Cashea</p>
            <p className="text-xl font-bold text-amber-500 truncate">${todayCashea.toFixed(2)}</p>
            <p className="text-xs text-slate-500">{Math.round(pctOfToday(todayCashea))}% del total</p>
          </div>
        </div>
        {showCrediagro && (
          <div className="flex items-center gap-3 bg-slate-50 border border-slate-100 rounded-lg p-3 min-w-0">
            <CrediagroLogo className="w-11 h-11 rounded-lg shrink-0" />
            <div className="min-w-0">
              <p className="text-xs text-slate-500 leading-tight">Ventas con Crediagro</p>
              <p className="text-xl font-bold text-green-700 truncate">${todayCrediagro.toFixed(2)}</p>
              <p className="text-xs text-slate-500">{Math.round(pctOfToday(todayCrediagro))}% del total</p>
            </div>
          </div>
        )}
        <div className="flex items-center gap-3 bg-slate-50 border border-slate-100 rounded-lg p-3 min-w-0">
          {showCrediagro
            ? <div className="w-11 h-11 rounded-lg bg-amber-100 flex items-center justify-center text-xl shrink-0">💰</div>
            : <CasheaInicialIcon className="w-11 h-11" />}
          <div className="min-w-0">
            <p className="text-xs text-slate-500 leading-tight">{showCrediagro ? 'Iniciales cobradas' : 'Iniciales Cashea Cobradas'}</p>
            <p className="text-xl font-bold text-amber-700 truncate">${todayInitialTotal.toFixed(2)}</p>
            <p className="text-xs text-slate-500">{Math.round(pctOfToday(todayInitialTotal))}% del total</p>
            {/* De quién es cada una, y debajo con qué se pagaron */}
            {showCrediagro && todayInitialTotal > 0 && (
              <ul className="text-xs text-slate-700 mt-1 leading-snug">
                <li>Cashea <b>${todayCasheaInitial.toFixed(2)}</b></li>
                <li>Crediagro <b>${todayCrediagroInitial.toFixed(2)}</b></li>
              </ul>
            )}
            {/* Por método, uno por línea (la tarjeta es angosta): «💳 Punto $94.00» */}
            {todayInitialList.length > 0 && (
              <ul className="text-xs text-slate-700 mt-1 leading-snug">
                {todayInitialList.map((it) => (
                  <li key={it.key}>
                    {it.icon} {it.short} <b>${it.amount.toFixed(2)}</b>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {/* Desglose por método de pago: cerrado hasta que se toca la flecha */}
      <button
        type="button"
        onClick={() => setShowBreakdown(v => !v)}
        aria-expanded={showBreakdown}
        className="flex items-center justify-between gap-2 w-full mt-4 px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-100 text-sm font-semibold text-teal-800 hover:bg-emerald-100 transition text-left"
      >
        <span>{showBreakdown ? 'Desglose por método de pago' : 'Ver desglose por método de pago'}</span>
        <ChevronDown className={`w-4 h-4 shrink-0 transition-transform ${showBreakdown ? 'rotate-180' : ''}`} />
      </button>
      {showBreakdown && (
      <div className="mt-4">
        <div className="space-y-3">
          {todayBreakdown.map((m) => (
            <div key={m.key} className="flex items-center gap-3 min-w-0">
              {typeof m.icon === 'string'
                ? <div className={`w-9 h-9 rounded-lg ${m.iconBg} flex items-center justify-center text-base shrink-0`}>{m.icon}</div>
                : <div className="shrink-0">{m.icon}</div>}
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-slate-700 capitalize truncate">{m.label}</span>
                  <span className="flex items-baseline gap-2 shrink-0">
                    <span className="font-semibold text-slate-800">${m.amount.toFixed(2)}</span>
                    <span className={`font-bold w-10 text-right ${m.text}`}>{Math.round(m.pct)}%</span>
                  </span>
                </div>
                <div className="h-1.5 bg-slate-100 rounded-full mt-1.5 overflow-hidden">
                  <div className={`h-full rounded-full ${m.bar} transition-all`} style={{ width: `${m.pct}%` }} />
                </div>
                {m.initialIncluded > 0 && (
                  <p className="flex items-center gap-1 text-[11px] text-amber-700 mt-1">
                    <CasheaLogo className="w-3.5 h-3.5 rounded-sm shrink-0" />
                    incluye ${m.initialIncluded.toFixed(2)} de iniciales Cashea
                  </p>
                )}
                {m.crediagroIncluded > 0 && (
                  <p className="flex items-center gap-1 text-[11px] text-green-700 mt-1">
                    <CrediagroLogo className="w-3.5 h-3.5 rounded-sm shrink-0" />
                    incluye ${m.crediagroIncluded.toFixed(2)} de iniciales Crediagro
                  </p>
                )}
                {m.abonosIncluded > 0 && (
                  <p className="text-[11px] text-emerald-700 mt-1">
                    🧾 incluye ${m.abonosIncluded.toFixed(2)} de abonos de fiado
                  </p>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
      )}
    </div>
  );

  const renderTodayTxCard = (gridClass = '') => (
    <div className={`${gridClass} bg-white p-6 rounded-xl shadow-sm border border-slate-200 flex flex-col justify-center min-h-[140px]`}>
      <div className="w-11 h-11 rounded-lg bg-emerald-100 flex items-center justify-center text-xl mb-3">🛍️</div>
      <h2 className="text-3xl font-bold text-slate-800">{todayTx}</h2>
      <p className="text-slate-500 font-medium mt-1">Transacciones hoy</p>
      {todayExchanges > 0 && (
        <p className="text-xs text-amber-700 font-semibold mt-0.5">
          +{todayExchanges} {todayExchanges === 1 ? 'cambio' : 'cambios'} de producto
        </p>
      )}
      <button
        type="button"
        onClick={goToTodayHistory}
        className="text-sm font-semibold text-teal-600 hover:text-teal-800 transition mt-2 text-left w-fit"
      >
        Ver todas
      </button>
    </div>
  );

  // ===== Historial de Transacciones =====
  // La tabla se dibuja con la misma función en la tarjeta y en la vista en
  // grande: `big` solo agranda la letra y quita el tope de altura de la lista
  // de productos. Así las dos muestran siempre lo mismo.
  const formatHistoryDay = (d: string) => d.split('-').reverse().join('/');
  const historyDateLabel = historyDateRange.start === historyDateRange.end
    ? formatHistoryDay(historyDateRange.start)
    : `del ${formatHistoryDay(historyDateRange.start)} al ${formatHistoryDay(historyDateRange.end)}`;
  const historyTotal = salesHistory.reduce((sum, s) => sum + (Number(s.total_amount) || 0), 0);

  const handleAnularSale = async (saleId: string, exchange: boolean) => {
    const msg = exchange
      ? '¿Anular este cambio de producto? El stock y los puntos del cliente volverán a como estaban antes del cambio.'
      : '¿Estás seguro de anular esta venta? El stock y los puntos del cliente serán revertidos inmediatamente.';
    if (!confirm(msg)) return;
    try {
      await deleteSaleAction(saleId);

      // Actualiza el estado local para que desaparezca al instante
      setSalesHistory(prev => prev.filter(s => s.id !== saleId));
      alert(exchange ? 'Cambio anulado con éxito' : 'Venta anulada con éxito');
      // Un cambio anulado devuelve unidades a la venta origen: refrescar marcas y métricas.
      setRefreshKey(k => k + 1);
    } catch (error) {
      if (error instanceof Error) {
        alert(error.message);
      } else {
        alert('Ocurrió un error inesperado al intentar anular la venta.');
      }
    }
  };

  // Exportar y el rango de fechas: los mismos controles en la tarjeta y en grande.
  const renderHistoryControls = () => (
    <>
      <button
        onClick={handleExportCSV}
        disabled={exporting}
        className="text-sm bg-[#0f5c5c] text-white px-4 py-2 rounded-lg font-medium hover:bg-[#0a4545] transition flex items-center justify-center gap-2 disabled:bg-slate-300 disabled:cursor-not-allowed w-full sm:w-auto shrink-0"
      >
        {exporting ? '⏳ Exportando...' : '📥 Exportar a .xlsx'}
      </button>

      <div className="flex items-center justify-between gap-1 sm:gap-2 text-sm bg-slate-50 p-1.5 rounded-lg border border-slate-200 w-full sm:w-auto">
        <input
          type="date"
          value={historyDateRange.start}
          onChange={(e) => setHistoryDateRange(prev => ({ ...prev, start: e.target.value }))}
          className="bg-transparent border-none outline-none text-slate-700 cursor-pointer flex-1 min-w-0 text-center sm:text-left"
        />
        <span className="text-slate-400 font-medium">-</span>
        <input
          type="date"
          value={historyDateRange.end}
          onChange={(e) => setHistoryDateRange(prev => ({ ...prev, end: e.target.value }))}
          className="bg-transparent border-none outline-none text-slate-700 cursor-pointer flex-1 min-w-0 text-center sm:text-left"
        />
      </div>
    </>
  );

  const renderHistoryTable = (big: boolean) => {
    if (salesHistory.length === 0) {
      return (
        <div className="py-10 text-center flex flex-col items-center">
          <span className="text-4xl mb-2 opacity-50">📂</span>
          <p className="text-slate-500 font-medium">No hay transacciones registradas en {currentStore.name}.</p>
        </div>
      );
    }
    // Tamaños: la tarjeta queda exactamente como antes; en grande todo sube un escalón.
    const cell = big ? 'p-4' : 'p-3';
    const tiny = big ? 'text-xs' : 'text-[10px]';
    const small = big ? 'text-sm' : 'text-[11px]';
    const chip = big ? 'text-sm' : 'text-xs';
    const nameCell = big ? 'max-w-[220px] break-words' : 'max-w-[150px] truncate';
    // En grande la cabecera queda fija arriba al bajar por la lista.
    const th = `${cell} font-semibold${big ? ' sticky top-0 z-10 bg-slate-100' : ''}`;
    return (
      <table className={`w-full text-left border-collapse ${big ? 'text-base min-w-[1100px]' : 'text-sm min-w-[900px]'}`}>
        <thead className="bg-slate-100 text-slate-600">
          <tr>
            <th className={`${th} rounded-tl-lg`}>Fecha</th>
            <th className={th}>Cliente</th>
            <th className={th}>Cajero</th>
            <th className={th}>Productos</th>
            <th className={th}>Pago</th>
            <th className={`${th} text-center`}>Cantidad</th>
            <th className={`${th} text-right rounded-tr-lg`}>Total</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {salesHistory.map((sale) => {
            // Cambio de producto: fila de `sales` con kind = 'exchange' cuyas
            // líneas negativas son lo devuelto y las positivas lo entregado.
            const exchange = isExchange(sale);
            const counts = exchangeCounts(sale.sale_items);
            // Descuento manual de la cajera: en una venta, sobre el total; en un
            // cambio, sobre la diferencia (db/exchange_03_discount.sql).
            const manualDiscount = manualDiscountOf(sale, sale.sale_items);
            const sourceDate = exchange && sale.exchange_of_sale_id ? sourceSaleDates[sale.exchange_of_sale_id] : null;
            const hasReturns = !exchange && (sale.sale_items ?? []).some((it: { id: string }) => (returnedByLine[it.id] || 0) > 0);
            return (
            <tr key={sale.id} className={`hover:bg-slate-50 transition-colors ${exchange ? 'bg-amber-50/40' : ''}`}>
              <td className={`${cell} text-slate-600 whitespace-nowrap`}>
                {/* El ojo: la venta completa. Pequeño y junto a la fecha, como lo
                    pidió el dueño (2026-12-22); el ::before agranda lo que se
                    puede tocar sin agrandar el dibujo. */}
                <div className="flex items-start gap-1.5">
                  <button
                    type="button"
                    onClick={() => setViewSaleId(sale.id)}
                    title="Ver la venta completa"
                    aria-label="Ver la venta completa"
                    className={`relative shrink-0 inline-flex items-center justify-center rounded border border-yellow-300 bg-yellow-50 text-teal-700 hover:bg-yellow-100 transition cursor-pointer before:absolute before:-inset-2 before:content-[''] ${big ? 'w-6 h-6' : 'w-[22px] h-[22px] -mt-px'}`}
                  >
                    <Eye className={big ? 'w-4 h-4' : 'w-3.5 h-3.5'} aria-hidden />
                  </button>
                  <div>
                    {parseSupabaseDate(sale.created_at).toLocaleString('es-VE', {
                      timeZone: 'America/Caracas',
                      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true
                    })}
                    {exchange && (
                      <span className={`block mt-1 w-fit ${tiny} font-bold uppercase tracking-wider text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded`}>
                        🔁 Cambio{sourceDate ? ` · venta del ${parseSupabaseDate(sourceDate).toLocaleDateString('es-VE', { timeZone: 'America/Caracas', day: '2-digit', month: '2-digit' })}` : ''}
                      </span>
                    )}
                    {hasReturns && (
                      <span className={`block mt-1 w-fit ${tiny} font-bold uppercase tracking-wider text-slate-600 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded`}>
                        Con cambio
                      </span>
                    )}
                  </div>
                </div>
              </td>
              <td className={`${cell} text-slate-800 font-medium ${nameCell}`}>
                {sale.customers?.full_name || 'Anónimo'}
              </td>
              <td className={`${cell} text-slate-600 ${nameCell}`}>
                {sale.profiles?.full_name || 'Desconocido'}
              </td>
              <td className={`${cell} align-top ${big ? 'min-w-[320px]' : 'min-w-[230px]'}`}>
                {/* Cada producto en dos renglones: el nombre COMPLETO (antes se
                    cortaba con «…» y la talla, que iba detrás, no se llegaba a ver)
                    y debajo código · talla/color · precio. En la tarjeta la lista
                    tiene tope de altura; en grande se ve entera. */}
                <ul className={big
                  ? 'list-disc pl-5 text-slate-600 text-sm space-y-2'
                  : 'list-disc pl-4 text-slate-600 text-xs space-y-1.5 max-h-48 overflow-y-auto pr-1 custom-scrollbar'}>
                  {sale.sale_items?.map((item: HistoryItem, idx: number) => {
                    const qty = Number(item.quantity) || 0;
                    const returnedHere = exchange ? 0 : (returnedByLine[item.id ?? ''] || 0);
                    const variant = formatVariant(item.products?.talla, item.products?.color);
                    const code = itemCode(item);
                    const muted = qty < 0 ? 'text-amber-600/80' : 'text-slate-400';
                    return (
                      <li key={idx} className={`${big ? 'max-w-[460px]' : 'max-w-[280px]'} ${qty < 0 ? 'text-amber-700' : ''}`}>
                        <div className="break-words">
                          <span className={`font-medium ${qty < 0 ? '' : 'text-slate-700'}`}>{qty < 0 ? `↩ ${-qty}x` : `${qty}x`}</span> {itemName(item)}
                        </div>
                        <div className={`${small} leading-snug ${muted}`}>
                          {code && <span className={item.products?.sku_barcode ? 'font-mono' : 'italic'}>{code}</span>}
                          {code && variant && ' · '}
                          {variant && (
                            <span className={`font-semibold ${qty < 0 ? 'text-amber-700' : 'text-slate-600'}`}>{variant}</span>
                          )}
                          {(code || variant) && ' · '}
                          {qty < 0
                            ? `devuelto · crédito $${Number(item.unit_price).toFixed(2)}`
                            : `$${Number(item.unit_price).toFixed(2)}`}
                          {returnedHere > 0 && (
                            <span className="text-amber-700 font-semibold ml-1">({returnedHere} devuelto)</span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </td>
              <td className={cell}>
                {sale.payment_method === FIADO_METHOD ? (() => {
                  // Fiado: lo que debe todavía, o pagado. fiado_paid_at lo pone el
                  // RPC al terminar de pagar (db/fiado_02_schema.sql).
                  const debe = Math.max(0, Number(sale.total_amount) - (fiadoPaidBySale[sale.id] || 0));
                  return sale.fiado_paid_at || debe <= 0.005 ? (
                    <div className={`${chip} font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 inline-block px-2 py-1 rounded whitespace-nowrap`}>
                      🧾 Fiado · pagado ✓
                    </div>
                  ) : (
                    <div className={`${chip} font-semibold text-amber-800 bg-amber-50 border border-amber-200 inline-block px-2 py-1 rounded whitespace-nowrap`}>
                      🧾 Fiado · debe ${debe.toFixed(2)}
                    </div>
                  );
                })() : sale.payment_method === EXCHANGE_NO_DIFF_METHOD ? (
                  <div className={`text-slate-500 font-medium ${chip} bg-slate-100 inline-block px-2 py-1 rounded`}>
                    Sin diferencia
                  </div>
                ) : sale.payment_method_2 ? (
                  <div className="flex flex-col gap-1 items-start">
                    <span className={`capitalize text-slate-800 font-medium ${chip} bg-slate-100 inline-block px-2 py-1 rounded`}>
                      {prettyMethod(sale.payment_method)} <span className="text-teal-700 font-semibold">(${Number(sale.payment_amount_1).toFixed(2)})</span>
                    </span>
                    <span className={`capitalize text-slate-800 font-medium ${chip} bg-slate-100 inline-block px-2 py-1 rounded`}>
                      {prettyMethod(sale.payment_method_2)} <span className="text-teal-700 font-semibold">(${Number(sale.payment_amount_2).toFixed(2)})</span>
                    </span>
                  </div>
                ) : (
                  <div className={`capitalize text-slate-800 font-medium ${chip} bg-slate-100 inline-block px-2 py-1 rounded`}>
                    {prettyMethod(sale.payment_method)}
                  </div>
                )}
                {/* Inicial de Cashea o Crediagro y cómo se pagó: «Inicial $34.00 · Punto de Venta». Las
                    ventas de antes de que la caja lo preguntara muestran solo el monto. */}
                {(() => {
                  const parts = casheaInitialParts(sale);
                  if (parts.length === 0) return null;
                  const how = parts.length === 2
                    ? parts.map(p => `${casheaInitialMethodLabel(p.method)} $${p.amount.toFixed(2)}`).join(' + ')
                    : casheaInitialMethodLabel(parts[0].method);
                  return (
                    <div className={`mt-1 ${small} font-semibold text-amber-800 bg-amber-50 border border-amber-200 inline-block px-2 py-0.5 rounded`}>
                      Inicial ${casheaInitialOf(sale).toFixed(2)}{how && ` · ${how}`}
                    </div>
                  );
                })()}
                {sale.payment_ref && (
                  <div className={`flex items-center gap-1 mt-1 ${big ? 'max-w-[220px]' : 'max-w-[150px]'}`}>
                    <span className={`${small} text-slate-400 truncate`}>Ref: {sale.payment_ref}</span>
                    <button
                      type="button"
                      onClick={() => setRefSale(sale)}
                      title="Ver la referencia completa"
                      aria-label="Ver la referencia completa"
                      className={`shrink-0 ${tiny} font-bold text-teal-700 bg-teal-50 border border-teal-200 rounded px-1.5 py-0.5 hover:bg-teal-100 transition cursor-pointer`}
                    >
                      ver
                    </button>
                  </div>
                )}
              </td>
              <td className={`${cell} text-center text-slate-700 font-semibold whitespace-nowrap`}>
                {exchange ? (
                  <span className={chip} title="devueltos / entregados">
                    <span className="text-amber-700">↩{counts.returned}</span> / <span className="text-teal-700">+{counts.added}</span>
                  </span>
                ) : saleItemCount(sale)}
              </td>
              <td className={`${cell} text-right`}>
                <p className={`font-bold text-slate-800${big ? ' text-lg' : ''}`}>
                  ${Number(sale.total_amount).toFixed(2)}
                  {exchange && (
                    <span className={`${small} text-slate-500 font-medium ml-1`}>{Number(sale.total_amount) > 0 ? 'diferencia' : 'sin dif.'}</span>
                  )}
                </p>
                <p className={`${small} text-slate-500 font-medium mt-0.5`}>
                  Bs. {(Number(sale.total_amount) * Number(sale.bcv_rate)).toFixed(2)}
                </p>
                {leftoverOf(sale) > 0 && (
                  <p className={`${small} text-amber-700 font-semibold mt-0.5`}>
                    ${leftoverOf(sale).toFixed(2)} para la tienda
                  </p>
                )}
                {manualDiscount > 0 && (
                  <p className={`${small} text-rose-600 font-semibold mt-0.5`}>
                    🏷 Descuento: −${manualDiscount.toFixed(2)}
                  </p>
                )}
                {Number(sale.redemption_discount_usd) > 0 && (
                  <p className={`${small} text-teal-600 font-semibold mt-0.5`}>
                    ✪ Canje: −${Number(sale.redemption_discount_usd).toFixed(2)}
                  </p>
                )}
                {Number(sale.punto_de_venta_surcharge_usd) > 0 && (
                  <p className={`${small} text-sky-600 font-semibold mt-0.5`}>
                    💳 Recargo Punto de Venta: +${Number(sale.punto_de_venta_surcharge_usd).toFixed(2)}
                  </p>
                )}
                {(correctionsBySale[sale.id] ?? 0) > 0 && (
                  <p className={`${small} text-indigo-600 font-semibold mt-0.5`}>
                    <button type="button" onClick={() => setCorrectSaleId(sale.id)} className="hover:underline" title="Ver qué se corrigió">
                      ✎ Corregida{correctionsBySale[sale.id] > 1 ? ` (${correctionsBySale[sale.id]})` : ''}
                    </button>
                  </p>
                )}
                {casheaInitialOf(sale) > 0 && (
                  <p className={`${small} text-amber-600 font-semibold mt-0.5`}>
                    🏪 Inicial {FINANCIERA_LABEL[financieraDe(sale) ?? 'cashea']}: ${casheaInitialOf(sale).toFixed(2)} · {FINANCIERA_LABEL[financieraDe(sale) ?? 'cashea']}: ${Math.max(0, casheaLeg(sale) - casheaInitialOf(sale)).toFixed(2)}
                  </p>
                )}

                {/* Cambio de producto: cajero y owner (el RPC limita al cajero a su tienda) */}
                <button
                  type="button"
                  onClick={() => setExchangeSaleId(sale.id)}
                  className={`${chip} text-teal-700 hover:text-teal-900 mt-2 font-semibold`}
                >
                  🔁 Cambiar
                </button>

                {/* Corregir un dato mal anotado (solo owner, módulo 21) */}
                {role === 'owner' && (
                  <button
                    type="button"
                    onClick={() => setCorrectSaleId(sale.id)}
                    className={`${chip} text-indigo-600 hover:text-indigo-800 mt-2 font-semibold${big ? ' ml-4' : ' ml-2'}`}
                  >
                    ✎ Corregir
                  </button>
                )}

                {/* Botón de anular venta / cambio (solo owner) */}
                {role === 'owner' && (
                  <button
                    onClick={() => handleAnularSale(sale.id, exchange)}
                    className={`${chip} text-red-500 hover:text-red-700 mt-2 font-semibold${big ? ' ml-4' : ''}`}
                  >
                    {exchange ? 'Anular Cambio' : 'Anular Venta'}
                  </button>
                )}
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
    );
  };

  const dateOptions: Intl.DateTimeFormatOptions = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' };
  const formattedDate = new Date().toLocaleDateString('es-ES', dateOptions);

  return (
    <div className="h-full font-sans max-w-[88rem] mx-auto flex flex-col gap-6 w-full pb-10">
      
      {/* --- CABECERA --- */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 shrink-0">
        <div>
          <h1 className="text-3xl font-bold text-slate-800">
            {role === 'cashier' ? 'Panel de Cajero' : 'Analíticas de la Sucursal'}
          </h1>
          <p className="text-slate-500">
            Mostrando datos de: <strong className="text-teal-700">{currentStore.name}</strong>
          </p>
        </div>
        <div className="bg-slate-200 text-slate-700 px-4 py-2 rounded-lg text-sm font-medium flex items-center capitalize">
          📅 {formattedDate}
        </div>
      </div>

      {/* =========================================================
          VISTA DEL CAJERO (CASHIER)
          ========================================================= */}
      {role === 'cashier' && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 w-full shrink-0">
          {renderTodaySalesCard('Tus Ventas de Hoy', 'md:col-span-2')}
          {renderTodayTxCard('md:self-start')}
        </div>
      )}

      {/* =========================================================
          VISTA DEL DUEÑO (OWNER / ADMIN)
          ========================================================= */}
      {role !== 'cashier' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 w-full shrink-0">
          
          {/* COLUMNA IZQUIERDA */}
          <div className="lg:col-span-2 space-y-6 flex flex-col w-full h-full">
            
            {/* Métricas: "Ventas de Hoy" ocupa 2 columnas y 3 filas; a su derecha
                se apilan Esta Semana, Este Mes y Transacciones hoy. En móvil todo va en una columna. */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6 w-full">
              {renderTodaySalesCard('Ventas de Hoy', 'md:col-span-2 md:row-span-3')}
              <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-200 flex flex-col justify-center min-h-[140px]">
                <p className="text-slate-500 font-medium mb-1">Esta Semana</p>
                <h2 className="text-3xl font-bold text-slate-800">${thisWeekUSD.toFixed(2)}</h2>
                <p className={`text-sm font-medium mt-1 truncate ${weekGrowth >= 0 ? 'text-emerald-600' : 'text-red-500'}`}>
                  {weekGrowth >= 0 ? '↗' : '↘'} {Math.abs(weekGrowth).toFixed(1)}% <span className="text-slate-400 font-normal">vs sem pasada</span>
                </p>
              </div>
              <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-200 flex flex-col justify-center min-h-[140px]">
                <p className="text-slate-500 font-medium mb-1">Este Mes</p>
                <h2 className="text-3xl font-bold text-slate-800">${thisMonthUSD.toFixed(2)}</h2>
                <p className={`text-sm font-medium mt-1 truncate ${monthGrowth >= 0 ? 'text-emerald-600' : 'text-red-500'}`}>
                  {monthGrowth >= 0 ? '↗' : '↘'} {Math.abs(monthGrowth).toFixed(1)}% <span className="text-slate-400 font-normal">vs mes pasado</span>
                </p>
              </div>
              {renderTodayTxCard()}
            </div>

            {/* GRÁFICO */}
            <div className="hidden md:flex bg-white p-6 rounded-xl shadow-sm border border-slate-200 flex-col flex-1 min-h-[350px]">
              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center mb-6 gap-4 w-full">
                <div>
                  <h3 className="text-lg font-bold text-slate-800">Ventas por Rango de Fecha</h3>
                  <p className="text-2xl font-bold text-teal-700 mt-1">${chartTotalSales.toFixed(2)}</p>
                </div>
                <div className="flex items-center justify-between gap-1 sm:gap-2 text-sm bg-slate-50 p-1.5 rounded-lg border border-slate-200 w-full sm:w-auto">
                  <input 
                    type="date" 
                    value={dateRange.start} 
                    onChange={(e) => setDateRange(prev => ({ ...prev, start: e.target.value }))}
                    className="bg-transparent border-none outline-none text-slate-700 cursor-pointer flex-1 min-w-0 text-center sm:text-left"
                  />
                  <span className="text-slate-400 font-medium">-</span>
                  <input 
                    type="date" 
                    value={dateRange.end} 
                    onChange={(e) => setDateRange(prev => ({ ...prev, end: e.target.value }))}
                    className="bg-transparent border-none outline-none text-slate-700 cursor-pointer flex-1 min-w-0 text-center sm:text-left"
                  />
                </div>
              </div>
              
              <div className="flex-1 w-full min-h-[250px] pr-2" style={{ minWidth: 0, minHeight: 0 }}>
                {chartData.length === 0 ? (
                  <div className="h-full flex items-center justify-center border-2 border-dashed border-slate-100 rounded-lg text-slate-400">
                    No hay ventas registradas en este rango.
                  </div>
                ) : (
                  <ResponsiveContainer width="100%" height={350}>
                    <AreaChart data={chartData} margin={{ top: 10, right: 50, left: 0, bottom: 0 }}>
                      <defs>
                        <linearGradient id="colorVentas" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#0f766e" stopOpacity={0.3}/>
                          <stop offset="95%" stopColor="#0f766e" stopOpacity={0}/>
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
                      <XAxis dataKey="fecha" tick={{ fontSize: 12, fill: '#64748b' }} axisLine={false} tickLine={false} />
                      <YAxis tick={{ fontSize: 12, fill: '#64748b' }} axisLine={false} tickLine={false} tickFormatter={(val) => `$${val}`} />
                      <Tooltip 
                        contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}
                        formatter={(value: any) => [`$${Number(value).toFixed(2)}`, 'Ventas Totales']}
                        labelFormatter={(label: any) => `Fecha: ${label}`}
                        labelStyle={{ color: '#64748b', marginBottom: '4px' }}
                      />
                      <Area type="monotone" dataKey="Ventas" stroke="#0f766e" strokeWidth={3} fillOpacity={1} fill="url(#colorVentas)" />
                    </AreaChart>
                  </ResponsiveContainer>
                )}
              </div>
            </div>
          </div>

          {/* COLUMNA DERECHA */}
          <div className="space-y-6 flex flex-col w-full">

            {/* Top Productos */}
            <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-200 flex flex-col min-h-[200px]">
              <div className="flex justify-between items-center mb-4">
                <h3 className="text-lg font-bold text-slate-800">Mejores Productos</h3>
                {topProducts.length > 0 && (
                  <button onClick={() => setIsProductsModalOpen(true)} className="text-xs font-semibold text-teal-600 hover:text-teal-800 transition">
                    Ver todos
                  </button>
                )}
              </div>
              <div className="space-y-3 flex-1 flex flex-col justify-start">
                {topProducts.length === 0 ? (
                  <p className="text-slate-500 text-sm m-auto">No hay ventas registradas.</p>
                ) : (
                  topProducts.slice(0, 3).map((product) => (
                    <div key={product.id} className="flex items-center gap-4 bg-slate-50 p-3 rounded-lg border border-slate-100">
                      <div className="w-10 h-10 bg-white shadow-sm border border-slate-100 rounded-lg flex items-center justify-center text-lg shrink-0">📦</div>
                      <div className="flex-1 min-w-0">
                        <p className="font-bold text-slate-800 text-sm truncate">{product.name}</p>
                        <p className="text-xs text-slate-500">{product.qty} unidades{product.variant ? ` · ${product.variant}` : ''}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="font-bold text-teal-700 text-sm">${product.price.toFixed(2)}</p>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Mejores Clientes */}
            <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-200 flex flex-col min-h-[200px]">
              <div className="flex justify-between items-center mb-4">
                <h3 className="text-lg font-bold text-slate-800">Mejores Clientes</h3>
                {topCustomers.length > 0 && (
                  <button onClick={() => setIsCustomersModalOpen(true)} className="text-xs font-semibold text-teal-600 hover:text-teal-800 transition">
                    Ver todos
                  </button>
                )}
              </div>
              <div className="space-y-3 flex-1 flex flex-col justify-start">
                {topCustomers.length === 0 ? (
                  <p className="text-slate-500 text-sm m-auto">No hay clientes registrados.</p>
                ) : (
                  topCustomers.slice(0, 3).map((customer, index) => (
                    <div key={index} className="flex items-center gap-4 bg-slate-50 p-3 rounded-lg border border-slate-100">
                      <div className="w-10 h-10 bg-teal-100 text-teal-700 rounded-full flex items-center justify-center font-bold shrink-0">
                        {customer.full_name.charAt(0).toUpperCase()}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-bold text-slate-800 text-sm truncate">{customer.full_name}</p>
                        <p className="text-xs text-slate-500">Cliente Frecuente</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="font-bold text-teal-700 text-sm">${customer.total_spent.toFixed(2)}</p>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Configuración de Descuento por Puntos (owner) */}
            <LoyaltySettingsCard />

          </div>
        </div>
      )}


      {/* --- SECCIÓN INFERIOR: HISTORIAL DE TRANSACCIONES --- */}
      <div ref={historyRef} className="bg-white p-6 rounded-xl shadow-sm border border-slate-200 flex flex-col w-full min-h-[400px] scroll-mt-6">
        <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center mb-6 gap-4 w-full">
          <h3 className="text-lg font-bold text-slate-800 shrink-0">Historial de Transacciones</h3>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 w-full lg:w-auto">
            <button
              type="button"
              onClick={() => setHistoryBig(true)}
              title="Ver el historial a pantalla completa, con letra más grande"
              className="text-sm bg-white text-[#0f5c5c] border border-teal-300 px-4 py-2 rounded-lg font-semibold hover:bg-teal-50 transition flex items-center justify-center gap-2 w-full sm:w-auto shrink-0"
            >
              <Maximize2 className="w-4 h-4" /> Ver en grande
            </button>
            {renderHistoryControls()}
          </div>
        </div>

        {loadingHistory ? (
          <div className="flex-1 flex justify-center items-center py-10">
            <p className="text-slate-500">Cargando transacciones...</p>
          </div>
        ) : (
          <div className="overflow-x-auto w-full">
            {renderHistoryTable(false)}
          </div>
        )}
      </div>

      {/* --- HISTORIAL EN GRANDE (pantalla completa) --- */}
      {/* z-40: el cambio de producto y la referencia (<Modal>, z-50) se abren
          ENCIMA de esta vista; Anular usa el confirm() del navegador. La lista
          se desplaza dentro de la vista (también a lo ancho en el teléfono). */}
      {historyBig && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="historial-grande-titulo"
          className="fixed inset-0 z-40 bg-white flex flex-col font-sans"
        >
          <div className="shrink-0 border-b border-slate-200 px-4 md:px-8 py-3 md:py-4 flex flex-wrap items-center gap-3">
            <div className="flex-1 min-w-[180px]">
              <h2 id="historial-grande-titulo" className="text-xl md:text-2xl font-bold text-slate-800">Historial de Transacciones</h2>
              <p className="text-sm text-slate-500">Vista ampliada · <strong className="text-teal-700">{currentStore.name}</strong></p>
            </div>
            <button
              type="button"
              onClick={() => setHistoryBig(false)}
              title="Cerrar (Esc)"
              className="order-2 lg:order-3 shrink-0 text-sm font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 px-4 py-2 rounded-lg transition"
            >
              ✕ Cerrar
            </button>
            <div className="order-3 lg:order-2 w-full lg:w-auto flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
              {renderHistoryControls()}
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-auto overscroll-contain px-4 md:px-8 py-4">
            {loadingHistory ? (
              <p className="py-10 text-center text-slate-500">Cargando transacciones...</p>
            ) : renderHistoryTable(true)}
          </div>

          <div className="shrink-0 border-t border-slate-200 bg-slate-50 px-4 md:px-8 py-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            {loadingHistory ? (
              <p className="text-sm text-slate-500">Cargando...</p>
            ) : (
              <>
                <p className="text-sm md:text-base text-slate-600">
                  <strong className="text-slate-800">{salesHistory.length} {salesHistory.length === 1 ? 'transacción' : 'transacciones'}</strong> · {historyDateLabel}
                  {/* El historial trae como mucho 100 ventas (ver fetchHistory). */}
                  {salesHistory.length >= 100 && (
                    <span className="block sm:inline sm:ml-2 text-xs text-amber-700">Se ven las 100 más recientes; el Excel trae todas.</span>
                  )}
                </p>
                <p className="text-lg md:text-xl font-bold text-slate-800">Total: ${historyTotal.toFixed(2)}</p>
              </>
            )}
          </div>
        </div>
      )}

      {/* --- LA VENTA COMPLETA (el ojo de cada fila del historial, módulo 24) --- */}
      <VentaCompletaModal ventaId={viewSaleId} onClose={() => setViewSaleId(null)} />

      {/* --- MODAL DE CAMBIO DE PRODUCTO (se abre desde una fila del historial) --- */}
      <ExchangeModal
        isOpen={exchangeSaleId !== null}
        onClose={() => setExchangeSaleId(null)}
        initialSaleId={exchangeSaleId}
        onDone={() => setRefreshKey(k => k + 1)}
      />

      {/* --- CORREGIR UNA VENTA (solo el dueño, módulo 21) --- */}
      <SaleCorrectionModal
        key={correctSaleId ?? 'cerrado'}
        saleId={correctSaleId}
        onClose={() => setCorrectSaleId(null)}
        onSaved={() => { setCorrectSaleId(null); setRefreshKey(k => k + 1); }}
      />

      {/* --- REFERENCIA DE PAGO COMPLETA --- */}
      {/* En la tabla la referencia va recortada (una columna angosta no puede
          crecer sin desarmar el resto del historial): aquí se ve entera y se
          puede copiar para cotejarla contra el banco. */}
      <Modal isOpen={refSale !== null} onClose={() => setRefSale(null)} title="Referencia de pago">
        {refSale && (
          <div className="space-y-4">
            <div className="text-sm text-slate-500">
              {parseSupabaseDate(refSale.created_at).toLocaleString('es-VE', {
                timeZone: 'America/Caracas',
                day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
              })}
              {' · '}
              <span className="text-slate-700 font-medium">{refSale.customers?.full_name || 'Anónimo'}</span>
              {' · '}
              <span className="text-slate-700 font-medium">${Number(refSale.total_amount).toFixed(2)}</span>
            </div>

            <p className="capitalize text-slate-800 font-medium text-xs bg-slate-100 inline-block px-2 py-1 rounded">
              {paymentToText(refSale)}
            </p>

            {/* break-all: una referencia larga baja de línea en vez de recortarse. */}
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 font-mono text-base md:text-lg text-slate-800 break-all">
              {refSale.payment_ref}
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setRefSale(null)}
                className="px-4 py-2 text-white bg-[#0f5c5c] rounded-lg hover:bg-[#0a4545] transition font-medium cursor-pointer"
              >
                Cerrar
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* --- MODALES "VER MÁS" --- */}
      {role !== 'cashier' && (
        <>
          <Modal isOpen={isProductsModalOpen} onClose={() => setIsProductsModalOpen(false)} title="Mejores 50 Productos">
            <div className="space-y-3 max-h-[60vh] overflow-y-auto pr-2 custom-scrollbar">
              {topProducts.map((product, idx) => (
                 <div key={product.id} className="flex items-center gap-4 bg-slate-50 p-3 rounded-lg border border-slate-100">
                   <div className="w-8 h-8 flex items-center justify-center font-bold text-slate-400 text-sm">#{idx + 1}</div>
                   <div className="w-10 h-10 bg-white shadow-sm border border-slate-100 rounded-lg flex items-center justify-center text-lg shrink-0">📦</div>
                   <div className="flex-1 min-w-0">
                     <p className="font-bold text-slate-800 text-sm truncate">{product.name}</p>
                     <p className="text-xs text-slate-500">{product.qty} unidades vendidas{product.variant ? ` · ${product.variant}` : ''}</p>
                   </div>
                   <div className="text-right shrink-0">
                     <p className="font-bold text-teal-700 text-sm">${product.price.toFixed(2)}</p>
                   </div>
                 </div>
              ))}
            </div>
          </Modal>

          <Modal isOpen={isCustomersModalOpen} onClose={() => setIsCustomersModalOpen(false)} title="Mejores 50 Clientes">
            <div className="space-y-3 max-h-[60vh] overflow-y-auto pr-2 custom-scrollbar">
              {topCustomers.map((customer, idx) => (
                <div key={idx} className="flex items-center gap-4 bg-slate-50 p-3 rounded-lg border border-slate-100">
                  <div className="w-8 h-8 flex items-center justify-center font-bold text-slate-400 text-sm">#{idx + 1}</div>
                  <div className="w-10 h-10 bg-teal-100 text-teal-700 rounded-full flex items-center justify-center font-bold shrink-0">
                    {customer.full_name.charAt(0).toUpperCase()}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-bold text-slate-800 text-sm truncate">{customer.full_name}</p>
                    <p className="text-xs text-slate-500">Cliente Frecuente</p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="font-bold text-teal-700 text-sm">${customer.total_spent.toFixed(2)}</p>
                  </div>
                </div>
              ))}
            </div>
          </Modal>
        </>
      )}
    </div>
  );
}