'use client';

import { useState, useRef, useEffect } from 'react';
import { createClient } from '@/lib/supabase/client';
import { usePOSStore, type CartItem } from '@/store/usePOSStore';
import { notifySaleWhatsApp } from './actions';
import { formatVariant } from '@/lib/productVariant';
import { isMissingColumnError } from '@/lib/supabaseErrors';
import { hasOffer, offerBadge, priceOf } from '@/lib/offers';
import { offersAvailable, pricedFallback, pricedTable } from '@/lib/pricedProducts';
import CasheaLogo from '@/components/CasheaLogo';
import CrediagroLogo from '@/components/CrediagroLogo';
import FinancieraLogo from '@/components/FinancieraLogo';
import {
  CASHEA_INITIAL_METHODS,
  CASHEA_INITIAL_METHOD_KEYS,
  FINANCIERA_LABEL,
  casheaInitialMethodLabel,
  esFinanciera,
  isMissingInitialMethodColumn,
  type CasheaInitialMethod,
  type Financiera,
} from '@/lib/cashea';
import { fetchCrediagroEnabled } from '@/lib/crediagro';
import ExchangeModal from '@/components/ExchangeModal';
import CameraScanner, { ScanButton } from '@/components/CameraScanner';
import { findProductByBarcode } from '@/lib/barcodeLookup';
import TransferModal from '@/components/TransferModal';
import {
  checkTransfersAvailable,
  fetchForeignSellable,
  fetchStores,
  isForeign,
  localStockOf,
  type StoreLite,
  type TransferProduct,
  type TransferResult,
} from '@/lib/transfers';
import { fetchTwinHere } from '@/lib/traslados';
import { FIADO_METHODS, fiadoErrorMessage, registrarAbono, useFiadoAccess, type FiadoMethod } from '@/lib/fiado';
import { ilikeWords } from '@/lib/search';


// Una variante hermana dentro del mismo producto padre (para el "cambiar"
// del carrito): id/precio/talla/color propios, con su stock local embebido.
interface SiblingVariant {
  id: string;
  name: string;
  price: number;
  talla: string | null;
  color: string | null;
  sku_barcode: string;
  parent_group_id: string | null;
  owner_store_id?: string | null;
  store_stock?: { stock: number }[];
  // Precio con la oferta vigente aplicada (vista v_products_priced). Ausente
  // mientras db/scanner_03_offers.sql no esté aplicado.
  effective_price?: number | null;
  offer_id?: string | null;
  offer_percent?: number | null;
}

// Pedido de "traer de la otra tienda" en curso: la ventana abierta y la promesa
// que espera quien la pidio (se resuelve con la transferencia, o con null).
type TransferAsk = {
  product: TransferProduct;
  fromStoreId: string;
  quantity: number;
  resolve: (r: TransferResult | null) => void;
};

type PaymentMethod = 'efectivo' | 'zelle' | 'pago_movil' | 'punto_de_venta' | 'cashea' | 'crediagro';
type DiscountType = 'none' | 'percent' | 'fixed';

type NotificationType = {
  message: string;
  type: 'success' | 'error';
} | null;

// Opciones de método de pago (reutilizadas por el modo simple y el dividido)
const PAYMENT_OPTIONS: { value: PaymentMethod; label: string }[] = [
  { value: 'efectivo', label: '💵 Efectivo' },
  { value: 'punto_de_venta', label: '💳 Punto de Venta' },
  { value: 'zelle', label: '🔄 Zelle' },
  { value: 'pago_movil', label: '📱 Pago Móvil' },
  { value: 'cashea', label: '🛍️ Cashea' },
  // Solo en las tiendas que lo tienen encendido (Usuarios): ver crediagroEnabled.
  { value: 'crediagro', label: '🌱 Crediagro' },
];

// Recargo por pago con Punto de Venta (cubre comisiones del servicio). Se
// cobra sobre el monto que efectivamente va en Punto de Venta, encima del
// total de la venta.
const PDV_SURCHARGE_RATE = 0.05;

// Métodos con los que se puede poner descuento manual (todos menos Cashea y Crediagro).
// Con Punto de Venta el 5% de recargo se calcula sobre el total ya rebajado.
const DISCOUNT_METHODS: PaymentMethod[] = ['efectivo', 'zelle', 'pago_movil', 'punto_de_venta'];

export default function POSPage() {
  const supabase = createClient();
  // 1. Extraemos currentStore del estado global
  const { cart, addToCart, removeFromCart, clearCart, bcvRate, currentStore } = usePOSStore();
  
  const searchInputRef = useRef<HTMLInputElement>(null);
  // Escáner con la cámara del teléfono (modo continuo: agrega uno tras otro).
  const [cameraOpen, setCameraOpen] = useState(false);

  const [docType, setDocType] = useState('V-');
  const [docNumber, setDocNumber] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  // Consentimiento para promociones por WhatsApp (la plantilla es MARKETING en
  // Meta: sin opt-in explícito no se le puede escribir al cliente).
  const [waOptIn, setWaOptIn] = useState(false);
  // El cliente pidió la baja ("Cancelar promociones"): no se le vuelve a
  // escribir nunca, y el cajero no puede re-suscribirlo desde la caja.
  const [waOptedOut, setWaOptedOut] = useState(false);
  // Los datos del cliente van plegados en una sola línea (teléfono y PC): se
  // abren al tocarla y se cierran solos al seguir con la venta.
  const [showCustomer, setShowCustomer] = useState(false);
  const customerBoxRef = useRef<HTMLDivElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);

  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod | null>(null);
  const [paymentRef, setPaymentRef] = useState('');
  // Recargo 5% Punto de Venta: desmarcado por default, el cajero lo activa.
  const [pdvSurchargeEnabled, setPdvSurchargeEnabled] = useState(false);

  // PAGO DIVIDIDO (hasta 2 métodos en una misma venta)
  const [splitPayment, setSplitPayment] = useState(false);
  const [paymentMethod2, setPaymentMethod2] = useState<PaymentMethod | null>(null);
  const [splitAmount1, setSplitAmount1] = useState<string>('');

  // CREDIAGRO: funciona igual que Cashea y usa su misma inicial (una venta va
  // por una o por la otra). El botón sale si la tienda lo tiene encendido en
  // Usuarios (db/crediagro_02_interruptor.sql); sin el SQL, no sale.
  const [crediagroEnabled, setCrediagroEnabled] = useState(false);

  // CASHEA: inicial que el cliente paga EN TIENDA ('' = 0). El monto del
  // método Cashea sigue siendo el completo; esto solo dice cuánto entró en caja.
  const [casheaInitial, setCasheaInitial] = useState<string>('');
  // ...y CÓMO la pagó (db/cashea_initial_method.sql): obligatorio si la
  // inicial es > 0. Se puede dividir en dos métodos, como el pago dividido:
  // el 1º lleva el monto que escribe el cajero y el 2º el resto.
  const [casheaInitialMethod, setCasheaInitialMethod] = useState<CasheaInitialMethod | null>(null);
  const [casheaInitialSplit, setCasheaInitialSplit] = useState(false);
  const [casheaInitialMethod2, setCasheaInitialMethod2] = useState<CasheaInitialMethod | null>(null);
  const [casheaInitialAmount1, setCasheaInitialAmount1] = useState<string>('');

  const [discountType, setDiscountType] = useState<DiscountType>('none');
  const [discountValue, setDiscountValue] = useState<string>('');

  // FIADO (db/fiado_02_schema.sql): el botón «Fiado» solo lo ve el dueño o
  // quien tenga el permiso en Usuarios. Con él encendido no hay método de
  // pago, descuento, canje de puntos, Cashea ni recargo: el cliente deja un
  // abono inicial opcional (con su método, o dividido en dos) y debe el resto.
  const fiadoAccess = useFiadoAccess();
  const [fiadoMode, setFiadoMode] = useState(false);
  const [fiadoInitial, setFiadoInitial] = useState<string>('');
  const [fiadoMethod, setFiadoMethod] = useState<FiadoMethod | null>(null);
  const [fiadoSplit, setFiadoSplit] = useState(false);
  const [fiadoMethod2, setFiadoMethod2] = useState<FiadoMethod | null>(null);
  const [fiadoAmount1, setFiadoAmount1] = useState<string>('');
  // Lo que el cliente ya debe en esta tienda (aviso al poner la cédula). Se
  // guarda con la tienda y la cédula consultadas: si cambian, el aviso no se
  // muestra hasta que llegue la respuesta nueva.
  const [debtLookup, setDebtLookup] = useState<{ key: string; debt: number | null } | null>(null);

  const [isLoading, setIsLoading] = useState(false);

  const [productSearch, setProductSearch] = useState('');
  const [searchResults, setSearchResults] = useState<any[]>([]);

  // NUEVOS ESTADOS PARA PRODUCTO RÁPIDO
  const [showQuickAdd, setShowQuickAdd] = useState(false);
  const [quickName, setQuickName] = useState('');
  const [quickPrice, setQuickPrice] = useState('');

  const [notification, setNotification] = useState<NotificationType>(null);

  // Cambio de producto: el modal busca la venta original por cédula y registra
  // el cambio con el RPC register_exchange (no pasa por handleCheckout).
  const [showExchange, setShowExchange] = useState(false);

  // NUEVOS ESTADOS PARA CANJE DE PUNTOS
  const [customerPoints, setCustomerPoints] = useState<number | null>(null);
  const [customerLookupName, setCustomerLookupName] = useState<string | null>(null);
  const [loyaltyCfg, setLoyaltyCfg] = useState({ points_per_block: 10, discount_per_block_usd: 10 });
  const [redeemBlocks, setRedeemBlocks] = useState(0);
  const redeemTouchedRef = useRef(false); // ¿el cajero ya ajustó el canje manualmente?

  // Transferencias entre tiendas (ver el bloque "PRODUCTOS DE LA OTRA TIENDA"
  // más abajo). Estos van acá arriba porque el cambio de tienda los resetea.
  const [transferAsk, setTransferAsk] = useState<TransferAsk | null>(null);
  const transferAskRef = useRef<TransferAsk | null>(null);
  const transferDoneRef = useRef<TransferResult | null>(null);
  // Productos de la otra tienda con unidades acá. Se consulta una vez por
  // búsqueda (al empezar a escribir) y no con cada tecla; se invalida al traer
  // un producto y al cambiar de tienda.
  const foreignCache = useRef<{ storeId: string; stock: Record<string, number> } | null>(null);

  // ==========================================
  // MITIGACIÓN CASO #2 TDD: Cambio de Tienda
  // ==========================================
  // Datos del cliente abiertos: el cursor va a la cédula, y un clic fuera de
  // ellos (buscar producto, elegir método, etc.) los vuelve a plegar. Se usa
  // 'click' y no 'pointerdown' para que la línea se pliegue DESPUÉS de que el
  // botón tocado haga lo suyo: si no, en el teléfono la pantalla se corre
  // entre el toque y el soltar, y el toque se pierde.
  useEffect(() => {
    if (!showCustomer) return;
    docInputRef.current?.focus();
    const onClick = (e: MouseEvent) => {
      const box = customerBoxRef.current;
      if (box && e.target instanceof Node && e.target.isConnected && !box.contains(e.target)) {
        setShowCustomer(false);
      }
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [showCustomer]);

  useEffect(() => {
    // Si el currentStore cambia, reseteamos absolutamente toda la interfaz del POS
    clearCart();
    setDocNumber('');
    setCustomerName('');
    setCustomerPhone('');
    setPaymentMethod(null);
    setPaymentRef('');
    setPdvSurchargeEnabled(false);
    setSplitPayment(false);
    setPaymentMethod2(null);
    setSplitAmount1('');
    setCasheaInitial('');
    setCasheaInitialMethod(null);
    setCasheaInitialSplit(false);
    setCasheaInitialMethod2(null);
    setCasheaInitialAmount1('');
    setDiscountType('none');
    setDiscountValue('');
    setProductSearch('');
    setSearchResults([]);
    setRedeemBlocks(0);
    setCustomerPoints(null);
    setCustomerLookupName(null);
    setWaOptIn(false);
    setWaOptedOut(false);
    setShowCustomer(false);
    setShowExchange(false);
    setFiadoMode(false);
    setFiadoInitial('');
    setFiadoMethod(null);
    setFiadoSplit(false);
    setFiadoMethod2(null);
    setFiadoAmount1('');
    redeemTouchedRef.current = false;
    // Transferencias: lo traído que se tenía guardado era de la tienda
    // anterior, y una ventana de "traer" abierta ya no aplica (se cierra como
    // cancelada; si la transferencia ya se hizo, quedó hecha).
    foreignCache.current = null;
    transferAskRef.current?.resolve(null);
    transferAskRef.current = null;
    setTransferAsk(null);
  }, [currentStore?.id, clearCart]);

  // Cargar la configuración de lealtad de la sucursal activa (fallback 10/10)
  useEffect(() => {
    if (!currentStore) return;
    (async () => {
      const { data } = await supabase
        .from('loyalty_settings')
        .select('points_per_block, discount_per_block_usd')
        .eq('store_id', currentStore.id)
        .maybeSingle();
      if (data) {
        setLoyaltyCfg({
          points_per_block: data.points_per_block,
          discount_per_block_usd: Number(data.discount_per_block_usd),
        });
      } else {
        setLoyaltyCfg({ points_per_block: 10, discount_per_block_usd: 10 });
      }
    })();
  }, [currentStore?.id]);

  // ¿Esta tienda cobra con Crediagro? Se lee al entrar y al cambiar de tienda.
  const crediagroStoreId = currentStore?.id ?? null;
  useEffect(() => {
    if (!crediagroStoreId) return;
    let cancelled = false;
    fetchCrediagroEnabled(createClient(), crediagroStoreId).then((on) => {
      if (!cancelled) setCrediagroEnabled(on);
    });
    return () => {
      cancelled = true;
    };
  }, [crediagroStoreId]);

  // Leer el saldo de puntos EN VIVO cuando el cajero ingresa la cédula
  useEffect(() => {
    const cleanDocNumber = docNumber.trim();
    redeemTouchedRef.current = false; // al cambiar de cliente, volvemos al default (máximo)
    if (!currentStore || cleanDocNumber === '') {
      setCustomerPoints(null);
      setCustomerLookupName(null);
      return;
    }
    const fullDocumentId = `${docType}${cleanDocNumber}`;
    let cancelled = false;
    const timer = setTimeout(async () => {
      // Saldo UNIFICADO: suma de puntos del cliente en TODAS las sucursales
      const { data } = await supabase.rpc('get_global_points', {
        p_document_id: fullDocumentId,
      });
      if (cancelled) return;
      if (data) {
        setCustomerPoints(data.points ?? 0);
        setCustomerLookupName(data.full_name ?? null);
        // Refleja el consentimiento ya registrado (en cualquier sucursal).
        setWaOptIn(data.wa_opt_in === true);
        setWaOptedOut(data.wa_opt_out === true);
      } else {
        setCustomerPoints(null);
        setCustomerLookupName(null);
        setWaOptIn(false);
        setWaOptedOut(false);
      }
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [docType, docNumber, currentStore?.id]);

  // Si el cliente ya debe en esta tienda, la caja lo avisa (solo a quien puede
  // fiar: las demás no ven Cuentas por cobrar).
  const storeIdForDebt = currentStore?.id ?? null;
  const debtKey = fiadoAccess.allowed && storeIdForDebt && docNumber.trim() !== ''
    ? `${storeIdForDebt}|${docType}${docNumber.trim()}`
    : null;
  useEffect(() => {
    if (!debtKey || !storeIdForDebt) return;
    const fullDocumentId = debtKey.slice(debtKey.indexOf('|') + 1);
    let cancelled = false;
    const timer = setTimeout(async () => {
      const { data, error } = await createClient()
        .from('sales')
        .select('total_amount, fiado_payments(amount_usd)')
        .eq('store_id', storeIdForDebt)
        .eq('customer_id', fullDocumentId)
        .eq('payment_method', 'fiado')
        .is('fiado_paid_at', null);
      if (cancelled) return;
      if (error || !data) { setDebtLookup({ key: debtKey, debt: null }); return; }
      const debt = (data as { total_amount: number; fiado_payments: { amount_usd: number }[] | null }[])
        .reduce((sum, s) => sum + Number(s.total_amount) - (s.fiado_payments ?? []).reduce((a, p) => a + Number(p.amount_usd), 0), 0);
      setDebtLookup({ key: debtKey, debt: debt > 0.005 ? Number(debt.toFixed(2)) : null });
    }, 450);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [debtKey, storeIdForDebt]);
  const customerDebt = debtKey && debtLookup?.key === debtKey ? debtLookup.debt : null;

  // Cálculos de totales y descuentos
  const subtotalUSD = cart.reduce((acc, item) => acc + (item.price * item.quantity), 0);
  const totalItems = cart.reduce((acc, item) => acc + item.quantity, 0);

  let discountAmount = 0;
  // El descuento manual NO aplica en modo de pago dividido.
  const discountAllowed = !fiadoMode && !splitPayment && paymentMethod !== null && DISCOUNT_METHODS.includes(paymentMethod);
  if (discountAllowed && discountValue !== '' && !isNaN(Number(discountValue))) {
    const val = Number(discountValue);
    if (discountType === 'percent') {
      discountAmount = subtotalUSD * (val / 100);
    } else if (discountType === 'fixed') {
      discountAmount = val;
    }
  }

  const totalAfterManual = Math.max(0, subtotalUSD - discountAmount);

  // --- Canje de puntos (descuento por lealtad) ---
  const maxBlocksByBalance = customerPoints !== null
    ? Math.floor(customerPoints / loyaltyCfg.points_per_block)
    : 0;
  const maxBlocksByTotal = Math.floor(totalAfterManual / loyaltyCfg.discount_per_block_usd);
  const maxBlocks = Math.max(0, Math.min(maxBlocksByBalance, maxBlocksByTotal));
  // Al fiar no se canjean puntos (pedido del dueño).
  const activeRedeemBlocks = fiadoMode ? 0 : redeemBlocks;
  const redemptionDiscount = activeRedeemBlocks * loyaltyCfg.discount_per_block_usd;
  const pointsToConsume = activeRedeemBlocks * loyaltyCfg.points_per_block;

  // Total de la venta ANTES del recargo de Punto de Venta (lo que valen los
  // artículos, ya con descuento manual y canje de puntos aplicados).
  const baseTotalUSD = Math.max(0, totalAfterManual - redemptionDiscount);

  // --- Pago dividido: el método 1 lleva el monto ingresado (sobre el total
  // base, sin recargo); el método 2 el resto. ---
  const splitAmount1Num = isNaN(Number(splitAmount1)) ? 0 : Number(splitAmount1);
  const splitAmount2BaseNum = Math.max(0, Number((baseTotalUSD - splitAmount1Num).toFixed(2)));

  // --- Recargo 5% Punto de Venta: se cobra sobre el monto que va en Punto de
  // Venta (el total completo en pago simple, o solo su parte en pago dividido). ---
  const pdvInvolved = paymentMethod === 'punto_de_venta' || (splitPayment && paymentMethod2 === 'punto_de_venta');
  const pdvBaseAmount = splitPayment
    ? (paymentMethod === 'punto_de_venta' ? splitAmount1Num : paymentMethod2 === 'punto_de_venta' ? splitAmount2BaseNum : 0)
    : (paymentMethod === 'punto_de_venta' ? baseTotalUSD : 0);
  const pdvSurchargeAmount = (pdvInvolved && pdvSurchargeEnabled)
    ? Number((pdvBaseAmount * PDV_SURCHARGE_RATE).toFixed(2))
    : 0;

  // Total final a cobrar (ya incluye el recargo de Punto de Venta, si aplica).
  const totalUSD = baseTotalUSD + pdvSurchargeAmount;
  const totalVES = totalUSD * bcvRate;

  // --- Fiado: abono inicial (opcional) y lo que queda a deber -------------
  const fiadoInitialNum = fiadoMode && fiadoInitial !== '' && !isNaN(Number(fiadoInitial))
    ? Number(Number(fiadoInitial).toFixed(2))
    : 0;
  const fiadoInitialInvalid = fiadoMode && (fiadoInitialNum < 0 || (fiadoInitialNum > 0 && fiadoInitialNum >= totalUSD));
  const fiadoAmount1Num = fiadoAmount1 !== '' && !isNaN(Number(fiadoAmount1)) ? Number(fiadoAmount1) : 0;
  const fiadoAmount2Num = Math.max(0, Number((fiadoInitialNum - fiadoAmount1Num).toFixed(2)));
  const fiadoSplitInvalid = fiadoSplit && fiadoAmount1 !== '' && (fiadoAmount1Num <= 0 || fiadoAmount2Num <= 0);
  const fiadoReceived = fiadoInitialInvalid ? 0 : fiadoInitialNum;
  const fiadoOwes = Math.max(0, Number((totalUSD - fiadoReceived).toFixed(2)));
  // ¿Es un cliente que ya existe? (get_global_points lo encontró)
  const customerKnown = customerPoints !== null;

  // Encender o apagar «Fiado». Al encender se limpia todo lo que no aplica.
  const resetFiado = () => {
    setFiadoMode(false);
    setFiadoInitial('');
    setFiadoMethod(null);
    setFiadoSplit(false);
    setFiadoMethod2(null);
    setFiadoAmount1('');
  };
  const toggleFiado = () => {
    if (fiadoMode) {
      resetFiado();
      return;
    }
    setFiadoMode(true);
    setPaymentMethod(null);
    setSplitPayment(false);
    setPaymentMethod2(null);
    setSplitAmount1('');
    setPdvSurchargeEnabled(false);
    setDiscountType('none');
    setDiscountValue('');
    setCasheaInitial('');
    setCasheaInitialMethod(null);
    setCasheaInitialSplit(false);
    setCasheaInitialMethod2(null);
    setCasheaInitialAmount1('');
    if (docNumber.trim() === '') setShowCustomer(true);
  };

  // Montos finales por método (con el recargo sumado al que corresponda a Punto de Venta).
  const splitAmount1Final = splitAmount1Num + (paymentMethod === 'punto_de_venta' ? pdvSurchargeAmount : 0);
  const splitAmount2Num = splitAmount2BaseNum + (paymentMethod2 === 'punto_de_venta' ? pdvSurchargeAmount : 0);

  // --- Cashea o Crediagro: inicial pagada en tienda ----------------------
  // Las dos funcionan igual; `financiera` dice cuál lleva esta venta. Lo que
  // sigue dice «Cashea», pero vale para las dos.
  // Monto COMPLETO que va por Cashea (Cashea nunca lleva recargo PDV, así que
  // son montos base). La inicial es la parte de ese monto que el cliente paga
  // en caja hoy; Cashea le paga al comercio el resto ("Restante por Cashea").
  const financiera: Financiera | null = esFinanciera(paymentMethod)
    ? paymentMethod
    : splitPayment && esFinanciera(paymentMethod2) ? paymentMethod2 : null;
  const financieraLabel = financiera ? FINANCIERA_LABEL[financiera] : '';
  const casheaInvolved = financiera !== null;
  const casheaLegAmount = financiera === null
    ? 0
    : !splitPayment ? baseTotalUSD : paymentMethod === financiera ? splitAmount1Num : splitAmount2BaseNum;
  const casheaInitialNum = casheaInvolved && casheaInitial !== '' && !isNaN(Number(casheaInitial))
    ? Number(casheaInitial)
    : 0;
  // Vacía o 0 siempre es válida; si se ingresa, debe ser 0 <= inicial < monto Cashea.
  const casheaInitialInvalid = casheaInvolved
    && (casheaInitialNum < 0 || (casheaInitialNum > 0 && casheaInitialNum >= casheaLegAmount));
  const casheaRemaining = Math.max(0, Number((casheaLegAmount - casheaInitialNum).toFixed(2)));

  // Cómo se pagó la inicial. Se pregunta solo si hay una inicial válida > 0.
  // Montos redondeados a centavos, igual que lo que se guarda.
  const casheaInitialRounded = Number(casheaInitialNum.toFixed(2));
  const casheaInitialNeedsMethod = casheaInvolved && casheaInitialRounded > 0 && !casheaInitialInvalid;
  const casheaInitialAmount1Num = casheaInitialAmount1 !== '' && !isNaN(Number(casheaInitialAmount1))
    ? Number(casheaInitialAmount1)
    : 0;
  const casheaInitialAmount2Num = Math.max(0, Number((casheaInitialRounded - casheaInitialAmount1Num).toFixed(2)));
  const casheaInitialSplitInvalid = casheaInitialSplit && casheaInitialAmount1 !== ''
    && (casheaInitialAmount1Num <= 0 || casheaInitialAmount2Num <= 0);
  // Texto corto del método para el panel del total: «Pago Móvil» o «Pago Móvil + Efectivo».
  const casheaInitialMethodShort = casheaInitialSplit
    ? [casheaInitialMethod, casheaInitialMethod2].filter(Boolean).map((m) => casheaInitialMethodLabel(m)).join(' + ')
    : casheaInitialMethodLabel(casheaInitialMethod);

  // La inicial y cómo se pagó, de vuelta a vacío.
  const resetCasheaInitial = () => {
    setCasheaInitial('');
    setCasheaInitialMethod(null);
    setCasheaInitialSplit(false);
    setCasheaInitialMethod2(null);
    setCasheaInitialAmount1('');
  };

  // Si tras un cambio de método ya no hay Cashea ni Crediagro, la inicial no aplica
  // y se limpia (se decide con los valores NUEVOS, no con el estado anterior).
  const clearCasheaInitialIfNotInvolved = (m1: PaymentMethod | null, m2: PaymentMethod | null, split: boolean) => {
    if (!esFinanciera(m1) && !(split && esFinanciera(m2))) resetCasheaInitial();
  };
  // Métodos que se ofrecen, y los que no pueden ir juntos en un pago dividido:
  // el mismo dos veces, o Cashea con Crediagro (comparten la inicial).
  const paymentOptions = PAYMENT_OPTIONS.filter((o) => o.value !== 'crediagro' || crediagroEnabled);
  const incompatibles = (a: PaymentMethod | null, b: PaymentMethod | null) =>
    a !== null && b !== null && (a === b || (esFinanciera(a) && esFinanciera(b)));

  // «➗ Dividir inicial»: al entrar se conserva el 1º método; al salir se
  // descarta el 2º y el monto.
  const toggleCasheaInitialSplit = () => {
    setCasheaInitialSplit((prev) => !prev);
    setCasheaInitialMethod2(null);
    setCasheaInitialAmount1('');
  };
  // Botones del modo simple (un solo método).
  const selectSimpleMethod = (m: PaymentMethod) => {
    setPaymentMethod(m);
    clearCasheaInitialIfNotInvolved(m, paymentMethod2, splitPayment);
  };

  // Fila "Inicial (en tienda)" + línea "Restante por Cashea / Crediagro". Se usan en el
  // modo simple y en el dividido (mismo diseño que las filas Método 1 / 2).
  const renderCasheaInitialRow = () => (
    <div>
      <label className="block text-sm font-semibold text-slate-600 mb-1">
        Inicial (en tienda)
        <span
          title={`Cuota inicial que el cliente paga hoy en la tienda. ${financieraLabel} le paga al comercio el resto.`}
          className="ml-1 cursor-help text-slate-400"
        >
          ℹ️
        </span>
      </label>
      <div className="flex gap-2">
        <div className="flex-1 min-w-0 flex items-center gap-2 p-2.5 border border-amber-200 rounded-lg bg-amber-50 text-amber-800 text-sm">
          {financiera && <FinancieraLogo financiera={financiera} className="w-5 h-5 rounded shrink-0" />}
          <span className="truncate">Pagado en caja</span>
        </div>
        <div className="relative w-28 shrink-0">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500">$</span>
          <input
            type="number"
            min="0"
            step="0.01"
            value={casheaInitial}
            onChange={(e) => setCasheaInitial(e.target.value)}
            onFocus={(e) => e.target.select()}
            placeholder="0.00"
            className={`w-full pl-7 pr-2 py-2.5 border rounded-lg bg-white text-slate-800 text-base outline-none focus:ring-2 transition ${casheaInitialInvalid ? 'border-red-400 focus:ring-red-400' : 'border-slate-300 focus:ring-teal-600'}`}
          />
        </div>
      </div>
    </div>
  );

  // «¿Cómo pagó la inicial?»: los mismos métodos de la caja (sin Cashea). La
  // inicial suma en ese método del desglose de Reportes. Va debajo de la fila
  // de la inicial, en el modo simple y en el dividido.
  const methodSelectClass = 'flex-1 min-w-0 p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 text-base outline-none focus:ring-2 focus:ring-teal-600 transition';
  const renderCasheaInitialMethod = () => (
    <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg space-y-2 animate-fade-in-down">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold text-slate-700">
          ¿Cómo pagó la inicial? <span className="text-red-500">*</span>
        </span>
        <button
          type="button"
          onClick={toggleCasheaInitialSplit}
          className={`text-xs font-bold px-2.5 py-1 rounded-lg border transition whitespace-nowrap ${
            casheaInitialSplit
              ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]'
              : 'bg-white text-teal-700 border-teal-200 hover:bg-teal-50'
          }`}
        >
          {casheaInitialSplit ? '✕ Un solo método' : '➗ Dividir inicial'}
        </button>
      </div>

      {!casheaInitialSplit ? (
        <div className="grid grid-cols-2 gap-2">
          {CASHEA_INITIAL_METHODS.map((o) => (
            <button
              key={o.value}
              type="button"
              onClick={() => setCasheaInitialMethod(o.value)}
              className={`py-2 rounded-lg border flex items-center justify-center gap-2 transition ${casheaInitialMethod === o.value ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]' : 'bg-white text-slate-600 border-slate-200 hover:border-teal-600'}`}
            >
              <span className="text-lg">{o.icon}</span>
              <span className="text-sm font-medium text-center">{o.label}</span>
            </button>
          ))}
        </div>
      ) : (
        <>
          <div className="flex gap-2">
            <select
              value={casheaInitialMethod ?? ''}
              onChange={(e) => {
                const val = e.target.value as CasheaInitialMethod;
                setCasheaInitialMethod(val);
                if (casheaInitialMethod2 === val) setCasheaInitialMethod2(null);
              }}
              className={methodSelectClass}
            >
              <option value="" disabled>Método 1...</option>
              {CASHEA_INITIAL_METHODS.map((o) => (
                <option key={o.value} value={o.value}>{o.icon} {o.label}</option>
              ))}
            </select>
            <div className="relative w-28 shrink-0">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500">$</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={casheaInitialAmount1}
                onChange={(e) => setCasheaInitialAmount1(e.target.value)}
                onFocus={(e) => e.target.select()}
                placeholder="0.00"
                className={`w-full pl-7 pr-2 py-2.5 border rounded-lg bg-white text-slate-800 text-base outline-none focus:ring-2 transition ${casheaInitialSplitInvalid ? 'border-red-400 focus:ring-red-400' : 'border-slate-300 focus:ring-teal-600'}`}
              />
            </div>
          </div>
          <div className="flex gap-2">
            <select
              value={casheaInitialMethod2 ?? ''}
              onChange={(e) => setCasheaInitialMethod2(e.target.value as CasheaInitialMethod)}
              className={methodSelectClass}
            >
              <option value="" disabled>Método 2...</option>
              {CASHEA_INITIAL_METHODS.filter((o) => o.value !== casheaInitialMethod).map((o) => (
                <option key={o.value} value={o.value}>{o.icon} {o.label}</option>
              ))}
            </select>
            <div className="relative w-28 shrink-0">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500">$</span>
              <input
                type="text"
                value={casheaInitialAmount2Num.toFixed(2)}
                readOnly
                className="w-full pl-7 pr-2 py-2.5 border border-slate-200 rounded-lg bg-slate-100 text-slate-600 text-base font-semibold outline-none"
              />
            </div>
          </div>
          <p className={`text-xs font-medium ${casheaInitialSplitInvalid ? 'text-red-500' : 'text-slate-500'}`}>
            {casheaInitialSplitInvalid
              ? `El monto del método 1 debe ser mayor a $0 y menor a $${casheaInitialRounded.toFixed(2)}.`
              : `El método 2 cubre el resto de la inicial ($${casheaInitialAmount2Num.toFixed(2)}).`}
          </p>
        </>
      )}
    </div>
  );

  const renderCasheaRemaining = () => (
    <div className={`flex items-center justify-between gap-2 rounded-lg px-3 py-2 border ${casheaInitialInvalid ? 'bg-red-50 border-red-200 text-red-600' : 'bg-teal-50 border-teal-200 text-teal-800'}`}>
      {casheaInitialInvalid ? (
        <span className="text-sm font-medium">La inicial debe ser menor a ${casheaLegAmount.toFixed(2)}</span>
      ) : (
        <>
          <span className="text-sm font-semibold">Restante por {financieraLabel}</span>
          <span className="text-lg font-bold">${casheaRemaining.toFixed(2)}</span>
        </>
      )}
    </div>
  );

  const toggleSplitPayment = () => {
    setSplitPayment((prev) => {
      const next = !prev;
      // El monto que va por Cashea cambia de significado al cambiar de modo:
      // la inicial (y cómo se pagó) se vuelve a pedir.
      resetCasheaInitial();
      if (!next) {
        setPaymentMethod2(null);
        setSplitAmount1('');
      } else {
        // Al activar, arrancamos sin descuento manual para evitar ambigüedad.
        setDiscountType('none');
        setDiscountValue('');
      }
      return next;
    });
  };

  // Default: aplicar el descuento MÁXIMO disponible. Si el cajero ya ajustó
  // el canje manualmente, respetamos su elección (solo acotamos hacia abajo).
  useEffect(() => {
    if (redeemTouchedRef.current) {
      setRedeemBlocks((b) => Math.min(b, maxBlocks));
    } else {
      setRedeemBlocks(maxBlocks);
    }
  }, [maxBlocks]);

  // El cartel de éxito se cierra solo muy rápido (o con el botón OK, que
  // cancela el temporizador para que no quede un timeout huérfano).
  const notificationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dismissNotification = () => {
    if (notificationTimer.current) {
      clearTimeout(notificationTimer.current);
      notificationTimer.current = null;
    }
    setNotification(null);
  };

  const showNotification = (message: string, type: 'success' | 'error') => {
    if (notificationTimer.current) clearTimeout(notificationTimer.current);
    setNotification({ message, type });
    notificationTimer.current = setTimeout(() => {
      notificationTimer.current = null;
      setNotification(null);
    }, type === 'success' ? 1500 : 4000);
  };

  useEffect(() => () => {
    if (notificationTimer.current) clearTimeout(notificationTimer.current);
  }, []);

  // ==========================================
  // PRODUCTOS DE LA OTRA TIENDA (transferencias)
  // ==========================================
  // La caja vende lo propio O lo que tenga unidades traídas a esta tienda. Un
  // producto de la otra tienda sin unidades acá no se vende: primero se trae
  // (RPC transfer_stock), y recién ahí entra al carrito. La transferencia se
  // hace AL AGREGAR y no al cobrar, a propósito: handleCheckout no se toca y
  // sigue descontando la fila de esta tienda, que ya tiene la unidad.
  //
  // transfersOn = el SQL de transferencias está aplicado. Mientras no lo esté,
  // nada de este bloque se activa y la caja se comporta como siempre.
  const [allStores, setAllStores] = useState<StoreLite[]>([]);
  const [transfersOn, setTransfersOn] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [stores, ok] = await Promise.all([fetchStores(supabase), checkTransfersAvailable(supabase)]);
      if (cancelled) return;
      setAllStores(stores);
      setTransfersOn(ok);
    })();
    return () => { cancelled = true; };
  }, [supabase]);

  const storeNameOf = (id?: string | null) => allStores.find(s => s.id === id)?.name ?? 'la otra tienda';

  // La ventana "este producto es de la otra tienda". Quien la pide espera una
  // promesa que se resuelve al cerrarla: con la transferencia hecha, o con null
  // si se canceló. Mientras tanto la cámara no lee (espera a onScan) y el
  // lector de códigos no puede teclear (la ventana anula el teclado).
  const askTransfer = (product: TransferProduct, fromStoreId: string, quantity: number) =>
    new Promise<TransferResult | null>(resolve => {
      const ask: TransferAsk = { product, fromStoreId, quantity, resolve };
      transferDoneRef.current = null;
      transferAskRef.current = ask;
      setTransferAsk(ask);
    });

  const closeTransferAsk = () => {
    const ask = transferAskRef.current;
    if (!ask) return;
    transferAskRef.current = null;
    setTransferAsk(null);
    ask.resolve(transferDoneRef.current);
    transferDoneRef.current = null;
  };

  const foreignSellable = async (storeId: string, refresh: boolean) => {
    const c = foreignCache.current;
    if (c && c.storeId === storeId && !refresh) return c.stock;
    const stock = await fetchForeignSellable(supabase, storeId);
    foreignCache.current = { storeId, stock };
    return stock;
  };

  // PUNTO DE CONTROL ÚNICO. Todo lo que SUMA unidades al carrito pasa por acá:
  // el escaneo, el clic en el buscador, el botón "+" y el cambio de variante.
  // El carrito no tiene tope de cantidad y el cobro no valida la tienda dueña,
  // así que si un producto ajeno entrara por otro lado, se vendería sin
  // traerlo y dejaría el stock en negativo donde ninguna pantalla lo muestra.
  //
  //   'added'      -> se agregó (es de esta tienda, o ya había unidades acá)
  //   'cancelled'  -> el cajero canceló la ventana: NO se agregó
  //   {resultado}  -> se trajo de la otra tienda y se agregó
  const guardBusy = useRef(false);
  const addGuarded = async (item: CartItem): Promise<'added' | 'cancelled' | TransferResult> => {
    if (!currentStore || !transfersOn || !isForeign(item.owner_store_id, currentStore.id) || item.quantity <= 0) {
      addToCart(item);
      return 'added';
    }
    if (guardBusy.current) return 'cancelled';
    guardBusy.current = true;
    try {
      // Stock fresco, no el de la lista: otro cajero pudo vender o traer entre tanto.
      const inCart = usePOSStore.getState().cart.find(i => i.id === item.id)?.quantity ?? 0;
      const local = Math.max(0, (await localStockOf(supabase, item.id, currentStore.id)) ?? 0);
      const missing = inCart + item.quantity - local;
      if (missing <= 0) {
        addToCart(item);
        return 'added';
      }

      const result = await askTransfer(
        {
          id: item.id, name: item.name, talla: item.talla, color: item.color,
          owner_store_id: item.owner_store_id ?? null, price: item.price,
        },
        item.owner_store_id as string,
        missing,
      );
      if (!result) return 'cancelled';

      foreignCache.current = null;
      setSiblingsByGroup({}); // el "Stock N" de las variantes quedó viejo
      // Si trajo más de lo que faltaba, esas unidades también van a la venta
      // (la ventana dice "traer y agregar a la venta").
      addToCart({ ...item, quantity: item.quantity + Math.max(0, result.quantity - missing) });
      return result;
    } finally {
      guardBusy.current = false;
    }
  };

  // Cada búsqueda por nombre lleva un número: si llega la respuesta de una
  // búsqueda vieja (o ya se escaneó un código), se descarta.
  const searchSeq = useRef(0);

  const handleSearchChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setProductSearch(val);
    const seq = ++searchSeq.current;

    // Sin los caracteres que rompen el filtro .or(), y con los espacios como
    // comodín: hay nombres guardados con dos espacios (ver lib/search.ts).
    const term = val.replace(/[%*_,()\\]/g, ' ').trim();
    if (val.trim().length > 1 && term && currentStore) {
      const pattern = ilikeWords(term);
      const filter = `sku_barcode.ilike.${pattern},name.ilike.${pattern}`;
      // Se lee de la vista con ofertas: el precio que ve el cajero tiene que
      // ser el que se va a cobrar. Si el SQL de ofertas no está aplicado,
      // pricedFallback degrada a `products` y todo sigue como antes.
      //
      // Solo productos de la tienda activa (owner_store_id). Las dos tiendas
      // tienen productos casi iguales ("BILLETERA CALVIN KLEIN" en una,
      // "BILLETERAS CALVIN KLEIN" en la otra): al elegir el de la otra tienda,
      // la venta descontaba stock donde no lo había (quedaba en -1) y el
      // inventario de esta tienda, que sí filtra por dueña, no lo mostraba.
      const run = (table: string) =>
        supabase.from(table).select('*').eq('is_active', true).eq('owner_store_id', currentStore.id).or(filter).limit(50);

      let res = await run(pricedTable());
      if (pricedFallback(res.error)) res = await run(pricedTable());
      if (seq !== searchSeq.current) return;

      const own = res.data || [];
      setSearchResults(own);

      // Además de lo propio: productos de la otra tienda que YA tienen unidades
      // acá (traídos y sin vender). Van al final y marcados, para que no se
      // confundan con un producto parecido de esta tienda. Es una consulta
      // aparte y su error se ignora: nunca se le pasa a pricedFallback, que
      // degradaría la caja entera a cobrar sin ofertas.
      if (!transfersOn) return;
      const stock = await foreignSellable(currentStore.id, val.trim().length <= 2);
      const ids = Object.keys(stock);
      if (ids.length === 0) return;
      const extra = await supabase
        .from(pricedTable())
        .select('*')
        .eq('is_active', true)
        .in('id', ids)
        .or(filter)
        .limit(50);
      if (seq !== searchSeq.current || extra.error || !extra.data?.length) return;
      setSearchResults([...own, ...extra.data.map(p => ({ ...p, _localStock: stock[p.id] ?? 0 }))]);
    } else {
      setSearchResults([]);
    }
  };

  // Agrega al carrito por código EXACTO. La usan el lector USB (Enter) y la
  // cámara. Devuelve el texto que el visor de la cámara muestra sobre el video.
  const addByBarcode = async (code: string): Promise<string> => {
    const barcode = code.trim();
    if (!currentStore) return '✗ No hay tienda activa';
    searchSeq.current++; // lo que venga de una búsqueda por nombre ya no aplica
    // Mismo filtro por tienda que la búsqueda por nombre (ver handleSearchChange).
    const { product: data } = await findProductByBarcode(supabase, barcode, currentStore.id);

    if (data) {
      // price = lo que se cobra (con oferta); base_price = el de lista, solo
      // para poder tacharlo en pantalla. `sale_items.unit_price` guarda price.
      addToCart({ id: data.id, name: data.name, price: priceOf(data), base_price: data.price, quantity: 1, talla: data.talla ?? null, color: data.color ?? null, parent_group_id: data.parent_group_id ?? null, owner_store_id: data.owner_store_id ?? null });
      setProductSearch('');
      setSearchResults([]);
      const variant = formatVariant(data.talla, data.color);
      return `✓ ${data.name}${variant ? ` (${variant})` : ''} · $${priceOf(data).toFixed(2)}`;
    }

    // No es de esta tienda. Antes de decir "no encontrado": ¿es de la otra?
    // Esta segunda consulta (sin filtro de tienda) solo se hace después de un
    // fallo, así que el escaneo normal no paga nada extra.
    if (transfersOn) {
      const { product: other } = await findProductByBarcode(supabase, barcode);
      if (other && isForeign(other.owner_store_id, currentStore.id)) {
        setProductSearch('');
        setSearchResults([]);
        // La etiqueta de la otra tienda en una pieza que llegó por Traslados:
        // se sumó a su producto de ACÁ (el gemelo). Si del producto de allá no
        // hay unidades acá, se vende el gemelo, que es propio.
        if (((await localStockOf(supabase, other.id, currentStore.id)) ?? 0) <= 0) {
          const twin = await fetchTwinHere(supabase, other.id, currentStore.id);
          if (twin) {
            addToCart({ id: twin.id, name: twin.name, price: priceOf(twin), base_price: twin.price, quantity: 1, talla: twin.talla ?? null, color: twin.color ?? null, parent_group_id: twin.parent_group_id ?? null, owner_store_id: twin.owner_store_id ?? null });
            const tv = formatVariant(twin.talla, twin.color);
            return `✓ ${twin.name}${tv ? ` (${tv})` : ''} · $${priceOf(twin).toFixed(2)} (etiqueta de ${storeNameOf(other.owner_store_id)})`;
          }
        }
        const variant = formatVariant(other.talla, other.color);
        const label = `${other.name}${variant ? ` (${variant})` : ''}`;
        const from = storeNameOf(other.owner_store_id);
        const price = `$${priceOf(other).toFixed(2)}`;
        // Si ya hay unidades acá entra directo; si no, addGuarded abre la
        // ventana para traerlo y espera a que el cajero decida.
        const outcome = await addGuarded({ id: other.id, name: other.name, price: priceOf(other), base_price: other.price, quantity: 1, talla: other.talla ?? null, color: other.color ?? null, parent_group_id: other.parent_group_id ?? null, owner_store_id: other.owner_store_id ?? null });
        if (outcome === 'cancelled') {
          showNotification(`No se agregó: ${label} es de ${from}`, 'error');
          return `✗ No agregado: ${label} es de ${from}`;
        }
        if (outcome === 'added') return `✓ ${label} (de ${from}) · ${price}`;
        return `✓ Traído de ${from} · ${label} · ${price}`;
      }
    }

    showNotification(`Producto no encontrado en ${currentStore.name}: ${barcode}`, 'error');
    setProductSearch('');
    return `✗ No encontrado en ${currentStore.name}: ${barcode}`;
  };

  const handleKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!productSearch.trim()) return;

      await addByBarcode(productSearch);

      setTimeout(() => {
        searchInputRef.current?.focus();
      }, 10);
    }
  };

  const handleAddFromSearch = async (product: any) => {
    setProductSearch('');
    setSearchResults([]);
    await addGuarded({ id: product.id, name: product.name, price: priceOf(product), base_price: product.price, quantity: 1, talla: product.talla ?? null, color: product.color ?? null, parent_group_id: product.parent_group_id ?? null, owner_store_id: product.owner_store_id ?? null });
    searchInputRef.current?.focus();
  };

  // --- Variantes hermanas (cambiar talla/color en el carrito) -------------
  // Fetch perezoso: solo cuando el cajero abre "cambiar", cacheado por grupo.
  const [openVariantSwitcherFor, setOpenVariantSwitcherFor] = useState<string | null>(null);
  const [siblingsByGroup, setSiblingsByGroup] = useState<Record<string, SiblingVariant[]>>({});
  const [loadingSiblings, setLoadingSiblings] = useState(false);

  const toggleVariantSwitcher = async (cartItem: import('@/store/usePOSStore').CartItem) => {
    const groupId = cartItem.parent_group_id;
    if (!groupId) return;
    if (openVariantSwitcherFor === cartItem.id) {
      setOpenVariantSwitcherFor(null);
      return;
    }
    setOpenVariantSwitcherFor(cartItem.id);
    if (!siblingsByGroup[groupId]) {
      setLoadingSiblings(true);
      // El stock NO se embebe en la vista de precios: PostgREST no siempre
      // resuelve la relación products -> store_stock a través de una vista, y
      // esto es la caja. Se piden los productos por un lado y su stock en la
      // tienda activa por el otro, y se arma la misma forma de antes.
      const storeFilter = currentStore?.id ?? '';
      let rows: SiblingVariant[] = [];
      let resolved = false;

      if (offersAvailable()) {
        const res = await supabase
          .from('v_products_priced')
          .select('id, name, price, talla, color, sku_barcode, parent_group_id, owner_store_id, effective_price, offer_id, offer_percent')
          .eq('parent_group_id', groupId)
          .eq('is_active', true)
          .order('talla')
          .order('color');
        if (!pricedFallback(res.error) && !res.error) {
          rows = (res.data ?? []) as unknown as SiblingVariant[];
          resolved = true;
        }
      }

      if (!resolved) {
        const res = await supabase
          .from('products')
          .select('id, name, price, talla, color, sku_barcode, parent_group_id, owner_store_id')
          .eq('parent_group_id', groupId)
          .eq('is_active', true)
          .order('talla')
          .order('color');
        rows = (res.data ?? []) as unknown as SiblingVariant[];
      }

      // `.in()` con lista vacía genera un filtro que PostgREST rechaza.
      const stockById: Record<string, number> = {};
      if (rows.length > 0) {
        const { data: stockRows } = await supabase
          .from('store_stock')
          .select('product_id, stock')
          .eq('store_id', storeFilter)
          .in('product_id', rows.map(r => r.id));
        for (const r of stockRows ?? []) stockById[r.product_id as string] = Number(r.stock) || 0;
      }

      const data = rows.map(r => ({ ...r, store_stock: [{ stock: stockById[r.id] ?? 0 }] }));

      setSiblingsByGroup(prev => ({ ...prev, [groupId]: data ?? [] }));
      setLoadingSiblings(false);
    }
  };

  const handleSwapVariant = async (cartItem: import('@/store/usePOSStore').CartItem, sibling: SiblingVariant) => {
    setOpenVariantSwitcherFor(null);
    if (sibling.id === cartItem.id) return;
    const next: CartItem = {
      id: sibling.id,
      name: sibling.name,
      price: priceOf(sibling),
      base_price: sibling.price,
      quantity: cartItem.quantity,
      talla: sibling.talla ?? null,
      color: sibling.color ?? null,
      parent_group_id: sibling.parent_group_id ?? null,
      owner_store_id: sibling.owner_store_id ?? null,
    };

    // Variante de un producto de la otra tienda: las hermanas también son de
    // allá y puede que esta talla no se haya traído. Primero el punto de
    // control; solo si la deja pasar se quita la que estaba (si el cajero
    // cancela, el carrito queda como estaba).
    if (transfersOn && currentStore && isForeign(next.owner_store_id, currentStore.id)) {
      const outcome = await addGuarded(next);
      if (outcome !== 'cancelled') removeFromCart(cartItem.id);
      searchInputRef.current?.focus();
      return;
    }

    removeFromCart(cartItem.id);
    addToCart(next);
  };

  const handleAddQuickProduct = () => {
    if (!quickName.trim() || !quickPrice || isNaN(Number(quickPrice)) || Number(quickPrice) <= 0) {
      showNotification('Ingresa un nombre y precio válido', 'error');
      return;
    }

    // Usamos un ID temporal que empiece con "quick-" para identificarlo
    // y evitar que el sistema intente descontarlo del inventario real.
    const tempId = `quick-${Date.now()}`;
    
    addToCart({
      id: tempId,
      name: `⚡ ${quickName.trim()}`,
      price: Number(quickPrice),
      quantity: 1
    });

    // Limpiamos y cerramos
    setQuickName('');
    setQuickPrice('');
    setShowQuickAdd(false);
  };

  const handleDecreaseQuantity = (item: any) => {
    if (item.quantity > 1) {
      addToCart({ ...item, quantity: -1 });
    } else {
      removeFromCart(item.id);
    }
  };

  const handleCheckout = async () => {
    if (cart.length === 0) return showNotification('El carrito está vacío', 'error');
    if (!paymentMethod && !fiadoMode) return showNotification('Debes seleccionar un método de pago', 'error');
    if (!currentStore) return showNotification('Error crítico: No hay tienda activa.', 'error');

    // Fiado: cliente obligatorio y un abono inicial menor al total.
    if (fiadoMode) {
      if (!fiadoAccess.allowed) return showNotification('No tienes permiso para fiar. Pídeselo al dueño.', 'error');
      if (docNumber.trim() === '') {
        setShowCustomer(true);
        return showNotification('Para fiar, agrega el cliente: cédula y nombre.', 'error');
      }
      if (customerName.trim() === '' && !customerLookupName) {
        setShowCustomer(true);
        return showNotification('Para fiar, escribe el nombre del cliente.', 'error');
      }
      if (!customerKnown && customerPhone.trim() === '') {
        setShowCustomer(true);
        return showNotification('Cliente nuevo: para fiar, escribe también su teléfono.', 'error');
      }
      if (totalUSD <= 0) return showNotification('No se puede fiar un total de $0.00', 'error');
      if (fiadoInitial !== '' && isNaN(Number(fiadoInitial))) return showNotification('El abono inicial debe ser un número', 'error');
      if (fiadoInitialNum < 0) return showNotification('El abono inicial no puede ser negativo', 'error');
      if (fiadoInitialNum > 0 && fiadoInitialNum >= totalUSD) {
        return showNotification('El abono inicial debe ser menor al total. Si paga todo, no es fiado: apaga «Fiado».', 'error');
      }
      if (fiadoInitialNum > 0) {
        if (!fiadoMethod) return showNotification('Elige cómo pagó el abono inicial', 'error');
        if (fiadoSplit) {
          if (!fiadoMethod2) return showNotification('Elige el segundo método del abono', 'error');
          if (fiadoMethod2 === fiadoMethod) return showNotification('Los dos métodos del abono deben ser distintos', 'error');
          if (fiadoAmount1Num <= 0 || fiadoAmount2Num <= 0) {
            return showNotification(`El monto del método 1 del abono debe ser mayor a $0 y menor a $${fiadoInitialNum.toFixed(2)}`, 'error');
          }
        }
      }
    }

    // Validación del pago dividido
    if (splitPayment) {
      if (baseTotalUSD <= 0) return showNotification('No se puede dividir un total de $0.00', 'error');
      if (!paymentMethod2) return showNotification('Selecciona el segundo método de pago', 'error');
      if (paymentMethod2 === paymentMethod) return showNotification('Los dos métodos de pago deben ser distintos', 'error');
      if (incompatibles(paymentMethod, paymentMethod2)) return showNotification('Una venta va por Cashea o por Crediagro, no por las dos', 'error');
      if (splitAmount1Num <= 0 || splitAmount1Num >= baseTotalUSD) {
        return showNotification('El monto del método 1 debe ser mayor a $0 y menor al total', 'error');
      }
    }

    // Validación de la inicial de Cashea o Crediagro (vacía o 0 siempre es válida)
    if (casheaInvolved) {
      if (casheaInitial !== '' && isNaN(Number(casheaInitial))) {
        return showNotification(`La inicial de ${financieraLabel} debe ser un número`, 'error');
      }
      if (casheaInitialNum < 0) {
        return showNotification(`La inicial de ${financieraLabel} no puede ser negativa`, 'error');
      }
      if (casheaInitialNum > 0 && casheaInitialNum >= casheaLegAmount) {
        return showNotification(`La inicial de ${financieraLabel} debe ser menor al monto que va por ${financieraLabel} ($${casheaLegAmount.toFixed(2)})`, 'error');
      }
      // Cómo se pagó la inicial: obligatorio si hay inicial (pedido del dueño).
      if (casheaInitialRounded > 0) {
        if (!casheaInitialMethod) {
          return showNotification(`Elige cómo pagó la inicial de ${financieraLabel}`, 'error');
        }
        if (casheaInitialSplit) {
          if (!casheaInitialMethod2) {
            return showNotification(`Elige el segundo método de la inicial de ${financieraLabel}`, 'error');
          }
          if (casheaInitialMethod2 === casheaInitialMethod) {
            return showNotification('Los dos métodos de la inicial deben ser distintos', 'error');
          }
          if (casheaInitialAmount1Num <= 0 || casheaInitialAmount2Num <= 0) {
            return showNotification(`El monto del método 1 de la inicial debe ser mayor a $0 y menor a $${casheaInitialRounded.toFixed(2)}`, 'error');
          }
        }
      }
    }

    setIsLoading(true);

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('No hay sesión activa');

      let finalCustomerId = null;
      const cleanDocNumber = docNumber.trim();
      const cleanPhone = customerPhone.trim();
      const cleanName = customerName.trim();
      
      const fullDocumentId = cleanDocNumber !== '' ? `${docType}${cleanDocNumber}` : null;

      // ==========================================
      // AISLAMIENTO DE CLIENTES
      // ==========================================
      if (fullDocumentId || cleanPhone !== '' || cleanName !== '') {
        if (!fullDocumentId) {
           setShowCustomer(true);
           throw new Error('Debes ingresar el número de cédula para poder asociar al cliente.');
        }

        const { data: existingCustomer, error: searchError } = await supabase
          .from('customers')
          .select('*')
          .eq('document_id', fullDocumentId)
          .eq('store_id', currentStore.id)
          .maybeSingle();

        if (searchError) throw new Error('Error al buscar el cliente en esta sucursal.');

        if (existingCustomer) {
          finalCustomerId = existingCustomer.document_id;
          const updates: any = {};
          if (cleanName !== '' && existingCustomer.full_name !== cleanName) updates.full_name = cleanName;
          if (cleanPhone !== '' && existingCustomer.phone !== cleanPhone) updates.phone = cleanPhone;
          // El consentimiento solo se puede OTORGAR desde la caja. Una baja
          // pedida por el cliente ("Cancelar promociones") jamás se revierte
          // acá: quitar el tilde no lo re-suscribe ni lo da de baja.
          if (waOptIn && !waOptedOut && existingCustomer.wa_marketing_opt_in !== true) {
            updates.wa_marketing_opt_in = true;
          }

          if (Object.keys(updates).length > 0) {
            const { error: updateError } = await supabase
              .from('customers')
              .update(updates)
              .eq('document_id', finalCustomerId)
              .eq('store_id', currentStore.id);
              
            if (updateError) {
                if (updateError.code === '23505') {
                  setShowCustomer(true);
                  throw new Error('Este número de teléfono ya está asociado a otro cliente.');
                }
                throw updateError;
            }
          }
        } 
        else {
          finalCustomerId = fullDocumentId;
          const { error: insertError } = await supabase.from('customers').insert({
            document_id: finalCustomerId,
            store_id: currentStore.id,
            full_name: cleanName !== '' ? cleanName : `Cliente ${finalCustomerId}`,
            phone: cleanPhone !== '' ? cleanPhone : null,
            total_spent: 0,
            reward_points: 0,
            wa_marketing_opt_in: waOptIn
          });

          if (insertError) {
             if (insertError.code === '23505') throw new Error('Ya existe un cliente con esta cédula en esta tienda.');
             throw new Error('Error al crear el cliente: ' + insertError.message);
          }
        }
      }

      // ==========================================
      // CANJE DE PUNTOS (resta atómica ANTES de crear la venta)
      // Funciona como compuerta de elegibilidad: si falla (saldo insuficiente
      // o carrera perdida), abortamos el checkout sin crear la venta.
      // ==========================================
      if (activeRedeemBlocks > 0) {
        if (!finalCustomerId) {
          throw new Error('Para canjear puntos debes asociar un cliente con su cédula.');
        }
        const { error: redeemError } = await supabase.rpc('redeem_points_global', {
          p_document_id: finalCustomerId,
          p_points: activeRedeemBlocks * loyaltyCfg.points_per_block,
        });
        if (redeemError) {
          throw new Error('El saldo de puntos cambió o es insuficiente. Refresca el cliente e intenta de nuevo.');
        }
      }

      // ==========================================
      // REGISTRO DE VENTA
      // ==========================================
      const initialSaved = casheaInvolved ? casheaInitialRounded : 0;
      const initialSplitSaved = initialSaved > 0 && casheaInitialSplit;
      const saleRow: Record<string, unknown> = {
        store_id: currentStore.id,
        cashier_id: user.id,
        customer_id: finalCustomerId,
        total_amount: totalUSD,
        bcv_rate: bcvRate,
        // Fiado: la referencia del abono inicial va con el abono, no con la venta.
        payment_method: fiadoMode ? 'fiado' : paymentMethod,
        payment_ref: fiadoMode || paymentRef.trim() === '' ? null : paymentRef.trim(),
        payment_method_2: splitPayment ? paymentMethod2 : null,
        payment_amount_1: splitPayment ? splitAmount1Final : null,
        payment_amount_2: splitPayment ? splitAmount2Num : null,
        redemption_discount_usd: redemptionDiscount,
        redemption_points: pointsToConsume,
        punto_de_venta_surcharge_usd: pdvSurchargeAmount,
        // Inicial pagada en tienda para Cashea o Crediagro (db/cashea_initial.sql). 0 si no aplica.
        cashea_initial_usd: initialSaved,
        // Cómo se pagó la inicial (db/cashea_initial_method.sql). NULL si no hubo inicial.
        cashea_initial_method: initialSaved > 0 ? casheaInitialMethod : null,
        cashea_initial_method_2: initialSplitSaved ? casheaInitialMethod2 : null,
        cashea_initial_amount_2: initialSplitSaved ? casheaInitialAmount2Num : null,
      };

      // Si falta alguna migración, PostgREST rechaza ANTES de escribir (no hay
      // doble insert): se reintenta sin esas columnas y la venta se registra
      // igual. Una venta NUNCA se bloquea por esto; solo se pierde ese dato.
      const without = (row: Record<string, unknown>, keys: readonly string[]) =>
        Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)));
      let row = saleRow;
      let saleInsert = await supabase.from('sales').insert(row).select().single();
      if (saleInsert.error && isMissingInitialMethodColumn(saleInsert.error)) {
        console.warn(
          '[POS] faltan las columnas del método de la inicial (aplicar db/cashea_initial_method.sql). Venta registrada sin el método:',
          row.cashea_initial_method, row.cashea_initial_method_2, row.cashea_initial_amount_2,
        );
        row = without(row, CASHEA_INITIAL_METHOD_KEYS);
        saleInsert = await supabase.from('sales').insert(row).select().single();
      }
      if (saleInsert.error && isMissingColumnError(saleInsert.error, 'cashea_initial_usd')) {
        // Migración db/cashea_initial.sql todavía no aplicada: la inicial de
        // Cashea de ESTA venta se pierde.
        console.warn(
          '[POS] sales.cashea_initial_usd no existe aún (aplicar db/cashea_initial.sql). Venta registrada sin inicial de Cashea:',
          row.cashea_initial_usd,
        );
        row = without(row, ['cashea_initial_usd', ...CASHEA_INITIAL_METHOD_KEYS]);
        saleInsert = await supabase.from('sales').insert(row).select().single();
      }
      const { data: saleData, error: saleError } = saleInsert;

      if (saleError) {
        if (fiadoMode) throw new Error(fiadoErrorMessage(saleError));
        throw saleError;
      }

      // ⚡ NUEVO: Preparamos los items evaluando si son rápidos o normales
      const itemsToInsert = cart.map(item => {
        const isQuickProduct = item.id.startsWith('quick-');
        
        return {
          sale_id: saleData.id,
          // Si es rápido mandamos null en product_id, de lo contrario su id real
          product_id: isQuickProduct ? null : item.id,
          // Si es rápido guardamos su nombre, de lo contrario null
          custom_name: isQuickProduct ? item.name : null, 
          quantity: item.quantity,
          unit_price: item.price,
          subtotal: item.price * item.quantity 
        };
      });

      const { error: itemsError } = await supabase.from('sale_items').insert(itemsToInsert);
      if (itemsError) throw itemsError;

      // ==========================================
      // DESCUENTO DE INVENTARIO AISLADO
      // ==========================================
      for (const item of cart) {
        // ⚡ NUEVO: Saltamos el chequeo de inventario si es un producto rápido
        if (item.id.startsWith('quick-')) continue;

        const { data: stockData } = await supabase
          .from('store_stock')
          .select('stock') 
          .eq('product_id', item.id)
          .eq('store_id', currentStore.id)
          .maybeSingle();

        if (stockData) {
          // Sin tope en 0: si se vende más de lo que hay, el stock queda NEGATIVO
          // (p.ej. de 0 a -1) para reflejar la sobreventa en esa tienda.
          const newStock = stockData.stock - item.quantity;
          await supabase
            .from('store_stock')
            .update({ stock: newStock })
            .eq('product_id', item.id)
            .eq('store_id', currentStore.id);
        } else {
          await supabase
            .from('store_stock')
            .insert({
              product_id: item.id,
              store_id: currentStore.id,
              stock: -item.quantity
            });
        }
      }

      // ==========================================
      // FIADO: abono inicial. La venta ya quedó debiendo el total; si el abono
      // fallara, la deuda no se pierde (sigue completa) y se avisa para
      // registrarlo en Cuentas por cobrar.
      // ==========================================
      let fiadoInitialError: string | null = null;
      if (fiadoMode && finalCustomerId && fiadoInitialNum > 0) {
        try {
          await registrarAbono(supabase, {
            storeId: currentStore.id,
            customerId: finalCustomerId,
            amount: fiadoSplit ? fiadoAmount1Num : fiadoInitialNum,
            method: fiadoMethod as FiadoMethod,
            method2: fiadoSplit ? fiadoMethod2 : null,
            amount2: fiadoSplit ? fiadoAmount2Num : null,
            ref: paymentRef,
            bcvRate,
            saleId: saleData.id,
          });
        } catch (e) {
          fiadoInitialError = e instanceof Error ? e.message : 'error desconocido';
        }
      }

      // Al fiar no se suman puntos: se suman (o no, según la tienda) cuando
      // termina de pagar. El gasto del cliente sí cuenta desde hoy.
      if (fiadoMode && finalCustomerId) {
        const { data: custData } = await supabase
          .from('customers')
          .select('total_spent')
          .eq('document_id', finalCustomerId)
          .eq('store_id', currentStore.id)
          .single();
        await supabase
          .from('customers')
          .update({ total_spent: (custData?.total_spent || 0) + totalUSD })
          .eq('document_id', finalCustomerId)
          .eq('store_id', currentStore.id);
      }

      // ==========================================
      // PUNTOS Y GASTO DEL CLIENTE (Aplica automático a productos rápidos)
      // ==========================================
      if (finalCustomerId && !fiadoMode) {
         // ⚡ NOTA: totalUSD ya incluye el precio de los productos rápidos
         // Regla de acumulación: 1 punto por cada $1 gastado (los centavos no suman).
         const pointsEarned = Math.floor(totalUSD);

         const { data: custData } = await supabase
           .from('customers')
           .select('total_spent, reward_points')
           .eq('document_id', finalCustomerId)
           .eq('store_id', currentStore.id)
           .single();
           
         const previousSpent = custData?.total_spent || 0;
         const previousPoints = custData?.reward_points || 0;

         await supabase
           .from('customers')
           .update({
             total_spent: previousSpent + totalUSD,
             reward_points: previousPoints + pointsEarned
           })
           .eq('document_id', finalCustomerId)
           .eq('store_id', currentStore.id);

         // WhatsApp de agradecimiento vía n8n (fire-and-forget, sin await:
         // la venta cierra igual aunque n8n o Meta estén caídos).
         notifySaleWhatsApp({
           saleId: saleData.id,
           documentId: finalCustomerId,
           pointsEarned,
         }).catch(() => {});
      }

      if (fiadoMode) {
        const who = cleanName || customerLookupName || finalCustomerId;
        if (fiadoInitialError) {
          showNotification(`Fiado guardado: ${who} debe $${totalUSD.toFixed(2)}. El abono inicial NO se registró (${fiadoInitialError}). Regístralo en Cuentas por cobrar.`, 'error');
        } else {
          showNotification(`Fiado guardado: ${who} debe $${fiadoOwes.toFixed(2)}`, 'success');
        }
      } else {
        showNotification('¡Venta registrada con éxito!', 'success');
      }
      clearCart();
      setDocNumber('');
      setCustomerName('');
      setCustomerPhone('');
      setPaymentRef('');
      setPaymentMethod(null);
      setPdvSurchargeEnabled(false);
      setSplitPayment(false);
      setPaymentMethod2(null);
      setSplitAmount1('');
      resetCasheaInitial();
      setDiscountType('none');
      setDiscountValue('');
      setRedeemBlocks(0);
      setCustomerPoints(null);
      setCustomerLookupName(null);
      setWaOptIn(false);
      setWaOptedOut(false);
      setShowCustomer(false);
      resetFiado();
      setDebtLookup(null);
      redeemTouchedRef.current = false;

      setTimeout(() => {
        searchInputRef.current?.focus();
      }, 100);

    } catch (error: any) {
      showNotification(error.message, 'error');
    } finally {
      setIsLoading(false);
    }
  };

  // Bloqueo de UI si el StoreGuard no ha definido la tienda aún
  if (!currentStore) {
    return (
      <div className="h-full flex items-center justify-center font-sans text-slate-500">
        Iniciando entorno del cajero...
      </div>
    );
  }

  // Lo que se ve en la línea del cliente con los datos plegados, para que no
  // quede escondido que la venta ya lleva un cliente (o datos a medio poner).
  const customerParts = [
    customerName.trim() || customerLookupName,
    docNumber.trim() ? `${docType}${docNumber.trim()}` : null,
    customerPhone.trim() || null,
    customerPoints !== null ? `${customerPoints} pts` : null,
  ].filter(Boolean) as string[];
  const hasCustomer = docNumber.trim() !== '' || customerName.trim() !== '' || customerPhone.trim() !== '';
  const customerClosedWithData = hasCustomer && !showCustomer;

  // Enter en un dato del cliente: pliega la línea y vuelve al buscador.
  const closeCustomerOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    setShowCustomer(false);
    searchInputRef.current?.focus();
  };

  // Panel de cobro con «Fiado» encendido: abono inicial (opcional), cómo lo
  // pagó, lo recibido hoy y lo que queda a deber.
  const renderFiadoPanel = () => (
    <div className="bg-white rounded-xl shadow-sm border-2 border-[#0f5c5c] p-4 flex flex-col gap-3 shrink-0">
      <div>
        <h3 className="text-lg md:text-xl font-bold text-slate-800">🧾 Fiado</h3>
        <p className="text-sm text-slate-500">El cliente se lleva todo y paga después en Cuentas por cobrar.</p>
      </div>

      {customerDebt !== null && (
        <p className="text-sm font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          🔔 {customerName.trim() || customerLookupName || 'Este cliente'} ya debe ${customerDebt.toFixed(2)}
        </p>
      )}

      <div>
        <label className="block text-sm font-semibold text-slate-700 mb-1">
          Abono inicial <span className="font-normal text-slate-400">(opcional)</span>
        </label>
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500">$</span>
          <input
            type="number"
            min="0"
            step="0.01"
            value={fiadoInitial}
            onChange={(e) => setFiadoInitial(e.target.value)}
            onFocus={(e) => e.target.select()}
            placeholder="0.00"
            className={`w-full pl-7 pr-3 py-2.5 border rounded-lg bg-white text-slate-800 text-lg outline-none focus:ring-2 transition ${fiadoInitialInvalid ? 'border-red-400 focus:ring-red-400' : 'border-slate-300 focus:ring-teal-600'}`}
          />
        </div>
        {fiadoInitialInvalid && fiadoInitialNum > 0 && (
          <p className="text-sm text-red-500 mt-1">Debe ser menor al total (${totalUSD.toFixed(2)}).</p>
        )}
      </div>

      {fiadoInitialNum > 0 && !fiadoInitialInvalid && (
        <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-slate-700">
              ¿Cómo pagó el abono? <span className="text-red-500">*</span>
            </span>
            <button
              type="button"
              onClick={() => { setFiadoSplit((v) => !v); setFiadoMethod2(null); setFiadoAmount1(''); }}
              className={`text-xs font-bold px-2.5 py-1 rounded-lg border transition whitespace-nowrap ${
                fiadoSplit ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]' : 'bg-white text-teal-700 border-teal-200 hover:bg-teal-50'
              }`}
            >
              {fiadoSplit ? '✕ Un solo método' : '➗ Dividir abono'}
            </button>
          </div>
          {!fiadoSplit ? (
            <div className="grid grid-cols-2 gap-2">
              {FIADO_METHODS.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  onClick={() => setFiadoMethod(o.id)}
                  className={`py-2 rounded-lg border flex items-center justify-center gap-2 transition ${fiadoMethod === o.id ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]' : 'bg-white text-slate-600 border-slate-200 hover:border-teal-600'}`}
                >
                  <span className="text-lg">{o.icon}</span>
                  <span className="text-sm font-medium text-center">{o.label}</span>
                </button>
              ))}
            </div>
          ) : (
            <>
              <div className="flex gap-2">
                <select
                  value={fiadoMethod ?? ''}
                  onChange={(e) => {
                    const val = e.target.value as FiadoMethod;
                    setFiadoMethod(val);
                    if (fiadoMethod2 === val) setFiadoMethod2(null);
                  }}
                  className={methodSelectClass}
                >
                  <option value="" disabled>Método 1...</option>
                  {FIADO_METHODS.map((o) => (
                    <option key={o.id} value={o.id}>{o.icon} {o.label}</option>
                  ))}
                </select>
                <div className="relative w-28 shrink-0">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500">$</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={fiadoAmount1}
                    onChange={(e) => setFiadoAmount1(e.target.value)}
                    onFocus={(e) => e.target.select()}
                    placeholder="0.00"
                    className={`w-full pl-7 pr-2 py-2.5 border rounded-lg bg-white text-slate-800 text-base outline-none focus:ring-2 transition ${fiadoSplitInvalid ? 'border-red-400 focus:ring-red-400' : 'border-slate-300 focus:ring-teal-600'}`}
                  />
                </div>
              </div>
              <div className="flex gap-2 items-center">
                <select
                  value={fiadoMethod2 ?? ''}
                  onChange={(e) => setFiadoMethod2(e.target.value as FiadoMethod)}
                  className={methodSelectClass}
                >
                  <option value="" disabled>Método 2...</option>
                  {FIADO_METHODS.filter((o) => o.id !== fiadoMethod).map((o) => (
                    <option key={o.id} value={o.id}>{o.icon} {o.label}</option>
                  ))}
                </select>
                <span className="w-28 shrink-0 text-right text-base font-semibold text-slate-700">${fiadoAmount2Num.toFixed(2)}</span>
              </div>
            </>
          )}
          <input
            type="text"
            value={paymentRef}
            onChange={(e) => setPaymentRef(e.target.value)}
            placeholder="Referencia del abono (opcional)"
            className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 text-base focus:outline-none focus:ring-2 focus:ring-teal-600 transition"
          />
        </div>
      )}

      <div className="space-y-1.5">
        <div className="flex justify-between items-center bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
          <span className="text-sm font-semibold text-emerald-800">Recibido hoy</span>
          <span className="text-lg font-bold text-emerald-700">${fiadoReceived.toFixed(2)}</span>
        </div>
        <div className="flex justify-between items-center bg-amber-50 border-2 border-amber-300 rounded-lg px-3 py-2">
          <span className="text-sm font-semibold text-amber-900">Queda a deber</span>
          <span className="text-2xl font-extrabold text-amber-700">${fiadoOwes.toFixed(2)}</span>
        </div>
      </div>

      <p className="text-xs text-center text-slate-500 border border-dashed border-slate-300 rounded-lg py-1.5">
        Sin ✪ puntos y sin Cashea mientras sea fiado
      </p>

      <button
        onClick={handleCheckout}
        disabled={isLoading || cart.length === 0}
        className="w-full bg-[#0f5c5c] hover:bg-[#0a4545] disabled:bg-slate-300 disabled:cursor-not-allowed text-white font-bold py-4 px-4 rounded-xl transition flex items-center justify-center gap-2 text-2xl shadow-md shrink-0"
      >
        {isLoading ? 'Procesando...' : '🧾 Finalizar venta'}
      </button>
    </div>
  );

  // Botones − cantidad + de una fila del carrito. En la PC van en la columna
  // Cant.; en el teléfono, debajo del nombre.
  const renderQtyControls = (item: CartItem) => (
    <div className="flex items-center justify-center gap-1.5 md:gap-3">
      <button
        onClick={() => handleDecreaseQuantity(item)}
        className="w-9 h-9 md:w-10 md:h-10 flex items-center justify-center rounded-full bg-slate-100 text-slate-600 hover:bg-red-100 hover:text-red-600 transition font-bold text-xl shrink-0"
      >
        −
      </button>
      <span className="w-7 md:w-8 text-center text-lg md:text-xl font-bold text-slate-800">{item.quantity}</span>
      <button
        onClick={async () => {
          // Si hubo que abrir la ventana de "traer", el foco
          // se perdió: vuelve al buscador para seguir escaneando.
          const outcome = await addGuarded({ ...item, quantity: 1 });
          if (outcome !== 'added') searchInputRef.current?.focus();
        }}
        className="w-9 h-9 md:w-10 md:h-10 flex items-center justify-center rounded-full bg-slate-100 text-slate-600 hover:bg-teal-100 hover:text-teal-700 transition font-bold text-xl shrink-0"
      >
        +
      </button>
    </div>
  );

  return (
    // En el teléfono el margen de 2rem del layout se come la pantalla: acá se
    // deja en 1rem (desde md vuelve a ser el de siempre).
    <div className="relative font-sans h-auto -mx-4 -mt-4 md:mx-0 md:mt-0 lg:h-[calc(100vh-4rem)] lg:flex lg:flex-col lg:overflow-hidden">

      {/* Notificación de ÉXITO: cartel centrado con botón OK; se cierra solo
          en 1.5 s o al tocar OK / el fondo. */}
      {notification && notification.type === 'success' && (
        <div
          onClick={dismissNotification}
          className="fixed inset-0 z-[100] flex items-center justify-center bg-emerald-900/40 backdrop-blur-sm animate-fade-in-down p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-[2rem] shadow-2xl px-8 sm:px-14 py-10 sm:py-12 text-center max-w-lg w-full"
          >
            <svg viewBox="0 0 180 120" className="w-48 sm:w-56 h-auto mx-auto mb-6" aria-hidden="true">
              <g stroke="#6ee7b7" strokeWidth="5" strokeLinecap="round">
                <line x1="51.9" y1="42.3" x2="39.3" y2="36.3" />
                <line x1="48" y1="60" x2="34" y2="60" />
                <line x1="51.9" y1="77.8" x2="39.3" y2="83.7" />
                <line x1="128.1" y1="42.3" x2="140.7" y2="36.3" />
                <line x1="132" y1="60" x2="146" y2="60" />
                <line x1="128.1" y1="77.8" x2="140.7" y2="83.7" />
              </g>
              <circle cx="90" cy="60" r="34" fill="#d1fae5" />
              <path
                d="M74 61 L85 72 L107 47"
                fill="none"
                stroke="#059669"
                strokeWidth="8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>

            <p className="text-3xl sm:text-4xl font-extrabold text-emerald-800 leading-tight">
              {notification.message}
            </p>
            <p className="mt-3 text-base sm:text-lg text-slate-500">
              La transacción se completó correctamente.
            </p>

            <button
              onClick={dismissNotification}
              className="mt-8 w-full sm:w-64 bg-emerald-600 hover:bg-emerald-700 text-white text-xl font-bold py-3 rounded-xl shadow-md transition-colors"
            >
              OK
            </button>
          </div>
        </div>
      )}

      {/* Notificación de ERROR: toast en la esquina */}
      {notification && notification.type === 'error' && (
        <div className="fixed top-4 left-4 right-4 md:top-6 md:left-auto md:right-6 z-[100] animate-fade-in-down">
          <div className="flex items-center gap-3 px-6 py-4 rounded-xl shadow-lg border bg-red-50 border-red-200 text-red-800">
            <span className="text-2xl">⚠️</span>
            <p className="font-medium">{notification.message}</p>
          </div>
        </div>
      )}

      {/* Indicador de Tienda Activa en el POS */}
      <div className="mb-2 flex items-center justify-between gap-3 shrink-0">
        <div>
          <h1 className="text-xl md:text-2xl font-bold text-slate-800">Terminal de Venta</h1>
          <p className="text-sm text-slate-500">Operando en: <strong className="text-teal-700">{currentStore.name}</strong></p>
        </div>
        <div className="flex items-center gap-2">
          {/* Fiado: solo el dueño y quien tenga el permiso en Usuarios. */}
          {fiadoAccess.allowed && (
            <button
              type="button"
              onClick={toggleFiado}
              aria-pressed={fiadoMode}
              className={`px-3 md:px-4 py-2 rounded-lg font-bold border-2 transition whitespace-nowrap flex items-center gap-2 ${
                fiadoMode
                  ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]'
                  : 'bg-white text-[#0f5c5c] border-teal-300 hover:bg-teal-50'
              }`}
            >
              <span className={`w-4 h-4 rounded border-2 flex items-center justify-center text-[11px] leading-none ${fiadoMode ? 'bg-white text-[#0f5c5c] border-white' : 'border-[#0f5c5c]'}`}>
                {fiadoMode ? '✓' : ''}
              </span>
              Fiado
            </button>
          )}
          {/* Los cambios se hacen en la PC: en el teléfono no se muestra. */}
          <button
            type="button"
            onClick={() => setShowExchange(true)}
            className="hidden md:block px-4 py-2 rounded-lg font-bold border-2 bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100 transition whitespace-nowrap"
          >
            🔁 Cambio de producto
          </button>
        </div>
      </div>

      <ExchangeModal
        isOpen={showExchange}
        onClose={() => setShowExchange(false)}
        initialSaleId={null}
      />

      {/* Producto de la otra tienda: traerlo y agregarlo a la venta. Queda por
          encima del visor de la cámara y anula el teclado mientras está abierta
          (el lector de códigos no puede confirmarla por accidente). */}
      <TransferModal
        isOpen={!!transferAsk}
        onClose={closeTransferAsk}
        onDone={(result) => { transferDoneRef.current = result; }}
        product={transferAsk?.product ?? null}
        stores={allStores}
        fromStoreId={transferAsk?.fromStoreId ?? null}
        toStoreId={currentStore.id}
        source="pos"
        title={`Este producto es de ${storeNameOf(transferAsk?.fromStoreId)}`}
        confirmLabel="Traer y agregar a la venta"
        minQuantity={transferAsk?.quantity}
        fixedNote="Para una venta en caja"
        scannerSafe
      />

      <CameraScanner
        isOpen={cameraOpen}
        onClose={() => setCameraOpen(false)}
        onScan={addByBarcode}
        continuous
        title="Escanear para vender"
      />

      <div className="flex flex-col lg:flex-row gap-4 pb-6 lg:pb-0 lg:flex-1 lg:min-h-0">
        
        {/* Columna Izquierda: Búsqueda y Carrito */}
        <div className="flex-1 bg-white rounded-xl shadow-sm border border-slate-200 flex flex-col overflow-hidden md:min-h-[600px] lg:min-h-0">
          <div className="p-3 md:p-4 border-b border-slate-200 space-y-3 md:space-y-4 bg-slate-50 shrink-0">
            <div ref={customerBoxRef}>
              {/* Una sola línea: «Agregar cliente» plegada; al tocarla se abren
                  los datos de siempre; con datos puestos muestra el cliente y
                  «Cambiar». */}
              <button
                type="button"
                onClick={() => setShowCustomer(v => !v)}
                aria-expanded={showCustomer}
                aria-controls="pos-customer-fields"
                className={`w-full flex items-center justify-between gap-3 px-3 py-2 rounded-lg border bg-white text-left hover:bg-slate-50 transition ${hasCustomer || showCustomer ? 'border-teal-500' : 'border-slate-300'}`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <span className="text-xl shrink-0">👤</span>
                  {customerClosedWithData ? (
                    <span className="min-w-0">
                      <span className="block text-xs text-slate-500 leading-tight">Cliente</span>
                      <span className="block text-base truncate">
                        <span className="font-semibold text-slate-800">{customerParts[0]}</span>
                        {customerParts.length > 1 && (
                          <span className="text-slate-400"> · {customerParts.slice(1).join(' · ')}</span>
                        )}
                      </span>
                    </span>
                  ) : (
                    <span className="block text-base font-semibold text-slate-700">
                      {showCustomer ? 'Datos del cliente' : 'Agregar cliente'}{' '}
                      <span className="font-normal text-slate-400">(opcional)</span>
                    </span>
                  )}
                </span>
                {customerClosedWithData ? (
                  <span className="text-sm font-bold text-teal-700 shrink-0">Cambiar</span>
                ) : (
                  <span className={`text-slate-400 text-sm shrink-0 transition-transform ${showCustomer ? 'rotate-180' : ''}`}>▼</span>
                )}
              </button>

              <div id="pos-customer-fields" className={showCustomer ? 'mt-3' : 'hidden'}>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
                  <div className="flex">
                    <select
                      value={docType}
                      onChange={(e) => setDocType(e.target.value)}
                      className="bg-slate-100 border border-slate-300 border-r-0 rounded-l-lg px-2 text-slate-700 text-lg outline-none focus:ring-2 focus:ring-teal-600 transition font-medium"
                    >
                      <option value="V-">V-</option>
                      <option value="J-">J-</option>
                      <option value="E-">E-</option>
                      <option value="G-">G-</option>
                    </select>
                    <input
                      ref={docInputRef}
                      type="text"
                      value={docNumber}
                      onChange={(e) => setDocNumber(e.target.value)}
                      onKeyDown={closeCustomerOnEnter}
                      placeholder="Número de Identificación..."
                      className="w-full pl-3 pr-4 py-2.5 border border-slate-300 rounded-r-lg bg-white text-slate-800 text-lg focus:outline-none focus:ring-2 focus:ring-teal-600 transition"
                    />
                  </div>

                  <div>
                    <input
                      type="text"
                      value={customerPhone}
                      onChange={(e) => setCustomerPhone(e.target.value)}
                      onKeyDown={closeCustomerOnEnter}
                      placeholder="📱 Teléfono (Ej: 04141234567)"
                      className="w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 text-lg focus:outline-none focus:ring-2 focus:ring-teal-600 transition"
                    />
                  </div>
                </div>

                <div>
                  <input
                    type="text"
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    onKeyDown={closeCustomerOnEnter}
                    placeholder="👤 Nombre Completo..."
                    className="w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 text-lg focus:outline-none focus:ring-2 focus:ring-teal-600 transition"
                  />
                </div>

                {/* Consentimiento WhatsApp: obligatorio para poder enviarle el
                    mensaje de puntos (la plantilla es de categoría MARKETING). */}
                <div className="mt-3">
                  {waOptedOut ? (
                    <p className="text-base text-slate-500 bg-slate-100 border border-slate-200 rounded-lg px-3 py-2.5">
                      🔕 Este cliente pidió no recibir promociones. No se le enviará WhatsApp.
                    </p>
                  ) : (
                    <label className="flex items-start gap-3 cursor-pointer bg-white border border-slate-300 rounded-lg px-3 py-2.5 hover:bg-slate-50 transition">
                      <input
                        type="checkbox"
                        checked={waOptIn}
                        onChange={(e) => setWaOptIn(e.target.checked)}
                        className="mt-1 w-5 h-5 accent-teal-600 shrink-0"
                      />
                      <span className="text-base text-slate-700 leading-snug">
                        El cliente <strong>acepta recibir</strong> sus puntos y promociones por WhatsApp
                        <span className="block text-sm text-slate-400">
                          Preguntale antes de marcar. Sin esto no se le envía ningún mensaje.
                        </span>
                      </span>
                    </label>
                  )}
                </div>
              </div>
            </div>

            {/* SECCIÓN DE BÚSQUEDA Y PRODUCTO RÁPIDO */}
            <div className="relative">
              <div className="flex gap-2">
                <input
                  ref={searchInputRef}
                  type="text"
                  value={productSearch}
                  onChange={handleSearchChange}
                  onKeyDown={handleKeyDown}
                  autoFocus
                  placeholder="🛒 Busca por nombre o escanea código de barras..."
                  className="flex-1 min-w-0 w-full pl-4 pr-4 py-3 border-2 border-slate-300 rounded-lg bg-white text-slate-800 text-base md:text-lg focus:outline-none focus:border-teal-600 focus:ring-1 focus:ring-teal-600 transition font-medium"
                />
                {/* Escanear con la cámara: solo en tablet. En el teléfono se
                    oculta (se escanea en la PC, con el lector) y deja el ancho
                    al buscador. */}
                <div className="hidden md:flex lg:hidden">
                  <ScanButton onClick={() => setCameraOpen(true)} className="px-4" />
                </div>
                <button
                  onClick={() => setShowQuickAdd(!showQuickAdd)}
                  className={`px-3 md:px-4 py-2 rounded-lg font-bold transition flex items-center gap-2 border-2 whitespace-nowrap ${
                    showQuickAdd
                      ? 'bg-slate-200 text-slate-700 border-slate-300'
                      : 'bg-teal-50 text-teal-700 border-teal-200 hover:bg-teal-100'
                  }`}
                >
                  {showQuickAdd ? '✕ Cerrar' : (
                    <>
                      <span className="md:hidden">⚡ Rápido</span>
                      <span className="hidden md:inline">Producto Rápido</span>
                    </>
                  )}
                </button>
              </div>
              {searchResults.length > 0 && (
                <ul className="absolute z-10 w-full bg-white border border-slate-200 shadow-xl rounded-lg mt-1 max-h-60 overflow-y-auto">
                  {searchResults.map(p => (
                    <li 
                      key={p.id} 
                      onClick={() => handleAddFromSearch(p)}
                      className="p-3 hover:bg-teal-50 cursor-pointer border-b border-slate-100 flex justify-between items-center transition"
                    >
                      <div>
                        <p className="text-lg font-semibold text-slate-800">{p.name}</p>
                        {formatVariant(p.talla, p.color) && (
                          <p className="text-sm text-slate-500">{formatVariant(p.talla, p.color)}</p>
                        )}
                        <p className="text-sm text-slate-500">SKU: {p.sku_barcode}</p>
                        {p._localStock != null && (
                          <p className="text-xs font-semibold text-amber-700">
                            De {storeNameOf(p.owner_store_id)} · {p._localStock} aquí
                          </p>
                        )}
                        {p.parent_group_id && (
                          <p className="text-xs font-semibold text-purple-600">👕 tiene variantes</p>
                        )}
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-lg font-bold text-teal-700">${priceOf(p).toFixed(2)}</p>
                        {hasOffer(p) && (
                          <>
                            <p className="text-xs text-slate-400 line-through">${Number(p.price).toFixed(2)}</p>
                            <p className="text-[10px] font-black text-red-600">{offerBadge(p.offer_percent)}</p>
                          </>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}

                {/* FORMULARIO DE PRODUCTO RÁPIDO */}
              {showQuickAdd && (
                <div className="absolute z-10 w-full bg-white border-2 border-teal-500 shadow-xl rounded-lg mt-1 p-4 animate-fade-in-down">
                  <h4 className="text-sm font-bold text-teal-700 mb-3 uppercase tracking-wide">Añadir Producto Manual</h4>
                  {/* En el teléfono: nombre arriba; precio y "Añadir" debajo. */}
                  <div className="flex flex-wrap md:flex-nowrap gap-3">
                    <input
                      type="text"
                      value={quickName}
                      onChange={(e) => setQuickName(e.target.value)}
                      placeholder="Nombre del producto..."
                      className="w-full md:w-auto md:flex-1 px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600"
                    />
                    <div className="relative flex-1 md:flex-none md:w-32">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500">$</span>
                      <input 
                        type="number" 
                        step="0.01"
                        min="0"
                        value={quickPrice}
                        onChange={(e) => setQuickPrice(e.target.value)}
                        placeholder="0.00"
                        className="w-full pl-7 pr-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600"
                      />
                    </div>
                    <button 
                      onClick={handleAddQuickProduct}
                      className="bg-[#0f5c5c] hover:bg-[#0a4545] text-white px-4 py-2 rounded-lg font-medium transition"
                    >
                      Añadir
                    </button>
                  </div>
                </div>
              )}

            </div>
          </div>

          <div className="flex-1 overflow-y-auto overflow-x-auto">
            {/* En el teléfono las columnas Cant. y Precio se esconden (van
                debajo del nombre) para que la tabla entre sin desplazarse de lado. */}
            <table className="w-full text-left md:min-w-[450px]">
              <thead className="bg-slate-600 text-white text-sm md:text-base sticky top-0 z-0">
                <tr>
                  <th className="p-3 pl-3 md:pl-4">Producto</th>
                  <th className="hidden md:table-cell p-3 text-center">Cant.</th>
                  <th className="hidden md:table-cell p-3 text-right">Precio</th>
                  <th className="p-3 text-right pr-3 md:pr-4">Subtotal</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {cart.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="p-10 text-center text-slate-400">
                      <p className="text-4xl mb-2">🛒</p>
                      <p>El carrito está vacío</p>
                    </td>
                  </tr>
                ) : (
                  cart.map(item => (
                    <tr key={item.id} className="hover:bg-slate-50 transition">
                      <td className="p-3 pl-3 md:pl-4 relative">
                        <p className="text-base md:text-lg font-semibold text-slate-800 leading-snug">{item.name}</p>
                        {formatVariant(item.talla, item.color) && (
                          <p className="text-sm text-slate-500">{formatVariant(item.talla, item.color)}</p>
                        )}
                        {transfersOn && isForeign(item.owner_store_id, currentStore.id) && (
                          <p className="text-xs font-semibold text-amber-700">De {storeNameOf(item.owner_store_id)}</p>
                        )}
                        {item.parent_group_id && (
                          <button
                            type="button"
                            onClick={() => toggleVariantSwitcher(item)}
                            className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-purple-700 bg-purple-50 border border-purple-200 rounded-full px-2 py-0.5 hover:bg-purple-100 transition cursor-pointer"
                          >
                            👕 variantes <span className="text-[10px]">▾</span>
                          </button>
                        )}
                        {/* En el teléfono no hay columnas Cant. ni Precio: el precio
                            unitario y los botones van debajo del nombre. */}
                        <div className="md:hidden mt-2 flex items-center justify-between gap-2">
                          <p className="text-sm text-slate-500">
                            ${item.price.toFixed(2)} c/u
                            {item.base_price != null && item.base_price > item.price && (
                              <span className="block text-xs text-red-500 font-bold">antes ${item.base_price.toFixed(2)}</span>
                            )}
                          </p>
                          {renderQtyControls(item)}
                        </div>
                        {item.parent_group_id && openVariantSwitcherFor === item.id && (
                          <div className="absolute z-20 left-3 top-full mt-1 w-72 bg-white border border-slate-200 shadow-xl rounded-lg overflow-hidden">
                            {loadingSiblings && !siblingsByGroup[item.parent_group_id] ? (
                              <p className="p-3 text-sm text-slate-400">Cargando variantes...</p>
                            ) : (
                              (siblingsByGroup[item.parent_group_id] ?? []).map(s => {
                                const stock = s.store_stock?.[0]?.stock ?? 0;
                                return (
                                  <button
                                    key={s.id}
                                    type="button"
                                    onClick={() => handleSwapVariant(item, s)}
                                    className={`w-full text-left p-2.5 border-b border-slate-100 last:border-0 hover:bg-teal-50 transition cursor-pointer flex items-center justify-between gap-2 ${s.id === item.id ? 'bg-teal-50/60' : ''}`}
                                  >
                                    <span>
                                      <span className={`text-sm font-medium ${s.id === item.id ? 'text-teal-700' : 'text-slate-800'}`}>{formatVariant(s.talla, s.color) || 'N/A'}</span>
                                      <span className="block text-[11px] text-slate-400">Stock {stock}</span>
                                    </span>
                                    <span className="text-sm font-bold text-slate-600">${Number(s.price).toFixed(2)}</span>
                                  </button>
                                );
                              })
                            )}
                          </div>
                        )}
                      </td>
                      <td className="hidden md:table-cell p-3">
                        {renderQtyControls(item)}
                      </td>
                      <td className="hidden md:table-cell p-3 text-right text-lg text-slate-600">
                        ${item.price.toFixed(2)}
                        {item.base_price != null && item.base_price > item.price && (
                          <span className="block text-xs text-red-500 font-bold">
                            antes ${item.base_price.toFixed(2)}
                          </span>
                        )}
                      </td>
                      {/* En el teléfono, a la altura de los botones de cantidad. */}
                      <td className="p-3 pb-[18px] md:pb-3 align-bottom md:align-middle text-right pr-3 md:pr-4 text-base md:text-lg font-bold text-slate-800">${(item.price * item.quantity).toFixed(2)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="p-3 md:p-4 bg-slate-50 border-t border-slate-200 flex justify-between items-center shrink-0">
            <p className="text-base md:text-lg text-slate-600 font-medium">{totalItems} Artículos</p>
            <div className="text-right flex flex-col items-end">
              {(discountAmount + redemptionDiscount) > 0 && (
                <p className="text-base text-red-500 line-through mb-1">${subtotalUSD.toFixed(2)}</p>
              )}
              <div className="flex gap-2 items-baseline">
                <p className="text-lg text-slate-500">Total:</p>
                <p className="text-2xl md:text-3xl font-bold text-slate-800">${totalUSD.toFixed(2)}</p>
              </div>
            </div>
          </div>
        </div>

        {/* Columna Derecha: Pagos y Cobro */}
        <div className="w-full lg:w-96 flex flex-col gap-2 shrink-0 lg:min-h-0 lg:overflow-y-auto">

          <div className="bg-[#0f5c5c] rounded-xl shadow-sm p-4 text-white flex flex-col justify-center items-end shrink-0">
            <p className="text-teal-100 text-base mb-0.5">Total a Pagar</p>
            <p className="text-4xl font-bold mb-1">${totalUSD.toFixed(2)}</p>
            {(discountAmount + redemptionDiscount) > 0 && (
              <p className="text-teal-200 text-lg mb-1 bg-[#0a4545] px-3 py-1 rounded">
                Ahorro: ${(discountAmount + redemptionDiscount).toFixed(2)}
              </p>
            )}
            {pdvSurchargeAmount > 0 && (
              <p className="text-sky-200 text-lg mb-1 bg-[#0a4545] px-3 py-1 rounded">
                Incl. recargo Punto de Venta: +${pdvSurchargeAmount.toFixed(2)}
              </p>
            )}
            {casheaInvolved && casheaInitialNum > 0 && !casheaInitialInvalid && (
              <p className="text-amber-200 text-lg mb-1 bg-[#0a4545] px-3 py-1 rounded">
                Inicial en tienda: ${casheaInitialNum.toFixed(2)}{casheaInitialMethodShort && ` (${casheaInitialMethodShort})`} · {financieraLabel}: ${casheaRemaining.toFixed(2)}
              </p>
            )}
            {fiadoMode && (
              <p className="text-amber-200 text-lg mb-1 bg-[#0a4545] px-3 py-1 rounded">
                🧾 Fiado · hoy ${fiadoReceived.toFixed(2)} · debe ${fiadoOwes.toFixed(2)}
              </p>
            )}
            <p className="text-teal-200 text-base">Bs. {totalVES.toFixed(2)} (Tasa BCV: {bcvRate.toFixed(2)})</p>
          </div>

          {/* TARJETA DE CANJE DE PUNTOS (aparece al detectar un cliente) */}
          {customerPoints !== null && !fiadoMode && (
            <div className="bg-white rounded-xl shadow-sm border-2 border-teal-200 p-4 shrink-0">
              <div className="flex items-center justify-between mb-0.5">
                <h3 className="text-xl md:text-2xl font-bold text-slate-800 flex items-center gap-2">
                  <span className="text-xl md:text-2xl text-teal-600">✪</span> Puntos de Lealtad
                </h3>
                <span className="text-xl md:text-2xl font-bold text-teal-700 whitespace-nowrap">{customerPoints} pts</span>
              </div>
              {customerLookupName && (
                <p className="text-base text-slate-500 mb-2">{customerLookupName}</p>
              )}

              {maxBlocks === 0 ? (
                <p className="text-lg text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-3 mt-1">
                  {customerPoints < loyaltyCfg.points_per_block
                    ? `Necesita ${loyaltyCfg.points_per_block} pts para $${loyaltyCfg.discount_per_block_usd.toFixed(2)} de descuento.`
                    : 'El total es muy bajo para aplicar descuento por puntos.'}
                </p>
              ) : (
                <>
                  <p className="text-base text-slate-500 mb-3">
                    {loyaltyCfg.points_per_block} pts = ${loyaltyCfg.discount_per_block_usd.toFixed(2)} de descuento
                  </p>
                  <div className="flex items-center justify-between gap-3">
                    <button
                      onClick={() => { redeemTouchedRef.current = true; setRedeemBlocks((b) => Math.max(0, b - 1)); }}
                      disabled={redeemBlocks === 0}
                      className="w-14 h-14 flex items-center justify-center rounded-full bg-slate-100 text-slate-700 hover:bg-slate-200 transition font-bold text-3xl disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      −
                    </button>
                    <div className="text-center">
                      <p className="text-4xl font-extrabold text-teal-700">−${redemptionDiscount.toFixed(2)}</p>
                      <p className="text-base text-slate-500 mt-1">{pointsToConsume} pts · {redeemBlocks} de {maxBlocks}</p>
                    </div>
                    <button
                      onClick={() => { redeemTouchedRef.current = true; setRedeemBlocks((b) => Math.min(maxBlocks, b + 1)); }}
                      disabled={redeemBlocks >= maxBlocks}
                      className="w-14 h-14 flex items-center justify-center rounded-full bg-teal-600 text-white hover:bg-teal-700 transition font-bold text-3xl disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      +
                    </button>
                  </div>
                  <button
                    onClick={() => { redeemTouchedRef.current = true; setRedeemBlocks(redeemBlocks === maxBlocks ? 0 : maxBlocks); }}
                    className="w-full mt-3 text-base font-bold text-teal-700 hover:underline"
                  >
                    {redeemBlocks === maxBlocks
                      ? 'Quitar descuento'
                      : `Aplicar máximo (−$${(maxBlocks * loyaltyCfg.discount_per_block_usd).toFixed(2)})`}
                  </button>
                </>
              )}
            </div>
          )}

          {fiadoMode && renderFiadoPanel()}

          <div className={`bg-white rounded-xl shadow-sm border border-slate-200 p-4 flex-col shrink-0 ${fiadoMode ? 'hidden' : 'flex'}`}>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-lg md:text-xl font-bold text-slate-800">Método de Pago <span className="text-red-500">*</span></h3>
              <button
                onClick={toggleSplitPayment}
                className={`text-sm font-bold px-3 py-1.5 rounded-lg border transition whitespace-nowrap ${
                  splitPayment
                    ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]'
                    : 'bg-teal-50 text-teal-700 border-teal-200 hover:bg-teal-100'
                }`}
              >
                {splitPayment ? '✕ Pago simple' : '➗ Dividir pago'}
              </button>
            </div>

            {!splitPayment ? (
              <>
                <div className="grid grid-cols-2 gap-2 mb-3">
                  <button
                    onClick={() => selectSimpleMethod('efectivo')}
                    className={`py-2.5 rounded-lg border flex items-center justify-center gap-2 transition ${paymentMethod === 'efectivo' ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]' : 'bg-white text-slate-600 border-slate-200 hover:border-teal-600'}`}
                  >
                    <span className="text-xl">💵</span>
                    <span className="text-sm font-medium">Efectivo</span>
                  </button>

                  <button
                    onClick={() => selectSimpleMethod('punto_de_venta')}
                    className={`py-2.5 rounded-lg border flex items-center justify-center gap-2 transition ${paymentMethod === 'punto_de_venta' ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]' : 'bg-white text-slate-600 border-slate-200 hover:border-teal-600'}`}
                  >
                    <span className="text-xl">💳</span>
                    <span className="text-sm font-medium text-center">Punto de Venta</span>
                  </button>

                  <button
                    onClick={() => selectSimpleMethod('zelle')}
                    className={`py-2.5 rounded-lg border flex items-center justify-center gap-2 transition ${paymentMethod === 'zelle' ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]' : 'bg-white text-slate-600 border-slate-200 hover:border-teal-600'}`}
                  >
                    <span className="text-xl">🔄</span>
                    <span className="text-sm font-medium">Zelle</span>
                  </button>

                  <button
                    onClick={() => selectSimpleMethod('pago_movil')}
                    className={`py-2.5 rounded-lg border flex items-center justify-center gap-2 transition ${paymentMethod === 'pago_movil' ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]' : 'bg-white text-slate-600 border-slate-200 hover:border-teal-600'}`}
                  >
                    <span className="text-xl">📱</span>
                    <span className="text-sm font-medium">Pago Móvil</span>
                  </button>

                  <button
                    onClick={() => selectSimpleMethod('cashea')}
                    className={`py-2.5 rounded-lg border flex ${crediagroEnabled ? '' : 'col-span-2'} items-center justify-center gap-2 transition ${paymentMethod === 'cashea' ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]' : 'bg-white text-slate-600 border-slate-200 hover:border-teal-600'}`}
                  >
                    <CasheaLogo className="w-6 h-6 rounded-md" />
                    <span className="text-sm font-medium">Cashea</span>
                  </button>

                  {crediagroEnabled && (
                    <button
                      onClick={() => selectSimpleMethod('crediagro')}
                      className={`py-2.5 rounded-lg border flex items-center justify-center gap-2 transition ${paymentMethod === 'crediagro' ? 'bg-[#0f5c5c] text-white border-[#0f5c5c]' : 'bg-white text-slate-600 border-slate-200 hover:border-teal-600'}`}
                    >
                      <CrediagroLogo className="w-6 h-6 rounded-md" />
                      <span className="text-sm font-medium">Crediagro</span>
                    </button>
                  )}
                </div>

                {discountAllowed && (
                  <div className="mb-4 p-3 bg-slate-50 border border-slate-200 rounded-lg animate-fade-in-down">
                    <h4 className="text-lg font-semibold text-slate-700 mb-2">Aplicar Descuento</h4>
                    <div className="flex gap-2">
                      <select
                        value={discountType}
                        onChange={(e) => {
                          setDiscountType(e.target.value as DiscountType);
                          if (e.target.value === 'none') setDiscountValue('');
                        }}
                        className="p-2 border border-slate-300 rounded-lg bg-white text-slate-800 text-base outline-none focus:ring-2 focus:ring-teal-600 transition"
                      >
                        <option value="none">Sin descuento</option>
                        <option value="percent">Porcentaje (%)</option>
                        <option value="fixed">Monto ($)</option>
                      </select>

                      {discountType !== 'none' && (
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={discountValue}
                          onChange={(e) => setDiscountValue(e.target.value)}
                          placeholder={discountType === 'percent' ? "Ej. 10" : "Ej. 5.00"}
                          className="w-full p-2 border border-slate-300 rounded-lg bg-white text-slate-800 text-base outline-none focus:ring-2 focus:ring-teal-600 transition"
                        />
                      )}
                    </div>
                  </div>
                )}

                {casheaInvolved && (
                  <div className="mb-4 space-y-3 animate-fade-in-down">
                    {renderCasheaInitialRow()}
                    {casheaInitialNeedsMethod && renderCasheaInitialMethod()}
                    {renderCasheaRemaining()}
                  </div>
                )}
              </>
            ) : (
              <div className="mb-4 space-y-3 animate-fade-in-down">
                {/* Método 1 */}
                <div>
                  <label className="block text-sm font-semibold text-slate-600 mb-1">Método 1</label>
                  <div className="flex gap-2">
                    <select
                      value={paymentMethod ?? ''}
                      onChange={(e) => {
                        const val = e.target.value as PaymentMethod;
                        const next2 = incompatibles(val, paymentMethod2) ? null : paymentMethod2;
                        setPaymentMethod(val);
                        if (next2 !== paymentMethod2) setPaymentMethod2(next2);
                        clearCasheaInitialIfNotInvolved(val, next2, true);
                      }}
                      className="flex-1 min-w-0 p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 text-base outline-none focus:ring-2 focus:ring-teal-600 transition"
                    >
                      <option value="" disabled>Selecciona...</option>
                      {paymentOptions.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                    <div className="relative w-28 shrink-0">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500">$</span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={splitAmount1}
                        onChange={(e) => setSplitAmount1(e.target.value)}
                        placeholder="0.00"
                        className="w-full pl-7 pr-2 py-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 text-base outline-none focus:ring-2 focus:ring-teal-600 transition"
                      />
                    </div>
                  </div>
                </div>

                {/* Método 2 */}
                <div>
                  <label className="block text-sm font-semibold text-slate-600 mb-1">Método 2</label>
                  <div className="flex gap-2">
                    <select
                      value={paymentMethod2 ?? ''}
                      onChange={(e) => {
                        const val = e.target.value as PaymentMethod;
                        setPaymentMethod2(val);
                        clearCasheaInitialIfNotInvolved(paymentMethod, val, true);
                      }}
                      className="flex-1 min-w-0 p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 text-base outline-none focus:ring-2 focus:ring-teal-600 transition"
                    >
                      <option value="" disabled>Selecciona...</option>
                      {paymentOptions.filter((o) => !incompatibles(o.value, paymentMethod)).map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                    <div className="relative w-28 shrink-0">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500">$</span>
                      <input
                        type="text"
                        value={splitAmount2Num.toFixed(2)}
                        readOnly
                        className="w-full pl-7 pr-2 py-2.5 border border-slate-200 rounded-lg bg-slate-100 text-slate-600 text-base font-semibold outline-none"
                      />
                    </div>
                  </div>
                </div>

                {/* Inicial de Cashea o Crediagro (si es el método 1 o el 2) */}
                {casheaInvolved && renderCasheaInitialRow()}
                {casheaInitialNeedsMethod && renderCasheaInitialMethod()}

                <p className={`text-sm font-medium ${splitAmount1Num > baseTotalUSD ? 'text-red-500' : 'text-slate-500'}`}>
                  {splitAmount1Num > baseTotalUSD
                    ? 'El monto del método 1 supera el total.'
                    : `El método 2 cubre el resto ($${splitAmount2Num.toFixed(2)}) · Total $${totalUSD.toFixed(2)}`}
                </p>

                {casheaInvolved && renderCasheaRemaining()}
              </div>
            )}

            {pdvInvolved && (
              <div className="mb-4 p-3 bg-sky-50 border border-sky-200 rounded-lg animate-fade-in-down">
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={pdvSurchargeEnabled}
                    onChange={(e) => setPdvSurchargeEnabled(e.target.checked)}
                    className="mt-1 w-5 h-5 accent-sky-600 shrink-0"
                  />
                  <span className="text-base text-slate-700 leading-snug">
                    Aplicar recargo del <strong>5%</strong> por Punto de Venta
                    {pdvSurchargeAmount > 0 && (
                      <span className="block text-sm font-semibold text-sky-700">
                        +${pdvSurchargeAmount.toFixed(2)} sobre ${pdvBaseAmount.toFixed(2)}
                      </span>
                    )}
                  </span>
                </label>
              </div>
            )}

            <div className="mb-4">
              <label className="block text-base text-slate-500 mb-1">
                Referencia de Transacción (Opcional)
              </label>
              <input
                type="text"
                value={paymentRef}
                onChange={(e) => setPaymentRef(e.target.value)}
                placeholder="Ej. 12345678"
                className="w-full p-3 border border-slate-300 rounded-lg bg-white text-slate-800 text-lg focus:outline-none focus:ring-2 focus:ring-teal-600 transition"
              />
            </div>

            <button 
              onClick={handleCheckout}
              disabled={isLoading || cart.length === 0 || !paymentMethod}
              className="w-full bg-[#0f5c5c] hover:bg-[#0a4545] disabled:bg-slate-300 disabled:cursor-not-allowed text-white font-bold py-4 px-4 rounded-xl transition flex items-center justify-center gap-2 mt-3 text-2xl shadow-md shrink-0"
            >
              {isLoading ? 'Procesando...' : '🧾 Finalizar Venta'}
            </button>

            {pdvInvolved && (
              <div className="mt-3 bg-sky-50 border border-sky-200 rounded-xl p-3 text-sm text-sky-800 shrink-0">
                ℹ️ El recargo del 5% por Punto de Venta se aplica para cubrir comisiones del servicio.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}