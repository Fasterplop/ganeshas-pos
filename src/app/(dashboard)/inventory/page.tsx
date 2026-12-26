'use client';

import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { createClient } from '@/lib/supabase/client';
import Modal from '@/components/Modal';
import { usePOSStore, Store } from '@/store/usePOSStore';
import { SlidersHorizontal, ChevronRight, ChevronDown, ChevronsDown, ChevronsUp, CircleX } from 'lucide-react';
import ExcelJS from 'exceljs';
import { variantLabel, formatVariant } from '@/lib/productVariant';
import BarcodeLabel from '@/components/labels/BarcodeLabel';
import { storePrefix, isClothingStore } from '@/lib/stores';
import { barcodeErrorMessage } from '@/lib/productBarcode';
import { categoryLabel } from '@/lib/categories';
import CameraScanner, { ScanButton } from '@/components/CameraScanner';
import TransferModal from '@/components/TransferModal';
import {
  checkTransfersAvailable,
  fetchAwayStock,
  fetchForeignHere,
  fetchForeignSoldOutHere,
  fetchTransferHistory,
  otherStore,
  TRANSFER_SOURCE_LABEL,
  type MoveResult,
  type TransferHistoryRow,
  type TransferProduct,
} from '@/lib/transfers';
import { fetchForeignToConfirm } from '@/lib/traslados';
import { raiseProductPrice } from '@/lib/novedades';
import { fetchModelPriceEnabled, newPriceFor, setModelPrice, sortVariants, type ModelPriceMode } from '@/lib/modelPrice';
import { normalizeSearch } from '@/lib/search';
import { pickFreeSkus } from '@/lib/autoSku';

const productSchema = z.object({
  sku_barcode: z.string().optional(),
  name: z.string().min(3, { message: 'El nombre es obligatorio' }),
  category: z.enum(['juguetes', 'ropa', 'zapato', 'perfume', 'accesorios', 'lentes', 'uniforme_escolar', 'utiles_escolares', 'bolso', 'navaja_suiza'], {
    message: 'Selecciona una categoría válida',
  }),
  price: z.number({ message: 'Debe ser un número válido' }).min(0.01, { message: 'El precio debe ser mayor a 0' }),
  stock: z.number({ message: 'Debe ser un número válido' }),
  owner_store_id: z.string().min(1, { message: 'Selecciona una tienda' }),
  talla: z.string().optional(),
  color: z.string().optional(),
});

type ProductFormValues = z.infer<typeof productSchema>;

// Ajuste masivo de precios ya aplicado y todavía reversible (db/bulk_price_update.sql).
interface PriceAdjustment {
  id: string;
  percent: number;
  round_to: number;
  products_count: number;
  created_at: string;
}

// Resultado de la última operación del modal de precios (pantalla de "listo").
type PriceResult =
  | { kind: 'applied'; products: number }
  | { kind: 'reverted'; restored: number; skipped: number };
type ProductCategory = ProductFormValues['category'];

interface Product {
  id: string;
  sku_barcode: string;
  name: string;
  category: string;
  price: number;
  stock: number;
  owner_store_id: string | null;
  talla: string | null;
  color: string | null;
  created_at: string | null;       // alta del producto (null = anterior a la migración)
  label_printed_at: string | null; // primera impresión de etiqueta (null = nunca)
  parent_group_id: string | null;  // NULL = producto sin variantes (igual que hoy)
  /**
   * Producto de la OTRA tienda que se ve en esta: con unidades traídas, o en 0
   * porque llegó y se vendió aquí (la constancia; `fetchForeignSoldOutHere`).
   */
  foreign?: boolean;
}

// "Producto padre": agrupa variantes (talla/color) de productos ya existentes.
// No es vendible ni escaneable; solo agrupa filas reales de `products`.
interface ProductGroup {
  id: string;
  name: string;
  category: string;
  default_price: number;
  owner_store_id: string;
  is_active: boolean;
}

// Una fila de la tabla de variantes embebida en el modal de alta.
interface VariantRowInput {
  key: string; // key local estable para React, no va a la BD
  sku_barcode: string;
  talla: string;
  color: string;
  // '' mientras el campo está vacío mientras se edita (si no, Number('') = 0
  // queda "pegado" y no se puede borrar el último dígito). Se normaliza a
  // número recién al guardar.
  stock: number | '';
  price: number | '';
  // Solo en el reintento (ver SavedModel): la talla YA se creó pero no se le
  // pudo cargar el stock. El siguiente "Guardar" solo carga el stock.
  productId?: string;
  savedSku?: string;
}

// Modelo ya creado cuyo alta con variantes quedó a medias: el formulario se
// queda abierto con las tallas que faltaron y el siguiente "Guardar" las crea
// en ESTE modelo, sin crear otro.
interface SavedModel {
  groupId: string;
  name: string;
  category: ProductFormValues['category'];
  ownerStoreId: string;
  storeName: string;
  savedKeys: string[]; // talla|color que ya existen en el modelo
  okCount: number;     // tallas guardadas completas (con su stock)
}

// "TALLA|COLOR" en mayúsculas y sin espacios en los bordes: la llave con la
// que se comparan variantes (repetidas en el formulario, ya existentes, etc.).
const norm = (s: string | null | undefined) => (s ?? '').trim().toUpperCase();
const variantKey = (talla: string | null | undefined, color: string | null | undefined) =>
  `${norm(talla)}|${norm(color)}`;

// Tope de cada petición del guardado. Sin él, una conexión colgada dejaba
// "Guardando…" para siempre, y la ventana no se puede cerrar mientras guarda.
const SAVE_TIMEOUT_MS = 30000;
const saveSignal = () => AbortSignal.timeout(SAVE_TIMEOUT_MS);

// Mensaje de error de una petición; el corte por tiempo, en palabras.
function errText(error: { message?: string; name?: string } | null | undefined): string {
  const msg = error?.message ?? '';
  if (/abort|timed? ?out/i.test(msg) || error?.name === 'AbortError') {
    return 'la conexión tardó demasiado y se cortó';
  }
  return msg || 'error desconocido';
}

// El producto que ya tiene un código, para saber si es el mismo que se estaba
// creando (un intento anterior cuya respuesta no llegó) o uno ajeno.
interface ExistingSku {
  id: string;
  name: string;
  talla: string | null;
  color: string | null;
  owner_store_id: string | null;
  parent_group_id: string | null;
}

// Categoría por defecto sugerida según la tienda.
function defaultCategoryForStore(storeName: string): 'juguetes' | 'ropa' | 'zapato' | 'perfume' {
  const n = storeName.toLowerCase();
  if (n.includes('ropa')) return 'ropa';
  if (n.includes('juguet')) return 'juguetes';
  return 'juguetes';
}

// Todas las categorías, en el orden del enum (única fuente de verdad: el schema).
const ALL_CATEGORIES: readonly ProductCategory[] = productSchema.shape.category.options;

// Categorías exclusivas de una tienda, decididas por el NOMBRE de la tienda
// (misma convención que storePrefix / lowStockMaxFor). Las que no aparecen
// aquí se ofrecen en todas las tiendas.
const CATEGORY_STORE_RULE: Partial<Record<ProductCategory, (storeNameLower: string) => boolean>> = {
  utiles_escolares: (n) => n.includes('juguet'),
};

// Categorías que se ofrecen en el formulario para una tienda dueña dada.
function categoriesForStore(storeName?: string | null): ProductCategory[] {
  const n = (storeName ?? '').toLowerCase();
  return ALL_CATEGORIES.filter(c => CATEGORY_STORE_RULE[c]?.(n) ?? true);
}

// --- Semáforo de stock ---------------------------------------------------
// "Stock bajo" = con existencias pero por debajo del umbral de SU TIENDA:
// juguetería rota más lento, así que ahí es 1 o menos; en el resto (ropa) es
// 2 o menos. El color ámbar y el filtro usan el mismo umbral. Los agotados
// (=< 0) tienen su propio color rojo y su propio filtro; verde por encima.
function lowStockMaxFor(storeName?: string | null): number {
  return (storeName ?? '').toLowerCase().includes('juguet') ? 1 : 2;
}
type StockTier = 'out' | 'low' | 'ok';
function stockTier(stock: number, lowMax: number): StockTier {
  if (stock <= 0) return 'out';      // rojo  → agotado / negativo
  if (stock <= lowMax) return 'low'; // ámbar → bajo
  return 'ok';                       // verde → normal
}
const isOut = (stock: number) => stock <= 0;                              // Agotados
const isLow = (stock: number, lowMax: number) => stock > 0 && stock <= lowMax; // Stock bajo

const TIER_BADGE: Record<StockTier, string> = {
  out: 'bg-red-50 text-red-600',
  low: 'bg-amber-50 text-amber-600',
  ok: 'bg-emerald-50 text-emerald-600',
};

// "Nuevo": producto dado de alta hace menos de 1 día al que todavía NO se le
// imprimió la etiqueta. Al imprimirla (se registra el clic) el badge desaparece.
const NEW_PRODUCT_MS = 24 * 60 * 60 * 1000;
function isNewProduct(p: Product): boolean {
  if (p.label_printed_at) return false; // ya se imprimió su etiqueta
  if (!p.created_at) return false;      // productos anteriores a la migración
  return Date.now() - new Date(p.created_at).getTime() < NEW_PRODUCT_MS;
}

// Columnas ordenables de la tabla (Stock Local y Talla/Color).
type SortKey = 'stock' | 'variant';

const PAGE_SIZE = 50; // paginación: 50 productos por página

// Comparación por nombre al intercalar lo de la otra tienda. Es lo mismo que
// `a.localeCompare(b, 'es', { sensitivity: 'base' })`, sin crear un comparador
// nuevo en cada llamada.
const NAME_COLLATOR = new Intl.Collator('es', { sensitivity: 'base' });

// Tarjeta de resumen (Productos / Unidades / Costo) y filtros clickeables
// (Stock bajo / Agotados). Cuando trae onClick actúa como botón-filtro.
function StatCard({
  label, value, icon, sub, tone = 'default', active = false, onClick,
}: {
  label: string;
  value: string | number;
  icon: string;
  sub?: React.ReactNode;
  tone?: 'default' | 'amber' | 'red';
  active?: boolean;
  onClick?: () => void;
}) {
  const clickable = !!onClick;
  const activeRing =
    tone === 'red' ? 'border-red-300 bg-red-50 ring-2 ring-red-200'
    : tone === 'amber' ? 'border-amber-300 bg-amber-50 ring-2 ring-amber-200'
    : 'border-teal-300 bg-teal-50 ring-2 ring-teal-200';
  const iconWrap =
    tone === 'amber' ? 'bg-amber-100 text-amber-600'
    : tone === 'red' ? 'bg-red-100 text-red-500'
    : 'bg-teal-50 text-teal-600';
  const valueColor =
    tone === 'amber' ? 'text-amber-600'
    : tone === 'red' ? 'text-red-600'
    : 'text-slate-800';
  const className = `relative text-left bg-white rounded-xl border p-3 md:p-4 flex items-center gap-2 md:gap-3 transition
    ${active ? activeRing : 'border-slate-200'}
    ${clickable ? 'hover:border-slate-300 hover:shadow-sm cursor-pointer' : 'cursor-default'}`;
  const inner = (
    <>
      <span className={`shrink-0 w-9 h-9 md:w-11 md:h-11 rounded-full flex items-center justify-center text-base md:text-lg ${iconWrap}`}>{icon}</span>
      <span className="min-w-0">
        <span className="block text-[11px] md:text-xs font-medium text-slate-500 truncate">{label}</span>
        <span className={`block text-lg md:text-2xl font-bold leading-tight truncate ${valueColor}`}>{value}</span>
        {sub}
      </span>
      {active && (
        <span className={`absolute top-2 right-2 w-5 h-5 rounded-full text-white text-xs flex items-center justify-center ${tone === 'red' ? 'bg-red-500' : 'bg-amber-500'}`}>✓</span>
      )}
    </>
  );
  // Clickeable → botón-filtro; informativa → div (evita el "atenuado" de un botón disabled).
  return clickable ? (
    <button type="button" onClick={onClick} className={className}>{inner}</button>
  ) : (
    <div className={className}>{inner}</div>
  );
}

export default function InventoryPage() {
  const { currentStore } = usePOSStore();
  const supabase = createClient();

  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [userRole, setUserRole] = useState<string | null>(null);
  const [canRestockAll, setCanRestockAll] = useState(false);   // reponer en TODAS las tiendas
  const [canRestockLocal, setCanRestockLocal] = useState(false); // reponer solo en su tienda asignada
  const [canRaisePrices, setCanRaisePrices] = useState(false);   // subir precios
  const [canLowerPrices, setCanLowerPrices] = useState(false);   // también bajarlos (db/precios_bajar_01.sql)

  const [searchTerm, setSearchTerm] = useState('');

  // Escáner con la cámara: qué campo se llena con el código leído. Una sola
  // lectura y se cierra; nunca envía un formulario por su cuenta.
  const [cameraTarget, setCameraTarget] = useState<
    | { kind: 'search' }
    | { kind: 'form' }
    | { kind: 'variant'; key: string }
    | { kind: 'addVariant' }
    | { kind: 'barcode' }
    | null
  >(null);

  // Orden de columnas, filtro por semáforo de stock y paginación.
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [stockFilter, setStockFilter] = useState<'all' | 'low' | 'out'>('all');
  const [page, setPage] = useState(1);

  // Filtro por categoría: se elige desde el botón "Filtros" junto al buscador.
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [filtersOpen, setFiltersOpen] = useState(false);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);

  const [formError, setFormError] = useState<string | null>(null);

  // --- Variantes de producto (grupos) ---
  const [groups, setGroups] = useState<ProductGroup[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const toggleGroupExpanded = (groupId: string) =>
    setExpandedGroups(prev => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId); else next.add(groupId);
      return next;
    });

  // Alta con variantes: toggle + filas de la tabla embebida del modal.
  const [hasVariants, setHasVariants] = useState(false);
  const [variantRows, setVariantRows] = useState<VariantRowInput[]>([]);
  const newVariantRow = (price: number): VariantRowInput => ({
    key: `v-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    sku_barcode: '', talla: '', color: '', stock: 0, price,
  });

  // Modal "Vincular a producto padre" (para productos sueltos existentes).
  const [linkingProduct, setLinkingProduct] = useState<Product | null>(null);
  const [linkMode, setLinkMode] = useState<'existing' | 'new'>('new');
  const [linkGroupSearch, setLinkGroupSearch] = useState('');
  const [linkNewGroupName, setLinkNewGroupName] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linkSubmitting, setLinkSubmitting] = useState(false);

  // Modal "Editar producto padre" (renombrar el grupo).
  const [editingGroup, setEditingGroup] = useState<ProductGroup | null>(null);
  const [editGroupName, setEditGroupName] = useState('');
  const [editGroupError, setEditGroupError] = useState<string | null>(null);
  const [editGroupSubmitting, setEditGroupSubmitting] = useState(false);

  // Precio por modelo (💲, src/lib/modelPrice.ts): si está encendido en la
  // tienda que se ve (lo decide el dueño en Usuarios) y la ventana.
  const [modelPriceOn, setModelPriceOn] = useState(false);
  const [modelPriceGroup, setModelPriceGroup] = useState<ProductGroup | null>(null);
  const [modelPriceMode, setModelPriceMode] = useState<ModelPriceMode>('same');
  // '' mientras el campo está vacío (como en la tabla de variantes del alta).
  const [modelPriceValue, setModelPriceValue] = useState<number | ''>('');
  const [modelPriceError, setModelPriceError] = useState<string | null>(null);
  const [modelPriceSaving, setModelPriceSaving] = useState(false);

  // Modal "Agregar variante" a un producto padre YA existente.
  const [addingVariantGroup, setAddingVariantGroup] = useState<ProductGroup | null>(null);
  const [addVariantSku, setAddVariantSku] = useState('');
  const [addVariantTalla, setAddVariantTalla] = useState('');
  const [addVariantColor, setAddVariantColor] = useState('');
  const [addVariantStock, setAddVariantStock] = useState<number | ''>(0);
  const [addVariantPrice, setAddVariantPrice] = useState<number | ''>(0);
  const [addVariantError, setAddVariantError] = useState<string | null>(null);
  const [addVariantSubmitting, setAddVariantSubmitting] = useState(false);

  const [promoName, setPromoName] = useState('Liquidación');
  const [discountPercent, setDiscountPercent] = useState(0);
  // Formato de la etiqueta: 'auto' sigue la regla del negocio (sin precio solo
  // en la Tienda de Ropa); los otros dos la fuerzan para un caso suelto.
  const [labelPriceMode, setLabelPriceMode] = useState<'auto' | 'sin_precio' | 'con_precio'>('auto');

  // --- Cambiar el código de barras de un producto --------------------------
  // Va por el RPC set_product_barcode (db/scanner_02_…sql), que revalida rol y
  // alcance en el servidor. Lo abre cualquiera que ya pueda añadir productos.
  const [barcodeTarget, setBarcodeTarget] = useState<Product | null>(null);
  const [barcodeValue, setBarcodeValue] = useState('');
  const [barcodeError, setBarcodeError] = useState<string | null>(null);
  const [barcodeSaving, setBarcodeSaving] = useState(false);

  // --- Ajuste masivo de precios (solo owner, sobre la tienda que se ve) ---
  const [priceModalOpen, setPriceModalOpen] = useState(false);
  const [priceDirection, setPriceDirection] = useState<'up' | 'down'>('up');
  const [pricePercent, setPricePercent] = useState<number | ''>(10);
  // Por defecto sin decimales: $141.60 queda en $142.
  const [priceRoundTo, setPriceRoundTo] = useState(1);
  // El botón "Aplicar" no ejecuta: abre la confirmación (toca TODO el catálogo).
  const [priceConfirming, setPriceConfirming] = useState(false);
  const [priceApplying, setPriceApplying] = useState(false);
  const [priceError, setPriceError] = useState<string | null>(null);
  const [priceResult, setPriceResult] = useState<PriceResult | null>(null);
  // Último ajuste de esta tienda que todavía se puede deshacer (null = ninguno).
  const [lastAdjustment, setLastAdjustment] = useState<PriceAdjustment | null>(null);
  const [priceRevertConfirming, setPriceRevertConfirming] = useState(false);
  const [priceReverting, setPriceReverting] = useState(false);

  // Tiendas activas + tienda que se está VIENDO (filtro local, solo para vista).
  const [stores, setStores] = useState<Store[]>([]);
  const [viewStoreId, setViewStoreId] = useState<string>('');

  // --- Transferencias entre tiendas (src/lib/transfers.ts) -----------------
  // Van en estado PROPIO y nunca dentro de `products`: esa lista alimenta los
  // totales, el Excel, el ajuste masivo de precios y la eliminación masiva, y
  // ahí solo pueden estar los productos de la tienda dueña.
  //   awayByProduct -> de los productos de esta tienda, cuántas unidades están en la otra.
  // transfersOn = el SQL está aplicado; mientras no, la pantalla es la de siempre.
  const [transfersOn, setTransfersOn] = useState(false);
  const [awayByProduct, setAwayByProduct] = useState<Record<string, number>>({});
  //   foreignProducts -> lo de la otra tienda que tiene unidades en esta, o que
  //   llegó, se vendió aquí y quedó en 0: se ve en la tabla con su tienda
  //   dueña, pero no entra en `products`.
  const [foreignProducts, setForeignProducts] = useState<Product[]>([]);
  //   foreignToConfirm -> de eso, lo de un envío sin confirmar: al tocar «Todo
  //   llegó» en Traslados pasa a ser de esta tienda y gana su lápiz.
  const [foreignToConfirm, setForeignToConfirm] = useState<Set<string>>(new Set());
  //   foreignGroups -> el modelo (de la otra tienda) de lo ajeno que tiene
  //   modelo: lo enviado «con su padre» se ve dentro de él, no suelto.
  const [foreignGroups, setForeignGroups] = useState<Record<string, { name: string; category: string }>>({});
  // «Pasar el producto a la otra tienda» (transfer_02), desde el ✏️ del dueño.
  // El botón ⇄ de la fila se quitó el 2026-10-30 (propuesta Cashea +
  // Traslados): mandar piezas a la otra tienda y devolverlas se hace desde
  // Traslados.
  const [transferTarget, setTransferTarget] = useState<{
    product: TransferProduct;
    fromStoreId: string;
    toStoreId: string;
    groupInfo: { name: string; variants: number } | null;
  } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRows, setHistoryRows] = useState<TransferHistoryRow[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const { register, handleSubmit, reset, watch, setValue, getValues, formState: { errors, isSubmitting } } = useForm<ProductFormValues>({
    resolver: zodResolver(productSchema),
    defaultValues: { stock: 0, sku_barcode: '' }
  });

  // --- Código autogenerado, estable mientras el formulario esté abierto ------
  //
  // Antes el código se sorteaba DENTRO del submit: dos clics seguidos daban
  // ROP-575914 y ROP-170871, dos códigos distintos, y el UNIQUE de
  // products.sku_barcode —que existe justo para esto— no llegaba a dispararse.
  // Por eso un doble clic creaba dos productos en vez de fallar.
  //
  // Ahora cada "ranura" (el producto suelto, o cada fila de variante) recuerda
  // su código mientras el formulario está abierto. Si el guardado se repite
  // —doble clic, reintento por red lenta— vuelve a mandar EL MISMO código y la
  // base lo rechaza. Se limpia al abrir y al cerrar el formulario.
  //
  // Desde 2026-11 el código se elige comprobando que ningún producto lo tenga
  // (lib/autoSku.ts): sorteado a ciegas, ~0,6% de las veces caía en uno ya
  // ocupado y esa talla no se guardaba. Las variantes usan la `key` de su fila
  // como ranura, no su posición, para que quitar una fila no mueva códigos.
  const autoSkuRef = useRef<Record<string, string>>({});
  const reserveAutoSkus = async (prefix: string, slots: string[]): Promise<string[]> => {
    const memo = autoSkuRef.current;
    const missing = slots.filter(s => !memo[`${prefix}:${s}`]);
    if (missing.length > 0) {
      // El número tampoco puede estar usado con el prefijo de la otra tienda.
      const allPrefixes = stores.map(s => storePrefix(s.name));
      const codes = await pickFreeSkus(supabase, prefix, missing.length, allPrefixes); // nunca falla
      missing.forEach((s, i) => { memo[`${prefix}:${s}`] ??= codes[i]; });
    }
    return slots.map(s => memo[`${prefix}:${s}`]);
  };
  const reserveAutoSku = async (prefix: string, slot: string) => (await reserveAutoSkus(prefix, [slot]))[0];
  // Olvida el código de una ranura. SOLO cuando se comprobó que ese código es
  // de OTRO producto: si no, un reintento podría crear la talla dos veces.
  const forgetAutoSku = (prefix: string, slot: string) => { delete autoSkuRef.current[`${prefix}:${slot}`]; };

  // Códigos ya mandados a la base desde el formulario abierto (automáticos y
  // escaneados). Si la base dice "ya existe" de un código que NUNCA mandamos,
  // ese producto es de otro; si ya lo habíamos mandado, puede ser nuestro
  // intento anterior cuya respuesta no llegó (ver insertResolvingDup).
  const sentCodesRef = useRef<Set<string>>(new Set());

  // Una sola grabación a la vez (alta, edición, agregar variante). Se marca
  // antes del primer await: un segundo clic o Enter que llega antes de que el
  // botón se vea bloqueado no hace nada. Mientras dura, la ventana no se cierra
  // (Cancelar y ✕), así la grabación termina siempre en el mismo formulario.
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);

  // Alta con variantes que quedó a medias (ver SavedModel).
  const [savedModel, setSavedModel] = useState<SavedModel | null>(null);

  // Todo lo que vale solo mientras un formulario está abierto.
  const resetFormSession = () => {
    autoSkuRef.current = {};
    sentCodesRef.current = new Set();
    setSavedModel(null);
  };

  // La tienda que se está viendo.
  const effectiveStore = stores.find(s => s.id === viewStoreId) ?? currentStore;

  // Capacidades según rol y permiso especial:
  const isOwner = userRole === 'owner';
  const isCashier = userRole === 'cashier';
  const isOwnStore = !!currentStore && viewStoreId === currentStore.id;

  // Alcance de reposición del cajero:
  //   global → repone/añade en cualquier tienda.
  //   local  → repone/añade SOLO en su tienda asignada (== currentStore).
  const isGlobalRestocker = isCashier && canRestockAll;
  const isLocalRestocker = isCashier && canRestockLocal && !canRestockAll;
  const isRestocker = isGlobalRestocker || isLocalRestocker; // cajero reponedor (cualquier alcance)
  // El reponedor local solo puede operar cuando está viendo su tienda asignada.
  const canRestockHere = isGlobalRestocker || (isLocalRestocker && isOwnStore);

  // Añadir productos: owner (su tienda) o reponedor (según su alcance).
  // El cajero SIN reposición no puede añadir.
  const canAdd = (isOwner && isOwnStore) || canRestockHere;
  // Borrar: solo owner en su propia tienda.
  const canDelete = isOwner && isOwnStore;
  // Abrir el editor (reponer stock): owner (su tienda) o reponedor (según alcance).
  const canEditRow = (isOwner && isOwnStore) || canRestockHere;
  // Solo lectura: no puede gestionar nada aquí (cajero sin reposición, reponedor
  // local viendo otra tienda, u owner en otra tienda).
  const readOnly = !canAdd && !canEditRow;
  // Al EDITAR, el reponedor solo puede tocar el stock (al AÑADIR usa el formulario completo).
  const editStockOnly = isRestocker && !!editingProduct;
  // Precios (permiso aparte en Usuarios): en la ventana de reponer, el precio
  // se desbloquea hacia arriba con «Subir», y también hacia abajo con «Subir y
  // bajar». Lo hace cumplir el RPC raise_product_price; un trigger rechaza
  // cualquier otro cambio de precio.
  const canRaisePrice = isCashier && canRaisePrices;
  const canLowerPrice = canRaisePrice && canLowerPrices;
  const raisingPrice = editStockOnly && canRaisePrice;
  // Precio por modelo (💲): encendido en la tienda que se ve, y el dueño en su
  // tienda o un cajero con «Subir precios» que puede reponer aquí (el mismo
  // que puede subir un precio en la ventana de reponer). El cajero solo sube,
  // salvo con «Subir y bajar»: lo hace cumplir el RPC set_model_price.
  const canModelPrice = modelPriceOn && ((isOwner && isOwnStore) || (canRaisePrice && canRestockHere));
  const modelPriceRaiseOnly = !isOwner && !canLowerPrice;

  // Pasar un producto entero a la otra tienda (cuando se creó en la tienda
  // equivocada): solo el dueño, desde el ✏️ de su tienda (propuesta v2:
  // «Pasarlo entero lo hace el dueño, desde el ✎»). Mandar piezas se hace en
  // Traslados. Hace falta que exista exactamente UNA otra tienda activa.
  const otherViewStore = otherStore(stores, viewStoreId);
  const canMoveProduct = transfersOn && isOwner && isOwnStore && !!otherViewStore;
  const shortStoreName = (name?: string | null) => (name ?? '').replace(/^tienda de /i, '') || 'la otra tienda';

  // Tienda seleccionada en el formulario de alta (para el aviso y el prefijo del SKU).
  const watchedOwnerStoreId = watch('owner_store_id');
  const formStore = stores.find(s => s.id === watchedOwnerStoreId) ?? currentStore;

  // Categorías del select: las permitidas para la tienda dueña elegida. Al editar
  // un producto cuya categoría ya no está permitida (dato legado), se conserva
  // como opción para que el select no la cambie en silencio.
  const allowedCategories = categoriesForStore(formStore?.name);
  const selectableCategories: string[] =
    editingProduct && !allowedCategories.includes(editingProduct.category as ProductCategory)
      ? [...allowedCategories, editingProduct.category]
      : allowedCategories;

  // Rol del usuario + tiendas activas (para los selectores de vista y de alta).
  async function loadStores() {
    const { data: { user } } = await supabase.auth.getUser();
    if (user) {
      // Permiso de subir precios (db/novedades_01…sql). Sin la columna, se
      // sigue como siempre: el precio queda bloqueado para el cajero.
      const { data: raise } = await supabase
        .from('profiles')
        .select('can_raise_prices')
        .eq('id', user.id)
        .single();
      setCanRaisePrices(!!raise?.can_raise_prices);

      // Bajar precios (db/precios_bajar_01.sql), en una consulta aparte: sin
      // la columna da error y se queda en «solo subir», como antes.
      const { data: lower } = await supabase
        .from('profiles')
        .select('can_lower_prices')
        .eq('id', user.id)
        .single();
      setCanLowerPrices(!!lower?.can_lower_prices);

      // Intentamos leer los permisos de reposición; si alguna columna aún no
      // existe (SQL sin aplicar), degradamos sin romper el resto de la vista.
      const { data: profile, error } = await supabase
        .from('profiles')
        .select('role, can_restock_all, can_restock_local')
        .eq('id', user.id)
        .single();

      if (profile) {
        setUserRole(profile.role);
        setCanRestockAll(profile.can_restock_all ?? false);
        setCanRestockLocal(profile.can_restock_local ?? false);
      } else if (error) {
        // Migración de can_restock_local sin aplicar: probamos con la global.
        const { data: mid } = await supabase.from('profiles').select('role, can_restock_all').eq('id', user.id).single();
        if (mid) {
          setUserRole(mid.role);
          setCanRestockAll(mid.can_restock_all ?? false);
          setCanRestockLocal(false);
        } else {
          const { data: basic } = await supabase.from('profiles').select('role').eq('id', user.id).single();
          if (basic) {
            setUserRole(basic.role);
            setCanRestockAll(false);
            setCanRestockLocal(false);
          }
        }
      }
    }
    const { data: activeStores } = await supabase
      .from('stores')
      .select('id, name, is_active')
      .eq('is_active', true)
      .order('name');
    if (activeStores) setStores(activeStores as Store[]);
  }

  // Inventario (productos + stock) de UNA tienda: los productos cuya tienda dueña
  // es esa, con el stock de esa tienda (puede ser negativo si hubo sobreventa).
  //
  // OJO: Supabase corta cada respuesta en 1000 filas. Con más de 1000 productos,
  // leer store_stock completo (o products sin paginar) deja fuera las filas más
  // nuevas, que se mostrarían con stock 0 ("Agotados") aunque tengan stock. Por
  // eso: el stock de la tienda va EMBEBIDO en la consulta de productos (una fila
  // por producto) y se pagina con .range() hasta traerlo todo.
  async function fetchProducts(storeId: string) {
    setLoading(true);

    const PAGE = 1000;
    const BASE_COLS = 'id, sku_barcode, name, category, price, owner_store_id, talla, color';
    const fetchPage = (cols: string, from: number) =>
      supabase
        .from('products')
        .select(`${cols}, store_stock(stock)` as '*')
        .eq('is_active', true)
        .eq('owner_store_id', storeId)
        .eq('store_stock.store_id', storeId)
        .order('name')
        .order('id') // desempate estable para que la paginación no duplique/salte filas
        .range(from, from + PAGE - 1);

    // created_at/label_printed_at/parent_group_id alimentan el badge "Nuevo" y
    // las variantes agrupadas. Si esas columnas aún no existen (migración sin
    // aplicar), degradamos escalón por escalón para no dejar el inventario vacío.
    let globalProducts: Record<string, unknown>[] | null = null;
    for (const cols of [
      `${BASE_COLS}, created_at, label_printed_at, parent_group_id`,
      `${BASE_COLS}, created_at, label_printed_at`,
      BASE_COLS,
    ]) {
      const rows: Record<string, unknown>[] = [];
      let failed = false;
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await fetchPage(cols, from);
        if (error) { failed = true; break; }
        rows.push(...(data ?? []));
        if (!data || data.length < PAGE) break;
      }
      if (!failed) { globalProducts = rows; break; }
    }

    if (globalProducts) {
      const mergedProducts: Product[] = globalProducts.map(p => {
        const row = p as Partial<Product> & { id: string; store_stock?: { stock: number }[] };
        return {
          id: row.id,
          sku_barcode: row.sku_barcode ?? '',
          name: row.name ?? '',
          category: row.category ?? '',
          price: row.price ?? 0,
          owner_store_id: row.owner_store_id ?? null,
          talla: row.talla ?? null,
          color: row.color ?? null,
          created_at: row.created_at ?? null,
          label_printed_at: row.label_printed_at ?? null,
          parent_group_id: row.parent_group_id ?? null,
          stock: row.store_stock?.[0]?.stock ?? 0,
        };
      });
      setProducts(mergedProducts);
    } else {
      setProducts([]);
    }

    setLoading(false);
  }

  // Grupos de variantes ("producto padre") de la tienda que se está viendo.
  // Pocos registros hoy, pero se pagina igual que products/customers (regla
  // del proyecto: toda consulta masiva pagina, Supabase corta en 1000 filas).
  async function fetchGroups(storeId: string) {
    const PAGE = 1000;
    const rows: ProductGroup[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('product_groups')
        .select('id, name, category, default_price, owner_store_id, is_active')
        .eq('owner_store_id', storeId)
        .eq('is_active', true)
        .order('name')
        .order('id')
        .range(from, from + PAGE - 1);
      if (error) { setGroups([]); return; } // migración sin aplicar: sin grupos, sin romper la vista
      rows.push(...((data as ProductGroup[]) ?? []));
      if (!data || data.length < PAGE) break;
    }
    setGroups(rows);
  }

  // Lo que esta tienda necesita saber de la otra (ver el estado de arriba).
  // Consulta aparte a propósito: fetchProducts no se toca.
  async function fetchTransfersInfo(storeId: string) {
    const ok = await checkTransfersAvailable(supabase);
    setTransfersOn(ok);
    const [away, withStock, soldOut, toConfirm] = ok
      ? await Promise.all([
          fetchAwayStock(supabase, storeId),
          fetchForeignHere(supabase, storeId),
          fetchForeignSoldOutHere(supabase, storeId),
          fetchForeignToConfirm(supabase, storeId),
        ])
      : [{}, [], [], new Set<string>()];
    setForeignToConfirm(toConfirm);
    // Las dos listas no se pisan (stock > 0 / stock <= 0); por si acaso, sin repetir.
    const seen = new Set(withStock.map(f => f.id));
    const foreign = [...withStock, ...soldOut.filter(f => !seen.has(f.id))];
    setAwayByProduct(away);
    setForeignProducts(foreign.map(f => ({
      ...f,
      created_at: null,
      label_printed_at: null,
      foreign: true,
    })));
    // Su modelo es de la otra tienda: se lee aparte (fetchGroups trae solo los
    // de esta) para mostrar la pieza dentro de él, marcada «De <tienda>».
    const gids = [...new Set(foreign.map(f => f.parent_group_id).filter((g): g is string => !!g))];
    const names: Record<string, { name: string; category: string }> = {};
    for (let i = 0; i < gids.length; i += 100) {
      const { data } = await supabase.from('product_groups').select('id, name, category').in('id', gids.slice(i, i + 100));
      for (const g of (data ?? []) as { id: string; name: string; category: string }[]) names[g.id] = { name: g.name, category: g.category };
    }
    setForeignGroups(names);
  }

  async function refreshInventory(storeId: string) {
    await Promise.all([fetchProducts(storeId), fetchGroups(storeId), fetchTransfersInfo(storeId)]);
  }

  const openTransferHistory = async () => {
    setHistoryOpen(true);
    setHistoryLoading(true);
    setHistoryError(null);
    const { rows, error } = await fetchTransferHistory(supabase, 100);
    setHistoryRows(rows);
    setHistoryError(error);
    setHistoryLoading(false);
  };

  // Al cambiar la tienda de operación: reseteamos la vista a esa tienda y recargamos catálogos.
  useEffect(() => {
    setIsModalOpen(false);
    resetFormSession();
    setSelectedProduct(null);
    if (currentStore) {
      loadStores();
      setViewStoreId(currentStore.id);
    } else {
      setProducts([]);
    }
  }, [currentStore?.id]);

  // Cargar el inventario de la tienda que se está viendo.
  useEffect(() => {
    if (viewStoreId) refreshInventory(viewStoreId);
  }, [viewStoreId]);

  // ¿Tiene esta tienda el precio por modelo encendido? Mientras se lee, no.
  useEffect(() => {
    setModelPriceOn(false);
    if (!viewStoreId) return;
    let cancelled = false;
    fetchModelPriceEnabled(supabase, viewStoreId).then(on => { if (!cancelled) setModelPriceOn(on); });
    return () => { cancelled = true; };
  }, [viewStoreId]);

  // Cualquier cambio de búsqueda/filtro/orden/tienda vuelve a la primera página.
  useEffect(() => {
    setPage(1);
  }, [searchTerm, stockFilter, categoryFilter, sortKey, sortDir, viewStoreId]);

  // Si la búsqueda encuentra una variante, expandimos su grupo automáticamente
  // para que las hermanas (y el padre) se vean sin un clic extra.
  useEffect(() => {
    const term = normalizeSearch(searchTerm);
    if (term.length < 2) return;
    const matched = products.filter(p =>
      p.parent_group_id && (normalizeSearch(p.name).includes(term) || normalizeSearch(p.sku_barcode).includes(term))
    );
    if (matched.length === 0) return;
    setExpandedGroups(prev => {
      const next = new Set(prev);
      matched.forEach(p => next.add(p.parent_group_id as string));
      return next;
    });
  }, [searchTerm, products]);

  // Al cambiar de tienda, el filtro de categoría vuelve a "Todas" (cada tienda
  // tiene su propio surtido de categorías).
  useEffect(() => {
    setCategoryFilter('all');
    setFiltersOpen(false);
  }, [viewStoreId]);

  // Al seleccionar un producto: el nombre de promoción arranca con el nombre
  // del producto y el descuento se reinicia (opcional, 0 = sin descuento).
  useEffect(() => {
    if (selectedProduct) {
      setPromoName(selectedProduct.name);
      setDiscountPercent(0);
    }
  }, [selectedProduct?.id]);

  // Manejador dinámico para abrir el formulario asignando los valores por defecto requeridos
  const handleOpenAddModal = () => {
    resetFormSession();
    setEditingProduct(null);
    setFormError(null);
    setHasVariants(false);
    setVariantRows([]);

    reset({
      sku_barcode: '',
      name: '',
      category: defaultCategoryForStore(effectiveStore?.name || currentStore?.name || ''),
      price: 0,
      stock: 1, // stock inicial por defecto
      owner_store_id: viewStoreId || currentStore?.id || '', // default: la tienda que se está viendo
      talla: '',
      color: '',
    });
    setIsModalOpen(true);
  };

  // Una fila de producto por crear (standalone o variante hija de un grupo).
  type NewProductRow = {
    sku_barcode: string; name: string; category: string; price: number;
    talla: string; color: string; stock: number; ownerStoreId: string; parentGroupId?: string | null;
  };
  type CreateResult = {
    id?: string;           // el producto (si quedó creado)
    sku: string;           // el código con el que quedó (o con el que falló)
    error: string | null;
    duplicateSku?: boolean; // la base rechazó el código: ya lo tiene otro producto
    created?: boolean;      // el producto existe (aunque haya fallado su stock)
  };

  // Stock inicial de un producto recién creado, en su tienda dueña. Es un
  // valor ABSOLUTO (lo mismo que se hacía siempre al crear).
  async function setInitialStock(productId: string, row: Pick<NewProductRow, 'sku_barcode' | 'stock' | 'ownerStoreId'>): Promise<string | null> {
    if (row.stock <= 0) return null;
    const fail = (error: { message?: string } | null) =>
      `Producto "${row.sku_barcode}" creado, pero no se pudo cargar el stock inicial: ${errText(error)}`;
    try {
      if (isRestocker) {
        const { error } = await supabase.rpc('restock_stock', {
          p_product_id: productId,
          p_store_id: row.ownerStoreId,
          p_new_stock: row.stock,
        }).abortSignal(saveSignal());
        if (error) return fail(error);
      } else {
        const { error: stockError } = await supabase
          .from('store_stock')
          .upsert({ product_id: productId, store_id: row.ownerStoreId, stock: row.stock }, { onConflict: 'product_id, store_id' })
          .abortSignal(saveSignal());
        if (stockError) return fail(stockError);
      }
    } catch (e) {
      return fail(e as Error);
    }
    return null;
  }

  // Para un producto que ya existía (lo creó un intento anterior): carga el
  // stock pedido SOLO si sigue en 0. Si ya tiene, no se pisa (pudo venderse).
  async function ensureInitialStock(productId: string, row: Pick<NewProductRow, 'sku_barcode' | 'stock' | 'ownerStoreId'>): Promise<string | null> {
    if (row.stock <= 0) return null;
    try {
      const { data, error } = await supabase
        .from('store_stock')
        .select('stock')
        .eq('product_id', productId)
        .eq('store_id', row.ownerStoreId)
        .abortSignal(saveSignal())
        .maybeSingle();
      if (error) return `Producto "${row.sku_barcode}" creado, pero no se pudo comprobar su stock: ${errText(error)}`;
      if (Number((data as { stock?: number } | null)?.stock ?? 0) !== 0) return null;
    } catch (e) {
      return `Producto "${row.sku_barcode}" creado, pero no se pudo comprobar su stock: ${errText(e as Error)}`;
    }
    return setInitialStock(productId, row);
  }

  // Crea UNA fila de producto + su stock inicial en la tienda dueña. La usan
  // el alta simple, el alta "con variantes" (una llamada por fila de la tabla
  // embebida) y "Agregar variante", siempre a través de insertResolvingDup.
  async function createProductRow(row: NewProductRow): Promise<CreateResult> {
    let newProduct: { id: string } | null = null;
    let productError: { code?: string; message?: string } | null = null;
    try {
      const res = await supabase
        .from('products')
        .insert([{
          sku_barcode: row.sku_barcode,
          name: row.name,
          category: row.category,
          price: row.price,
          is_active: true,
          owner_store_id: row.ownerStoreId,
          talla: row.talla.trim() ? row.talla.trim() : null,
          color: row.color.trim() ? row.color.trim() : null,
          parent_group_id: row.parentGroupId ?? null,
        }])
        .select('id')
        .abortSignal(saveSignal())
        .single();
      newProduct = res.data as { id: string } | null;
      productError = res.error;
    } catch (e) {
      productError = { message: (e as Error)?.message };
    }

    if (productError || !newProduct) {
      if (productError?.code === '23505') {
        return { sku: row.sku_barcode, error: `⚠️ Ya existe un producto con el código "${row.sku_barcode}".`, duplicateSku: true };
      }
      return { sku: row.sku_barcode, error: 'Error al crear producto: ' + errText(productError) };
    }

    const stockError = await setInitialStock(newProduct.id, row);
    return { id: newProduct.id, sku: row.sku_barcode, error: stockError, created: true };
  }

  // ¿Quién tiene este código? undefined = no se pudo leer.
  async function lookupSku(code: string): Promise<ExistingSku | null | undefined> {
    try {
      const { data, error } = await supabase
        .from('products')
        .select('id, name, talla, color, owner_store_id, parent_group_id')
        .eq('sku_barcode', code)
        .abortSignal(saveSignal())
        .maybeSingle();
      if (error) return undefined;
      return (data as ExistingSku | null) ?? null;
    } catch {
      return undefined;
    }
  }

  // Crea la fila y resuelve el "ya existe un producto con el código" (23505).
  // Se mira quién tiene el código:
  //
  //  - Es lo mismo que intentábamos crear (`isSame`: mismo modelo y talla, o
  //    el mismo producto suelto): lo creó un intento nuestro cuya respuesta no
  //    llegó, o que el navegador reenvió por su cuenta tras un corte (Chrome lo
  //    hace, se vio al probar). Cuenta como creado, y se le carga el stock si
  //    quedó en 0. Con un código automático basta que coincida: nadie más pudo
  //    sacar ese número al azar para esa misma talla. Con uno escaneado, además
  //    tiene que haberlo mandado este formulario.
  //  - Es otro producto (o no se pudo leer y este formulario nunca lo había
  //    mandado): fue un choque del número al azar. Si es automático se cambia
  //    por otro comprobado y se reintenta una vez; si lo escanearon, el error
  //    de siempre.
  //  - Nadie lo tiene, o no se pudo leer un código ya mandado: el error de
  //    siempre.
  //
  // Nunca se cambia un código que el usuario escaneó o escribió.
  async function insertResolvingDup(
    row: NewProductRow,
    auto: { prefix: string; slot: string } | null,
    isSame: (p: ExistingSku) => boolean,
  ): Promise<CreateResult> {
    let current = row;
    let res: CreateResult = { sku: row.sku_barcode, error: null };
    for (let attempt = 0; attempt < 2; attempt++) {
      const sentBefore = sentCodesRef.current.has(current.sku_barcode);
      sentCodesRef.current.add(current.sku_barcode);
      res = await createProductRow(current);
      if (!res.duplicateSku) return res;

      const owner = await lookupSku(current.sku_barcode); // undefined = no se pudo leer
      if (owner && isSame(owner) && (auto || sentBefore)) {
        const stockError = await ensureInitialStock(owner.id, current);
        return { id: owner.id, sku: current.sku_barcode, error: stockError, created: true };
      }
      const ajeno = owner ? true : owner === undefined && !sentBefore;
      if (!ajeno || !auto || attempt > 0) return res;
      forgetAutoSku(auto.prefix, auto.slot);
      current = { ...current, sku_barcode: await reserveAutoSku(auto.prefix, auto.slot) };
    }
    return res;
  }

  // --- Vincular un producto suelto existente a un producto padre ---------
  const openLinkModal = (product: Product) => {
    setLinkingProduct(product);
    setLinkMode('new');
    setLinkGroupSearch('');
    setLinkNewGroupName(product.name);
    setLinkError(null);
  };
  const closeLinkModal = () => {
    setLinkingProduct(null);
    setLinkError(null);
    setLinkSubmitting(false);
  };
  const matchingGroups = linkGroupSearch.trim()
    ? groups.filter(g => normalizeSearch(g.name).includes(normalizeSearch(linkGroupSearch)))
    : groups;

  const handleLinkExisting = async (groupId: string, groupName: string) => {
    if (!linkingProduct) return;
    if (!window.confirm(`¿Vincular "${linkingProduct.name}" (${linkingProduct.sku_barcode}) a "${groupName}"?`)) return;
    setLinkSubmitting(true);
    setLinkError(null);
    const { error } = await supabase
      .from('products')
      .update({ parent_group_id: groupId })
      .eq('id', linkingProduct.id);
    setLinkSubmitting(false);
    if (error) { setLinkError('No se pudo vincular: ' + error.message); return; }
    closeLinkModal();
    refreshInventory(viewStoreId);
  };

  const handleLinkCreateNew = async () => {
    if (!linkingProduct) return;
    if (!linkNewGroupName.trim()) { setLinkError('Ponle un nombre al producto padre.'); return; }
    if (!window.confirm(`¿Crear el producto padre "${linkNewGroupName.trim()}" y vincular "${linkingProduct.name}" (${linkingProduct.sku_barcode})?`)) return;
    setLinkSubmitting(true);
    setLinkError(null);
    const { data: newGroup, error: groupError } = await supabase
      .from('product_groups')
      .insert([{
        name: linkNewGroupName.trim(),
        category: linkingProduct.category,
        default_price: linkingProduct.price,
        owner_store_id: linkingProduct.owner_store_id ?? viewStoreId,
        is_active: true,
      }])
      .select('id')
      .single();
    if (groupError || !newGroup) {
      setLinkSubmitting(false);
      setLinkError('No se pudo crear el producto padre: ' + groupError?.message);
      return;
    }
    const { error: linkErr } = await supabase
      .from('products')
      .update({ parent_group_id: newGroup.id })
      .eq('id', linkingProduct.id);
    setLinkSubmitting(false);
    if (linkErr) { setLinkError('Grupo creado, pero no se pudo vincular el producto: ' + linkErr.message); return; }
    closeLinkModal();
    refreshInventory(viewStoreId);
  };

  // --- Editar el nombre de un producto padre --------------------------------
  const openEditGroupModal = (group: ProductGroup) => {
    setEditingGroup(group);
    setEditGroupName(group.name);
    setEditGroupError(null);
  };
  const closeEditGroupModal = () => {
    setEditingGroup(null);
    setEditGroupError(null);
    setEditGroupSubmitting(false);
  };
  const handleSaveGroupName = async () => {
    if (!editingGroup) return;
    const newName = editGroupName.trim();
    if (!newName) { setEditGroupError('El nombre no puede quedar vacío.'); return; }
    setEditGroupSubmitting(true);
    setEditGroupError(null);
    const { error } = await supabase
      .from('product_groups')
      .update({ name: newName })
      .eq('id', editingGroup.id);
    if (error) {
      setEditGroupSubmitting(false);
      setEditGroupError('No se pudo guardar: ' + error.message);
      return;
    }

    // Y sus variantes. Antes esto no se hacía, y el nombre del modelo y el de
    // sus productos se separaban: el inventario mostraba el nombre nuevo
    // (sale del modelo) pero la caja, las etiquetas, Consultar precio y los
    // reportes seguían mostrando el viejo (sale de cada producto). Buscar el
    // nombre nuevo tampoco encontraba nada.
    //
    // Se renombran también las desactivadas, para que no queden a medio camino
    // si algún día se reactivan.
    const { error: hijosError } = await supabase
      .from('products')
      .update({ name: newName })
      .eq('parent_group_id', editingGroup.id);
    setEditGroupSubmitting(false);
    if (hijosError) {
      setEditGroupError(
        'El modelo se renombró, pero sus variantes se quedaron con el nombre anterior: ' +
        hijosError.message + '. Vuelve a guardar para reintentarlo.'
      );
      refreshInventory(viewStoreId);
      return;
    }
    closeEditGroupModal();
    refreshInventory(viewStoreId);
  };

  // --- Precio por modelo (💲) ------------------------------------------------
  // Las variantes que cambia el RPC: las activas de esta tienda con ese modelo.
  // `products` es el catálogo COMPLETO de la tienda (no la página visible ni
  // lo filtrado), así que la lista y el conteo son los mismos que toca el RPC.
  const modelPriceVariants = modelPriceGroup
    ? sortVariants(products.filter(p => p.parent_group_id === modelPriceGroup.id))
    : [];
  const round2 = (n: number) => Math.round((n || 0) * 100) / 100;
  const modelPriceList = [...new Set(modelPriceVariants.map(v => round2(v.price)))];
  // Las variantes no tienen el mismo precio: alerta y se elige cómo cambiar.
  const modelPriceMixed = modelPriceList.length > 1;
  const modelPriceHighest = modelPriceList.length ? Math.max(...modelPriceList) : 0;
  const modelPriceEffMode: ModelPriceMode = modelPriceMixed ? modelPriceMode : 'same';
  const modelPriceNum = modelPriceValue === '' ? NaN : Number(modelPriceValue);
  const modelPriceValid = Number.isFinite(modelPriceNum)
    && (modelPriceEffMode === 'same' ? modelPriceNum > 0 : round2(modelPriceNum) !== 0);
  const modelPricePreview = modelPriceVariants.map(v => {
    const before = round2(v.price);
    const after = modelPriceValid ? newPriceFor(v.price, modelPriceEffMode, modelPriceNum) : before;
    return { v, before, after };
  });
  const modelPriceChanged = modelPricePreview.filter(r => r.after !== r.before);
  const modelPriceDown = modelPriceChanged.filter(r => r.after < r.before).length;
  const modelPriceBad = modelPricePreview.some(r => r.after <= 0);
  const modelPriceBlocked = modelPriceRaiseOnly && modelPriceDown > 0;
  const modelPriceCanSave = modelPriceValid && !modelPriceBad && !modelPriceBlocked
    && modelPriceChanged.length > 0 && !modelPriceSaving;
  // "Sube $5.00 en las 6": solo si todas las que cambian cambian lo mismo.
  const modelPriceDiffs = [...new Set(modelPriceChanged.map(r => round2(r.after - r.before)))];
  const modelPriceProblem = !modelPriceValid
    ? (modelPriceValue === '' ? null
      : modelPriceEffMode === 'same' ? 'El precio tiene que ser mayor que $0.' : 'Escribe cuánto sumar.')
    : modelPriceBad ? 'Algún precio quedaría en $0 o menos.'
    : modelPriceBlocked
      ? (modelPriceEffMode === 'same'
        ? `Solo se puede subir: el mínimo es $${modelPriceHighest.toFixed(2)}.`
        : 'Solo se puede subir: escribe un número mayor que 0.')
    : null;

  const openModelPriceModal = (group: ProductGroup) => {
    // Con un solo precio, el campo trae el de hoy (se escribe encima). Con
    // precios distintos, vacío: si trajera el más alto, un Enter sin querer
    // ya igualaría las más baratas.
    const distinct = new Set(products.filter(p => p.parent_group_id === group.id).map(v => round2(v.price)));
    setModelPriceGroup(group);
    setModelPriceMode('same');
    setModelPriceValue(distinct.size === 1 ? [...distinct][0] : '');
    setModelPriceError(null);
    setModelPriceSaving(false);
  };
  const closeModelPriceModal = () => {
    setModelPriceGroup(null);
    setModelPriceError(null);
    setModelPriceSaving(false);
  };
  const chooseModelPriceMode = (mode: ModelPriceMode) => {
    if (mode === modelPriceMode) return;
    setModelPriceMode(mode);
    setModelPriceValue('');
    setModelPriceError(null);
  };
  const handleSaveModelPrice = async () => {
    if (!modelPriceGroup || !modelPriceCanSave) return;
    setModelPriceSaving(true);
    setModelPriceError(null);
    const res = await setModelPrice(
      supabase, modelPriceGroup.id, modelPriceEffMode, round2(modelPriceNum), modelPriceVariants.length,
    );
    setModelPriceSaving(false);
    if ('error' in res) {
      setModelPriceError(res.error);
      // Alguien agregó o quitó una variante: se recarga para que la lista sea la real.
      if (res.modelChanged) refreshInventory(viewStoreId);
      return;
    }
    closeModelPriceModal();
    refreshInventory(viewStoreId);
  };

  // --- Agregar una variante nueva a un producto padre ya existente ---------
  const openAddVariantModal = (group: ProductGroup) => {
    resetFormSession();
    setAddingVariantGroup(group);
    setAddVariantSku('');
    setAddVariantTalla('');
    setAddVariantColor('');
    setAddVariantStock(0);
    setAddVariantPrice(group.default_price);
    setAddVariantError(null);
  };
  const closeAddVariantModal = () => {
    resetFormSession();
    setAddingVariantGroup(null);
    setAddVariantError(null);
    setAddVariantSubmitting(false);
  };
  // Cancelar / ✕: no mientras guarda (la grabación termina en esta ventana).
  const requestCloseAddVariantModal = () => {
    if (savingRef.current) return;
    closeAddVariantModal();
  };
  const handleAddVariantSubmit = async () => {
    if (!addingVariantGroup || savingRef.current) return;
    savingRef.current = true;
    setAddVariantSubmitting(true);
    setAddVariantError(null);
    try {
      const group = addingVariantGroup;

      // Esa talla y color ya existen en este modelo. Es la via lenta del
      // duplicado: no un doble clic, sino volver a agregar dias despues una
      // variante que ya estaba. Quedaban dos filas identicas con codigos
      // distintos y el stock repartido entre las dos.
      const claveNueva = variantKey(addVariantTalla, addVariantColor);
      const repetida = products.find(
        pr => pr.parent_group_id === group.id && variantKey(pr.talla, pr.color) === claveNueva,
      );
      if (repetida) {
        const etiqueta = formatVariant(addVariantTalla, addVariantColor) || 'sin talla ni color';
        setAddVariantError(
          `Este modelo ya tiene esa variante (${etiqueta}), con el código ${repetida.sku_barcode}. ` +
          'Si quieres sumarle unidades, edítala y repón su stock en vez de agregarla otra vez.'
        );
        return;
      }

      const targetStore = stores.find(s => s.id === group.owner_store_id) ?? currentStore;
      const manual = addVariantSku.trim();
      const prefix = targetStore ? storePrefix(targetStore.name) : null;
      let sku = manual;
      if (!sku && prefix) {
        sku = await reserveAutoSku(prefix, 'addvariant');
      }

      // Antes, si el código al azar chocaba con uno existente, volver a darle
      // a "Agregar variante" mandaba el mismo y fallaba siempre hasta cerrar.
      const { error } = await insertResolvingDup(
        {
          sku_barcode: sku,
          name: group.name,
          category: group.category,
          price: addVariantPrice === '' ? 0 : addVariantPrice,
          talla: addVariantTalla,
          color: addVariantColor,
          stock: addVariantStock === '' ? 0 : addVariantStock,
          ownerStoreId: group.owner_store_id,
          parentGroupId: group.id,
        },
        !manual && prefix ? { prefix, slot: 'addvariant' } : null,
        p => p.parent_group_id === group.id && variantKey(p.talla, p.color) === claveNueva,
      );

      if (error) { setAddVariantError(error); return; }
      closeAddVariantModal();
      setExpandedGroups(prev => new Set(prev).add(group.id));
      refreshInventory(viewStoreId);
    } finally {
      savingRef.current = false;
      setAddVariantSubmitting(false);
    }
  };

  // Una sola grabación a la vez (ver savingRef).
  const onSubmitProduct = async (data: ProductFormValues) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await saveProduct(data);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const saveProduct = async (data: ProductFormValues) => {
    if (!currentStore) return;
    setFormError(null);

    // Cajero (normal o reponedor): solo puede AUMENTAR el stock, nunca bajarlo.
    if (editingProduct && isCashier && data.stock < editingProduct.stock) {
      setFormError(`⚠️ Como cajero solo puedes aumentar el stock (actual: ${editingProduct.stock}).`);
      return;
    }

    // Cajero REPONEDOR editando: solo repone stock en la tienda que ve (cruza
    // tiendas vía RPC), sin tocar ningún otro dato del producto. Si además
    // tiene el permiso, puede SUBIR el precio, o también bajarlo con «Subir y
    // bajar» (otro RPC). El stock se escribe
    // solo si cambió: es un valor absoluto leído al abrir la lista, y subir
    // solo el precio no debe pisar una venta hecha entre tanto.
    if (editingProduct && editStockOnly) {
      const newPrice = Math.round((Number(data.price) || 0) * 100) / 100;
      const oldPrice = Math.round(editingProduct.price * 100) / 100;
      const priceChanged = raisingPrice && newPrice !== oldPrice;
      if (priceChanged && newPrice < oldPrice && !canLowerPrice) {
        setFormError(`No se puede bajar el precio: el mínimo es $${oldPrice.toFixed(2)}.`);
        return;
      }
      if (priceChanged) {
        const raised = await raiseProductPrice(supabase, editingProduct.id, newPrice);
        if ('error' in raised) {
          setFormError(raised.error);
          return;
        }
      }
      if (data.stock !== editingProduct.stock) {
        const { error } = await supabase.rpc('restock_stock', {
          p_product_id: editingProduct.id,
          p_store_id: viewStoreId,
          p_new_stock: data.stock,
        });
        if (error) {
          setFormError(priceChanged
            ? 'El precio se cambió, pero no se pudo reponer el stock: ' + error.message
            : 'No se pudo reponer el stock: ' + error.message);
          if (priceChanged) refreshInventory(viewStoreId);
          return;
        }
      }
      closeModal();
      refreshInventory(viewStoreId);
      return;
    }

    // En edición (owner / cajero normal), el producto pertenece a la tienda que se
    // ve (== su tienda de operación). En creación, la tienda dueña la elige el usuario.
    const targetStoreId = editingProduct ? viewStoreId : data.owner_store_id;
    const targetStore = stores.find(s => s.id === targetStoreId) ?? currentStore;

    // Al crear, la categoría debe estar disponible para la tienda dueña elegida
    // (el select ya la restringe; esto cubre cualquier estado intermedio).
    if (!editingProduct && !categoriesForStore(targetStore.name).includes(data.category)) {
      setFormError(`La categoría "${categoryLabel(data.category)}" no está disponible para ${targetStore.name}.`);
      return;
    }

    if (editingProduct) {
      // OJO: `sku_barcode` NO se manda acá. Cambiar el código de un producto que
      // ya está etiquetado en el piso de venta es una operación aparte, con su
      // propia confirmación y su propio RPC validado en el servidor
      // (set_product_barcode). Ver el botón "Cambiar código" del formulario.
      const { error: productError } = await supabase
        .from('products')
        .update({
          name: data.name,
          category: data.category,
          price: data.price,
          talla: data.talla?.trim() ? data.talla.trim() : null,
          color: data.color?.trim() ? data.color.trim() : null
        })
        .eq('id', editingProduct.id);

      if (productError) {
        if (productError.code === '23505') setFormError('⚠️ Ya existe un producto con este código.');
        else setFormError('Error al actualizar info global: ' + productError.message);
        return;
      }

      // El stock solo se escribe si el dueño lo cambió. Este formulario guarda
      // un valor ABSOLUTO leído cuando se cargó la lista: si entre tanto hubo
      // una venta o una transferencia, editar solo el precio la pisaba con el
      // número viejo. (upsert y no update: crea la fila si es un producto viejo.)
      if (data.stock !== editingProduct.stock) {
        const { error: stockError } = await supabase
          .from('store_stock')
          .upsert({
            product_id: editingProduct.id,
            store_id: targetStoreId,
            stock: data.stock
          }, { onConflict: 'product_id, store_id' });

        if (stockError) {
          setFormError('Error al actualizar el stock local: ' + stockError.message);
          return;
        }
      }

    } else if (hasVariants) {
      // MODO CREACIÓN CON VARIANTES: 1) crear el producto padre (grupo),
      // 2) crear una fila de producto por variante, vinculada al grupo.
      //
      // Si alguna talla falla, el formulario NO se cierra: queda con las que
      // faltaron y este mismo botón las crea en el MISMO modelo (savedModel),
      // sin crear otro. Antes salía un alert, el formulario se cerraba y había
      // que revisar a mano qué talla faltaba.
      const retry = savedModel;
      if (variantRows.length < (retry ? 1 : 2)) {
        setFormError(retry
          ? 'No queda ninguna talla por guardar: puedes cerrar el formulario.'
          : 'Agrega al menos 2 variantes, o desmarca "¿Este producto tiene variantes?".');
        return;
      }

      // Dos filas con la misma talla y color son dos productos que nadie va a
      // poder distinguir en el inventario. Es la via por la que aparecieron
      // varias tallas repetidas dentro de un mismo modelo. En el reintento,
      // tampoco puede repetir una talla que ya quedó guardada.
      const vistas = new Map<string, number>();
      for (const [i, v] of variantRows.entries()) {
        const k = variantKey(v.talla, v.color);
        const etiqueta = formatVariant(v.talla, v.color) || 'sin talla ni color';
        if (vistas.has(k)) {
          setFormError(
            `Las filas ${vistas.get(k)! + 1} y ${i + 1} tienen la misma talla y color (${etiqueta}). ` +
            'Deja una sola, o diferencialas.'
          );
          return;
        }
        if (retry && !v.productId && retry.savedKeys.includes(k)) {
          setFormError(
            `La fila ${i + 1} (${etiqueta}) ya quedó guardada en este modelo. ` +
            'Quítala, o cámbiale la talla o el color.'
          );
          return;
        }
        vistas.set(k, i);
      }

      let model: SavedModel;
      if (retry) {
        model = retry;
      } else {

        // Ya existe un modelo con ese nombre en esta tienda. Es exactamente lo
        // que pasa al guardar dos veces: como product_groups no tiene un UNIQUE,
        // la base aceptaba el segundo modelo sin chistar.
        //
        // Es un aviso, no una garantia: `groups` solo trae los modelos de la
        // tienda que se esta VIENDO, asi que si se crea para la otra tienda el
        // chequeo no encuentra nada y deja pasar. La defensa de verdad contra el
        // doble clic es el boton bloqueado y el codigo estable de arriba; el
        // UNIQUE en product_groups hay que agregarlo en la base, y no se puede
        // hasta limpiar los 7 modelos repetidos que ya existen.
        //
        // Solo cuentan los modelos que el usuario PUEDE VER. Un modelo cuyas
        // variantes se desactivaron todas no aparece en el inventario (la lista
        // se arma con los productos activos, no con los modelos), asi que
        // bloquear por su culpa seria un "ya existe" imposible de rastrear.
        const nombreNuevo = data.name.trim().toUpperCase();
        const yaExiste = groups.find(
          g => g.owner_store_id === targetStoreId &&
               g.name.trim().toUpperCase() === nombreNuevo &&
               products.some(pr => pr.parent_group_id === g.id),
        );
        if (yaExiste) {
          setFormError(
            `Ya existe un modelo llamado "${yaExiste.name}" en ${targetStore.name}. ` +
            'Si querías agregarle tallas, ciérralo acá y usa "Agregar variante" sobre ese modelo en el inventario.'
          );
          return;
        }
        let newGroup: { id: string } | null = null;
        let groupError: { message?: string } | null = null;
        try {
          const res = await supabase
            .from('product_groups')
            .insert([{
              name: data.name,
              category: data.category,
              default_price: data.price,
              owner_store_id: targetStoreId,
              is_active: true,
            }])
            .select('id')
            .abortSignal(saveSignal())
            .single();
          newGroup = res.data as { id: string } | null;
          groupError = res.error;
        } catch (e) {
          groupError = { message: (e as Error)?.message };
        }

        if (groupError || !newGroup) {
          setFormError('Error al crear el producto padre: ' + errText(groupError));
          return;
        }
        model = {
          groupId: newGroup.id,
          name: data.name,
          category: data.category,
          ownerStoreId: targetStoreId,
          storeName: targetStore.name,
          savedKeys: [],
          okCount: 0,
        };
      }

      // Todos los códigos automáticos que faltan, de una vez y comprobados.
      // Cada fila recuerda el suyo (por su `key`): un reintento manda los mismos.
      const groupId = model.groupId;
      const prefix = storePrefix(model.storeName);
      await reserveAutoSkus(
        prefix,
        variantRows.filter(v => !v.productId && !v.sku_barcode.trim()).map(v => v.key),
      );

      const failed: VariantRowInput[] = [];
      const problems: string[] = [];
      const newKeys: string[] = [];
      let okNow = 0;
      for (const v of variantRows) {
        const k = variantKey(v.talla, v.color);
        const etiqueta = formatVariant(v.talla, v.color) || 'sin talla ni color';
        const row: NewProductRow = {
          sku_barcode: v.sku_barcode.trim(),
          name: model.name,
          category: model.category,
          price: v.price === '' ? 0 : v.price,
          talla: v.talla,
          color: v.color,
          stock: v.stock === '' ? 0 : v.stock,
          ownerStoreId: model.ownerStoreId,
          parentGroupId: groupId,
        };

        if (v.productId) {
          // Se creó en un intento anterior pero sin stock: solo falta eso.
          const stockError = await ensureInitialStock(v.productId, { ...row, sku_barcode: v.savedSku ?? '' });
          if (stockError) { failed.push(v); problems.push(`${etiqueta}: ${stockError}`); }
          else okNow++;
          continue;
        }

        const manual = row.sku_barcode;
        if (!manual) row.sku_barcode = await reserveAutoSku(prefix, v.key);
        const res = await insertResolvingDup(
          row,
          manual ? null : { prefix, slot: v.key },
          p => p.parent_group_id === groupId && variantKey(p.talla, p.color) === k,
        );
        if (!res.error) {
          newKeys.push(k);
          okNow++;
        } else if (res.created && res.id) {
          // Creada, pero sin su stock: queda para el reintento, solo el stock.
          newKeys.push(k);
          failed.push({ ...v, productId: res.id, savedSku: res.sku });
          problems.push(`${etiqueta}: ${res.error}`);
        } else {
          failed.push(v);
          problems.push(`${etiqueta}: ${res.error}`);
        }
      }

      if (failed.length > 0) {
        const next: SavedModel = {
          ...model,
          savedKeys: [...model.savedKeys, ...newKeys],
          okCount: model.okCount + okNow,
        };
        setSavedModel(next);
        setVariantRows(failed);
        const otraTienda = next.ownerStoreId !== viewStoreId
          ? ` Es de ${next.storeName}: no aparece en la lista que estás viendo.`
          : '';
        const lista = '\n• ' + problems.join('\n• ');
        setFormError(next.okCount === 0 && next.savedKeys.length === 0
          ? `Se creó el modelo "${next.name}", pero no se pudo guardar ninguna de sus tallas:${lista}\n\n` +
            'Dale a "Guardar las tallas que faltan" para reintentar: se guardan en este mismo modelo. ' +
            `Si cierras sin guardarlas, el modelo queda vacío y no aparece en el inventario.${otraTienda}`
          : `Del modelo "${next.name}" ya quedaron guardadas ${next.okCount} de ${next.okCount + failed.length} tallas. ` +
            `${failed.length === 1 ? 'Falta esta' : `Faltan estas ${failed.length}`}:${lista}\n\n` +
            'Revísalas y dale a "Guardar las tallas que faltan": se guardan en este mismo modelo, sin crear otro.' +
            otraTienda
        );
        refreshInventory(viewStoreId);
        return;
      }
    } else {
      // MODO CREACIÓN: Insertar Producto Globalmente, atado a su tienda dueña.
      // SKU autogenerado con prefijo de la TIENDA dueña (JUG/ROP), no de la
      // categoría, comprobado y estable mientras el formulario siga abierto.
      const manual = data.sku_barcode?.trim() ?? '';
      const prefix = storePrefix(targetStore.name);
      const sku = manual || await reserveAutoSku(prefix, 'suelto');
      const { error } = await insertResolvingDup(
        {
          sku_barcode: sku,
          name: data.name,
          category: data.category,
          price: data.price,
          talla: data.talla ?? '',
          color: data.color ?? '',
          stock: data.stock,
          ownerStoreId: targetStoreId,
        },
        manual ? null : { prefix, slot: 'suelto' },
        p => !p.parent_group_id && p.owner_store_id === targetStoreId &&
             norm(p.name) === norm(data.name) && variantKey(p.talla, p.color) === variantKey(data.talla, data.color),
      );
      if (error) { setFormError(error); return; }
    }

    closeModal();
    refreshInventory(viewStoreId);
  };

  // --- Cambiar el código de barras -----------------------------------------
  const openBarcodeModal = (product: Product) => {
    setBarcodeTarget(product);
    setBarcodeValue('');
    setBarcodeError(null);
  };

  const closeBarcodeModal = () => {
    setBarcodeTarget(null);
    setBarcodeValue('');
    setBarcodeError(null);
    setBarcodeSaving(false);
  };

  const submitBarcodeChange = async () => {
    if (!barcodeTarget) return;
    const nuevo = barcodeValue.trim();
    if (!nuevo) {
      setBarcodeError('Escribe o escanea el código nuevo.');
      return;
    }
    if (nuevo === barcodeTarget.sku_barcode) {
      closeBarcodeModal();
      return;
    }

    setBarcodeSaving(true);
    setBarcodeError(null);
    const { error } = await supabase.rpc('set_product_barcode', {
      p_product_id: barcodeTarget.id,
      p_new_sku: nuevo,
    });
    setBarcodeSaving(false);

    if (error) {
      setBarcodeError(barcodeErrorMessage(error));
      return;
    }

    // El código nuevo se refleja al instante en la lista, en el producto
    // seleccionado (para que "Imprimir Etiqueta" salga ya con el nuevo) y en el
    // formulario de edición si está abierto.
    setProducts(prev => prev.map(pr => (pr.id === barcodeTarget.id ? { ...pr, sku_barcode: nuevo } : pr)));
    setSelectedProduct(prev => (prev && prev.id === barcodeTarget.id ? { ...prev, sku_barcode: nuevo } : prev));
    setEditingProduct(prev => (prev && prev.id === barcodeTarget.id ? { ...prev, sku_barcode: nuevo } : prev));
    setValue('sku_barcode', nuevo);
    closeBarcodeModal();
    refreshInventory(viewStoreId);
  };

  const handleDelete = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if (window.confirm('¿Estás seguro de que deseas eliminar este producto de TODAS las sucursales?')) {
      const { error } = await supabase
        .from('products')
        .update({ is_active: false })
        .eq('id', id);

      if (error) {
        alert('Error al eliminar el producto: ' + error.message);
        return;
      }
      if (selectedProduct?.id === id) setSelectedProduct(null);
      refreshInventory(viewStoreId);
    }
  };

  // Quita una variante de su grupo (vuelve a ser un producto suelto). No
  // borra ni desactiva nada, solo limpia el vínculo.
  const handleUnlinkVariant = async (e: React.MouseEvent, product: Product) => {
    e.stopPropagation();
    if (!window.confirm(`¿Desvincular "${product.name}" (${product.sku_barcode}) de su producto padre?`)) return;
    const { error } = await supabase
      .from('products')
      .update({ parent_group_id: null })
      .eq('id', product.id);
    if (error) { alert('No se pudo desvincular: ' + error.message); return; }
    refreshInventory(viewStoreId);
  };

  // Elimina un grupo: los hijos vuelven a ser productos sueltos (no se
  // borra ni desactiva ninguno), y el grupo queda inactivo.
  // --- Desactivar VARIOS productos a la vez ---------------------------------
  //
  // El botón de la fila desactiva uno; esto hace lo mismo con una selección.
  // Nació para limpiar los productos repetidos del 26-sep, donde hay que
  // apagar decenas de fichas.
  //
  // OJO con lo que significa desactivar: la ficha desaparece del inventario
  // CON TODO SU STOCK (la carga filtra por is_active = true) y desde el POS no
  // hay forma de reactivarla. Sus ventas sí se conservan: la fila nunca se
  // borra, así que el historial nunca se descuadra. Por eso el modal de
  // confirmación insiste en el stock y no en el historial.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkAceptaStock, setBulkAceptaStock] = useState(false);

  const toggleSelected = (ids: string[], on: boolean) =>
    setSelectedIds(prev => {
      const next = new Set(prev);
      for (const id of ids) { if (on) next.add(id); else next.delete(id); }
      return next;
    });
  const isSelected = (id: string) => selectedIds.has(id);
  const clearSelection = () => setSelectedIds(new Set());

  const closeBulk = () => {
    setBulkOpen(false);
    setBulkError(null);
    setBulkBusy(false);
    setBulkAceptaStock(false);
  };

  const handleBulkDeactivate = async () => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    setBulkBusy(true);
    setBulkError(null);

    // Por lotes: PostgREST mete los ids en la URL y con cientos de UUID se
    // pasa del largo máximo. Cada lote es UNA sentencia, así que dentro del
    // lote no puede quedar nada a medias.
    const LOTE = 100;
    let hechos = 0;
    for (let i = 0; i < ids.length; i += LOTE) {
      const trozo = ids.slice(i, i + LOTE);
      const { error } = await supabase.from('products').update({ is_active: false }).in('id', trozo);
      if (error) {
        setBulkBusy(false);
        setBulkError(
          `Se desactivaron ${hechos} de ${ids.length} productos y el resto no. ` +
          'Cierra, refresca el inventario y vuelve a seleccionar los que queden. Detalle: ' + error.message
        );
        refreshInventory(viewStoreId);
        return;
      }
      hechos += trozo.length;
    }

    // Un modelo que se queda sin ninguna variante activa es justo el "modelo
    // fantasma" que ensucia el inventario, así que se apaga también.
    const apagados = new Set(ids);
    const gruposVacios = [...new Set(products.filter(p => p.parent_group_id && apagados.has(p.id))
                                             .map(p => p.parent_group_id as string))]
      .filter(gid => products.filter(p => p.parent_group_id === gid).every(p => apagados.has(p.id)));
    if (gruposVacios.length > 0) {
      await supabase.from('product_groups').update({ is_active: false }).in('id', gruposVacios);
    }

    setBulkBusy(false);
    closeBulk();
    clearSelection();
    setSelectedProduct(prev => (prev && apagados.has(prev.id) ? null : prev));
    refreshInventory(viewStoreId);
  };

  const handleDeleteGroup = async (e: React.MouseEvent, groupId: string, childIds: string[]) => {
    e.stopPropagation();
    if (!window.confirm('¿Eliminar este producto padre? Sus variantes NO se borran, solo dejan de estar agrupadas.')) return;
    const { error: unlinkError } = await supabase
      .from('products')
      .update({ parent_group_id: null })
      .in('id', childIds);
    if (unlinkError) { alert('No se pudo desagrupar las variantes: ' + unlinkError.message); return; }
    const { error: groupError } = await supabase
      .from('product_groups')
      .update({ is_active: false })
      .eq('id', groupId);
    if (groupError) { alert('Variantes desagrupadas, pero no se pudo desactivar el grupo: ' + groupError.message); }
    refreshInventory(viewStoreId);
  };

  const handleEdit = (e: React.MouseEvent, product: Product) => {
    e.stopPropagation();
    resetFormSession();
    setEditingProduct(product);
    setFormError(null);
    reset({
      sku_barcode: product.sku_barcode,
      name: product.name,
      category: product.category as ProductFormValues['category'],
      price: product.price,
      stock: product.stock,
      owner_store_id: product.owner_store_id ?? currentStore?.id ?? '',
      talla: product.talla ?? '',
      color: product.color ?? '',
    });
    setIsModalOpen(true);
  };

  const closeModal = () => {
    // Los códigos autogenerados solo valen mientras el formulario está
    // abierto: al cerrarlo, la próxima alta arranca con códigos nuevos.
    resetFormSession();
    setIsModalOpen(false);
    setEditingProduct(null);
    setFormError(null);
    setHasVariants(false);
    setVariantRows([]);
    reset({ sku_barcode: '', name: '', category: defaultCategoryForStore(currentStore?.name ?? ''), price: 0, stock: 0, owner_store_id: currentStore?.id ?? '', talla: '', color: '' });
  };

  // Cancelar / ✕: no mientras guarda (la grabación termina en esta ventana).
  // Si el alta con variantes quedó a medias, se refresca para que se vea lo
  // que sí se guardó.
  const requestCloseModal = () => {
    if (savingRef.current) return;
    const quedoAMedias = !!savedModel;
    closeModal();
    if (quedoAMedias) refreshInventory(viewStoreId);
  };

  const LOW_STOCK_THRESHOLD = 5; // ajústalo a tu realidad

const handleExportCSV = async () => {
  if (products.length === 0 || !currentStore) return;

  const workbook = new ExcelJS.Workbook();
  const ws = workbook.addWorksheet('Inventario', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const groupsById = new Map(groups.map(g => [g.id, g] as const));

  ws.columns = [
    { header: 'SKU',                          key: 'sku',      width: 18 },
    { header: 'Nombre',                       key: 'nombre',   width: 36 },
    { header: 'Producto padre',               key: 'padre',    width: 28 },
    { header: 'Talla/Color',                  key: 'variante', width: 18 },
    { header: 'Categoría',                    key: 'categoria', width: 16 },
    { header: 'Precio',                       key: 'precio',   width: 14, style: { numFmt: '"$"#,##0.00' } },
    { header: `Stock (${effectiveStore?.name ?? currentStore.name})`, key: 'stock', width: 18 },
    { header: 'Valor inventario',             key: 'valor',    width: 18, style: { numFmt: '"$"#,##0.00' } },
  ];

  // --- Header ---
  const headerRow = ws.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
  headerRow.height = 22;
  headerRow.eachCell(cell => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
  });

  let totalUnidades = 0;
  let totalValor = 0;

  // Incluye lo traído de la otra tienda (marcado): el total es lo que hay en los estantes.
  [...products, ...foreignProducts].forEach(p => {
    const stock = Number(p.stock) || 0;
    const precio = Number(p.price) || 0;
    const valor = precio * stock;
    totalUnidades += stock;
    totalValor += valor;

    const row = ws.addRow({
      sku: p.sku_barcode,
      nombre: p.foreign ? `${p.name} (de ${stores.find(st => st.id === p.owner_store_id)?.name ?? 'la otra tienda'})` : p.name,
      padre: p.parent_group_id ? (groupsById.get(p.parent_group_id)?.name ?? '') : '',
      variante: variantLabel(p.talla, p.color),
      categoria: categoryLabel(p.category),
      precio,           // número real → Excel formatea
      stock,
      valor,
    });

    // Resaltar stock bajo
    if (stock <= LOW_STOCK_THRESHOLD) {
      row.getCell('stock').fill = {
        type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' }, // red-100
      };
      row.getCell('stock').font = { color: { argb: 'FFB91C1C' }, bold: true }; // red-700
    }
  });

  // --- Totales ---
  const totalRow = ws.addRow({
    nombre: 'TOTAL',
    stock: totalUnidades,
    valor: totalValor,
  });
  totalRow.font = { bold: true };
  totalRow.eachCell(cell => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  });

  ws.autoFilter = { from: 'A1', to: 'H1' };

  // --- Descarga ---
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `inventario_${(effectiveStore?.name ?? currentStore.name).replace(/\s+/g, '_').toLowerCase()}.xlsx`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
};

  // Imprimir etiqueta: además de abrir el diálogo, registra el clic en la BD
  // (products.label_printed_at). Con eso el producto deja de ser "Nuevo".
  const handlePrint = async () => {
    if (!selectedProduct) return alert('Selecciona un producto primero');

    const { id, label_printed_at } = selectedProduct;
    const firstPrint = !label_printed_at;

    if (firstPrint) {
      // Optimista: el badge "Nuevo" desaparece de inmediato.
      const printedAt = new Date().toISOString();
      setProducts(prev => prev.map(p => (p.id === id ? { ...p, label_printed_at: printedAt } : p)));
      setSelectedProduct(prev => (prev && prev.id === id ? { ...prev, label_printed_at: printedAt } : prev));
    }

    window.print();

    if (firstPrint) {
      const { error } = await supabase.rpc('mark_label_printed', { p_product_id: id });
      // Si falla (p. ej. SQL sin aplicar), el próximo refresco remuestra el badge.
      if (error) console.error('No se pudo registrar la impresión de etiqueta:', error);
    }
  };

  // Umbral de "stock bajo" de la tienda que se está viendo (juguetería: 1; resto: 2).
  const lowStockMax = lowStockMaxFor(effectiveStore?.name ?? currentStore?.name);

  // Ventana de reponer con permiso de precios: cuánto sube (o baja, con «Subir
  // y bajar»), o si se pasó para abajo sin poder (en rojo y con Guardar
  // bloqueado).
  const typedPrice = raisingPrice ? Math.round((Number(watch('price')) || 0) * 100) / 100 : 0;
  const basePrice = editingProduct ? Math.round(editingProduct.price * 100) / 100 : 0;
  const priceTooLow = raisingPrice && !canLowerPrice && typedPrice < basePrice;
  const priceRise = raisingPrice ? Math.round((typedPrice - basePrice) * 100) / 100 : 0;

  // --- Resumen (sobre TODO el inventario de la tienda, ignora búsqueda/filtro) ---
  // Productos, unidades y valor cuentan también lo de la otra tienda que se ve
  // en la tabla (lo traído suma lo que hay en los estantes; lo vendido aquí
  // está en 0 y solo suma como producto). Stock bajo, solo lo propio. Agotados,
  // lo propio y lo de la otra tienda que llegó, se vendió aquí y quedó en 0
  // (pedido del dueño, 2026-11-04: «como si se vendiera», para tener constancia).
  const totalProducts = products.length + foreignProducts.length;
  const totalUnits = [...products, ...foreignProducts].reduce((sum, p) => sum + (p.stock || 0), 0);
  const totalCost = [...products, ...foreignProducts].reduce((sum, p) => sum + (p.price || 0) * (p.stock || 0), 0);
  const lowCount = products.filter(p => isLow(p.stock, lowStockMax)).length;
  const outCount = products.filter(p => isOut(p.stock)).length + foreignProducts.filter(p => isOut(p.stock)).length;

  // --- Ajuste masivo de precios: vista previa ---
  // Se calcula sobre `products` (el catálogo COMPLETO de la tienda ya paginado,
  // no la página visible de la tabla), así que el conteo y los totales que se
  // muestran son los mismos que va a tocar el RPC.
  const priceSignedPercent = (Number(pricePercent) || 0) * (priceDirection === 'down' ? -1 : 1);
  // Misma fórmula que db/bulk_price_update.sql, para que la vista previa no mienta.
  const previewPrice = (price: number) => {
    const step = priceRoundTo > 0 ? priceRoundTo : 0.01;
    return Math.max(Math.round(((price || 0) * (1 + priceSignedPercent / 100)) / step) * step, step);
  };
  // Tres productos de referencia (el más barato, uno del medio y el más caro)
  // para ver de un vistazo cómo queda el catálogo.
  const priceSamples = (() => {
    if (products.length === 0) return [] as Product[];
    const sorted = [...products].sort((a, b) => (a.price || 0) - (b.price || 0));
    const idx = [...new Set([0, Math.floor(sorted.length / 2), sorted.length - 1])];
    return idx.map(i => sorted[i]);
  })();
  const totalCostAfter = products.reduce((sum, p) => sum + previewPrice(p.price) * (p.stock || 0), 0);

  // Mensaje de error de los RPC de precios. Los RAISE del SQL viajan dentro de
  // error.message, así que se reconocen por su texto.
  const priceRpcError = (error: { code?: string; message?: string }, fallback: string) => {
    const msg = (error.message ?? '').toLowerCase();
    if (msg.includes('not_authorized')) return 'Solo el propietario puede ajustar los precios.';
    if (msg.includes('percent_out_of_range')) return 'El porcentaje está fuera del rango permitido (de -90% a +300%).';
    if (msg.includes('percent_zero')) return 'Indica un porcentaje distinto de 0.';
    if (msg.includes('already_reverted')) return 'Ese ajuste ya fue deshecho.';
    if (msg.includes('not_latest')) return 'Hay un ajuste más reciente sin deshacer: hay que deshacer ese primero.';
    if (msg.includes('adjustment_not_found')) return 'Ya no existe el registro de ese ajuste.';
    if (error.code === 'PGRST202' || msg.includes('could not find the function')) {
      return 'Falta aplicar db/bulk_price_update.sql en el SQL Editor de Supabase.';
    }
    return fallback;
  };

  // Último ajuste reversible de la tienda. Si la tabla todavía no existe
  // (SQL sin aplicar), simplemente no se ofrece deshacer.
  const fetchLastAdjustment = async (storeId: string) => {
    const { data, error } = await supabase
      .from('price_adjustments')
      .select('id, percent, round_to, products_count, created_at')
      .eq('store_id', storeId)
      .is('reverted_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    setLastAdjustment(error ? null : ((data as PriceAdjustment | null) ?? null));
  };

  const openPriceModal = () => {
    setPriceDirection('up');
    setPricePercent(10);
    setPriceRoundTo(1);
    setPriceConfirming(false);
    setPriceRevertConfirming(false);
    setPriceError(null);
    setPriceResult(null);
    setLastAdjustment(null);
    setPriceModalOpen(true);
    if (viewStoreId) fetchLastAdjustment(viewStoreId);
  };

  const applyBulkPriceUpdate = async () => {
    if (!viewStoreId || priceSignedPercent === 0) return;
    setPriceApplying(true);
    setPriceError(null);

    const { data, error } = await supabase.rpc('bulk_update_prices', {
      p_store_id: viewStoreId,
      p_percent: priceSignedPercent,
      p_round_to: priceRoundTo,
    });

    setPriceApplying(false);
    setPriceConfirming(false);

    if (error) {
      setPriceError(priceRpcError(error, 'No se pudieron ajustar los precios. Ningún precio fue modificado.'));
      return;
    }

    const res = data as { adjustment_id?: string; products?: number } | null;
    const products = Number(res?.products) || 0;
    setPriceResult({ kind: 'applied', products });
    // El ajuste recién hecho queda listo para deshacer sin recargar la página.
    if (res?.adjustment_id) {
      setLastAdjustment({
        id: res.adjustment_id,
        percent: priceSignedPercent,
        round_to: priceRoundTo,
        products_count: products,
        created_at: new Date().toISOString(),
      });
    }
    await refreshInventory(viewStoreId);
  };

  // Deshacer: devuelve a cada producto el precio EXACTO que tenía antes del
  // ajuste (el RPC guardó precio por precio; con redondeo, el porcentaje
  // inverso no alcanzaría). Respeta los precios cambiados a mano después.
  const revertLastAdjustment = async () => {
    if (!lastAdjustment || !viewStoreId) return;
    setPriceReverting(true);
    setPriceError(null);

    const { data, error } = await supabase.rpc('revert_price_adjustment', {
      p_adjustment_id: lastAdjustment.id,
    });

    setPriceReverting(false);
    setPriceRevertConfirming(false);

    if (error) {
      setPriceError(priceRpcError(error, 'No se pudo deshacer el ajuste. Ningún precio fue modificado.'));
      return;
    }

    const res = data as { restored?: number; skipped?: number } | null;
    setPriceResult({ kind: 'reverted', restored: Number(res?.restored) || 0, skipped: Number(res?.skipped) || 0 });
    setLastAdjustment(null);
    await refreshInventory(viewStoreId);
  };

  // Categorías presentes en el inventario de la tienda (opciones del botón Filtros).
  const availableCategories = [...new Set(products.map(p => p.category))]
    .filter(Boolean)
    .sort((a, b) => categoryLabel(a).localeCompare(categoryLabel(b), 'es'));

  // Pipeline de la tabla: búsqueda → categoría → filtro de semáforo → orden → paginación.
  //
  // Si la búsqueda encuentra una variante (por su propio SKU o nombre), se
  // suman también TODAS sus hermanas (aunque su SKU/nombre no coincida) para
  // que se vea el grupo completo con su padre, no solo la fila encontrada.
  // Espacios repetidos cuentan como uno, en lo escrito y en los nombres: hay
  // nombres guardados con dos espacios que en pantalla se ven con uno (ver
  // lib/search.ts).
  const searchLower = normalizeSearch(searchTerm);

  // La búsqueda mira también el nombre del MODELO, no solo el de cada
  // producto. Los dos pueden no coincidir por dos vías legítimas: al vincular
  // productos que ya existían con su propio nombre a un padre, y —hasta el
  // arreglo de arriba— al renombrar un modelo. Sin esto, el inventario mostraba
  // un nombre que no se podía buscar.
  const gruposQueCoinciden = new Set(
    groups.filter(g => normalizeSearch(g.name).includes(searchLower)).map(g => g.id)
  );
  const directMatchIds = new Set(
    products
      .filter(p =>
        (normalizeSearch(p.name).includes(searchLower) ||
         normalizeSearch(p.sku_barcode).includes(searchLower) ||
         (p.parent_group_id ? gruposQueCoinciden.has(p.parent_group_id) : false)) &&
        (categoryFilter === 'all' || p.category === categoryFilter)
      )
      .map(p => p.id)
  );
  const matchedGroupIds = new Set(
    products.filter(p => directMatchIds.has(p.id) && p.parent_group_id).map(p => p.parent_group_id as string)
  );
  const searched = products.filter(p =>
    directMatchIds.has(p.id) || (p.parent_group_id && matchedGroupIds.has(p.parent_group_id))
  );
  const statusFiltered = searched.filter(p => {
    if (stockFilter === 'low') return isLow(p.stock, lowStockMax);
    if (stockFilter === 'out') return isOut(p.stock);
    return true;
  });
  // Orden por Stock Local o por Talla/Color. En talla/color se compara el texto
  // visible ("Talla · Color") con colación numérica (8 < 10) y los productos
  // SIN variante ("N/A") van siempre al final, en ambas direcciones.
  // Lo traído de la otra tienda va en la misma tabla (no en una lista aparte:
  // ese panel se quitó el 2026-10-10 porque estorbaba). Con "Todos", todo; con
  // "Agotados", solo lo que llegó, se vendió aquí y quedó en 0; con "Stock
  // bajo", nada. Sin orden elegido, se intercala por nombre con lo propio.
  const foreignShown = stockFilter === 'low' ? [] : foreignProducts.filter(p =>
    (stockFilter !== 'out' || isOut(p.stock)) &&
    (normalizeSearch(p.name).includes(searchLower) || normalizeSearch(p.sku_barcode).includes(searchLower) ||
     (p.parent_group_id ? normalizeSearch(foreignGroups[p.parent_group_id]?.name).includes(searchLower) : false)) &&
    (categoryFilter === 'all' || p.category === categoryFilter)
  );
  const withForeign: Product[] = sortKey ? [...statusFiltered, ...foreignShown] : (() => {
    if (foreignShown.length === 0) return statusFiltered;
    const out = [...statusFiltered];
    for (const f of foreignShown) {
      const at = out.findIndex(p => !p.foreign && NAME_COLLATOR.compare(p.name, f.name) > 0);
      out.splice(at === -1 ? out.length : at, 0, f);
    }
    return out;
  })();
  const sortedProducts = sortKey === 'stock'
    ? [...withForeign].sort((a, b) => (sortDir === 'asc' ? a.stock - b.stock : b.stock - a.stock))
    : sortKey === 'variant'
    ? [...withForeign].sort((a, b) => {
        const va = variantLabel(a.talla, a.color);
        const vb = variantLabel(b.talla, b.color);
        if ((va === 'N/A') !== (vb === 'N/A')) return va === 'N/A' ? 1 : -1;
        const cmp = va.localeCompare(vb, 'es', { numeric: true, sensitivity: 'base' });
        return sortDir === 'asc' ? cmp : -cmp;
      })
    : withForeign;

  // Agrupa las variantes de un mismo producto padre en UNA sola fila de
  // pantalla ("N variantes"), en la posición del primer hijo encontrado en
  // el orden ya calculado arriba. Los filtros (búsqueda/categoría/semáforo)
  // siguen operando por variante: si solo algunas hermanas pasan el filtro,
  // la fila del grupo solo trae esas. Agrupar es puramente presentación.
  const groupsById = new Map(groups.map(g => [g.id, g] as const));
  type DisplayRow =
    | { type: 'standalone'; product: Product }
    | { type: 'foreign'; product: Product }
    | { type: 'foreignGroup'; groupId: string; name: string; category: string; children: Product[] }
    | { type: 'group'; groupId: string; group: ProductGroup | null; children: Product[] };
  const displayRows: DisplayRow[] = [];
  {
    // Las hermanas de cada modelo, en el orden de sortedProducts, armadas en
    // UNA pasada. Antes se filtraba la lista entera una vez por cada modelo
    // (5.500 productos × 900 modelos en Ropa): ~60 ms en cada render, también
    // en cada tecla del formulario, y la pantalla se ponía lenta.
    //   childrenOf      → todos los que tienen ese modelo (lo ajeno incluido,
    //                     igual que el filtro de antes para 'group');
    //   foreignChildrenOf → solo lo ajeno de ese modelo (para 'foreignGroup').
    const childrenOf = new Map<string, Product[]>();
    const foreignChildrenOf = new Map<string, Product[]>();
    for (const x of sortedProducts) {
      if (!x.parent_group_id) continue;
      const all = childrenOf.get(x.parent_group_id);
      if (all) all.push(x); else childrenOf.set(x.parent_group_id, [x]);
      if (x.foreign) {
        const fo = foreignChildrenOf.get(x.parent_group_id);
        if (fo) fo.push(x); else foreignChildrenOf.set(x.parent_group_id, [x]);
      }
    }

    const seenGroupIds = new Set<string>();
    for (const p of sortedProducts) {
      if (p.foreign && p.parent_group_id) {
        // Lo traído de la otra tienda que tiene modelo: dentro de su modelo.
        if (seenGroupIds.has(p.parent_group_id)) continue;
        seenGroupIds.add(p.parent_group_id);
        const children = foreignChildrenOf.get(p.parent_group_id) ?? [];
        const g = foreignGroups[p.parent_group_id];
        displayRows.push({ type: 'foreignGroup', groupId: p.parent_group_id, name: g?.name ?? p.name, category: g?.category ?? p.category, children });
      } else if (p.foreign) {
        displayRows.push({ type: 'foreign', product: p });
      } else if (p.parent_group_id) {
        if (seenGroupIds.has(p.parent_group_id)) continue;
        seenGroupIds.add(p.parent_group_id);
        const children = childrenOf.get(p.parent_group_id) ?? [];
        displayRows.push({ type: 'group', groupId: p.parent_group_id, group: groupsById.get(p.parent_group_id) ?? null, children });
      } else {
        displayRows.push({ type: 'standalone', product: p });
      }
    }
  }

  const totalPages = Math.max(1, Math.ceil(displayRows.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const paginatedRows = displayRows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  // IDs de todos los productos padre visibles (con el filtro/búsqueda actual,
  // en todas las páginas) para el botón "expandir todos" del encabezado.
  const allGroupIds = displayRows.flatMap(r => (r.type === 'group' || r.type === 'foreignGroup' ? [r.groupId] : []));

  // Todos los productos que se ven en la página actual (las variantes cuentan
  // aunque su modelo esté colapsado: marcar el modelo las marca todas).
  // Lo de la otra tienda no se selecciona: la desactivación masiva es de la dueña.
  const pageProductIds = paginatedRows.flatMap(r => r.type === 'group' ? r.children.map(c => c.id) : r.type === 'foreign' || r.type === 'foreignGroup' ? [] : [r.product.id]);
  // Y los de TODAS las páginas del filtro actual, para "seleccionar los N".
  const allFilteredIds = displayRows.flatMap(r => r.type === 'group' ? r.children.map(c => c.id) : r.type === 'foreign' || r.type === 'foreignGroup' ? [] : [r.product.id]);
  const allGroupsExpanded = allGroupIds.length > 0 && allGroupIds.every(id => expandedGroups.has(id));
  const toggleAllGroupsExpanded = () =>
    setExpandedGroups(allGroupsExpanded ? new Set() : new Set(allGroupIds));

  // --- Transferencias: lo que se pinta en cada fila -------------------------
  // Chip "N en {otra tienda}": unidades de ESTE producto que están en la otra.
  // En rojo si es negativo (se vendió allá sin transferirlo).
  const awayChip = (productId: string) => {
    const n = awayByProduct[productId] ?? 0;
    if (!transfersOn || n === 0) return null;
    const otherName = otherViewStore?.name ?? 'la otra tienda';
    return (
      <span
        title={n > 0 ? `Unidades transferidas a ${otherName}` : `Se vendió en ${otherName} sin transferirlo`}
        className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full border whitespace-nowrap ${n > 0 ? 'text-teal-700 bg-teal-50 border-teal-200' : 'text-red-700 bg-red-50 border-red-200'}`}
      >
        {n} en {shortStoreName(otherViewStore?.name)}
      </span>
    );
  };

  // «Pasar a <la otra tienda>» del formulario de edición: el producto (o su
  // modelo entero) pasa a ser de la otra tienda con todas sus unidades.
  const openMoveProduct = (product: Product) => {
    if (!otherViewStore) return;
    closeModal();
    // Si es variante, la ventana ofrece pasar solo esta o el modelo entero.
    const groupId = product.parent_group_id;
    setTransferTarget({
      product: {
        id: product.id, name: product.name, sku_barcode: product.sku_barcode,
        talla: product.talla, color: product.color, owner_store_id: product.owner_store_id,
      },
      fromStoreId: viewStoreId,
      toStoreId: otherViewStore.id,
      groupInfo: groupId
        ? {
            name: groupsById.get(groupId)?.name ?? product.name,
            variants: products.filter(p => p.parent_group_id === groupId).length,
          }
        : null,
    });
  };

  // El producto (o su modelo) ya es de la otra tienda: sale de esta lista.
  // También de la selección, para que la desactivación masiva no se lleve
  // una ficha que ya no se ve acá.
  const handleProductMoved = (result: MoveResult) => {
    const gone = new Set(result.product_ids);
    setSelectedIds(prev => new Set([...prev].filter(id => !gone.has(id))));
    setSelectedProduct(prev => (prev && gone.has(prev.id) ? null : prev));
    if (viewStoreId) void refreshInventory(viewStoreId);
  };

  // --- Render de una fila de PRODUCTO (standalone o variante hija) --------
  const renderDesktopRow = (product: Product, opts?: { indent?: boolean }) => {
    const tier = stockTier(product.stock, lowStockMax);
    return (
      <tr
        key={product.id}
        onClick={() => setSelectedProduct(product)}
        className={`border-b transition cursor-pointer ${opts?.indent ? 'border-slate-200 bg-slate-100' : 'border-slate-100'} ${selectedProduct?.id === product.id ? 'bg-teal-50' : opts?.indent ? 'hover:bg-slate-200/70' : 'hover:bg-slate-50'}`}
      >
        {canDelete && (
          <td className="p-3 pl-4 w-10" onClick={e => e.stopPropagation()}>
            <input
              type="checkbox"
              checked={isSelected(product.id)}
              onChange={e => toggleSelected([product.id], e.target.checked)}
              className="w-4 h-4 accent-teal-600 cursor-pointer align-middle"
            />
          </td>
        )}
        <td className={`p-3 text-slate-500 font-mono text-sm ${opts?.indent ? 'pl-8' : ''}`}>{product.sku_barcode}</td>
        <td className="p-3 font-medium text-slate-800">
          {/* La variante no repite el nombre del padre (ya se ve en la fila del grupo): solo el badge "Nuevo" si aplica. */}
          {!opts?.indent && (
            <span className="inline-flex items-center gap-2">
              {product.name}
              {isNewProduct(product) && (
                <span
                  title={product.created_at ? `Agregado: ${new Date(product.created_at).toLocaleString('es-VE')}` : undefined}
                  className="shrink-0 text-[10px] font-bold text-teal-700 bg-teal-50 border border-teal-200 px-2 py-0.5 rounded-full"
                >
                  Nuevo
                </span>
              )}
            </span>
          )}
        </td>
        <td className="p-3 text-sm text-slate-600">{variantLabel(product.talla, product.color)}</td>
        <td className="p-3">
          <span className="bg-blue-50 text-blue-700 px-2 py-1 rounded-full text-xs capitalize">{categoryLabel(product.category)}</span>
        </td>
        <td className="p-3 text-right font-medium text-slate-600">${product.price.toFixed(2)}</td>
        <td className="p-3">
          <div className="flex flex-col items-end gap-1">
            <span className={`inline-flex items-center justify-center min-w-[2.5rem] px-2.5 py-1 rounded-lg font-bold text-sm ${TIER_BADGE[tier]}`}>
              {product.stock}
            </span>
            {awayChip(product.id)}
          </div>
        </td>
        <td className="p-3 text-center">
          {canEditRow ? (
            <>
              <button
                onClick={(e) => handleEdit(e, product)}
                className="text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded transition p-1.5 cursor-pointer"
                title={isRestocker ? 'Reponer stock' : 'Editar'}
              >
                {isRestocker ? '📦' : '✏️'}
              </button>
              {canDelete && (
                <button
                  onClick={(e) => handleDelete(e, product.id)}
                  className="text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition p-1.5 ml-2 cursor-pointer"
                  title="Desactivar Globalmente"
                >
                  🗑️
                </button>
              )}
              {canDelete && !isRestocker && !product.parent_group_id && (
                <button
                  onClick={(e) => { e.stopPropagation(); openLinkModal(product); }}
                  className="text-slate-400 hover:text-purple-600 hover:bg-purple-50 rounded transition p-1.5 ml-2 cursor-pointer"
                  title="Vincular a producto padre"
                >
                  🔗
                </button>
              )}
              {canDelete && !isRestocker && product.parent_group_id && (
                <button
                  onClick={(e) => handleUnlinkVariant(e, product)}
                  className="text-slate-400 hover:text-amber-600 hover:bg-amber-50 rounded transition p-1.5 ml-2 cursor-pointer"
                  title="Desvincular del grupo"
                >
                  ⛓️‍💥
                </button>
              )}
            </>
          ) : (
            <span className="text-slate-300">—</span>
          )}
        </td>
      </tr>
    );
  };

  // --- Lo de la otra tienda que está acá --------------------------------------
  // Se ve y se devuelve; el precio y los datos se cambian desde su tienda.
  const ownerNameOf = (product: Product) =>
    stores.find(st => st.id === product.owner_store_id)?.name ?? 'la otra tienda';
  const foreignChip = (product: Product) => foreignToConfirm.has(product.id) ? (
    <span
      title={`Llegó de ${ownerNameOf(product)}. Al tocar «Todo llegó» en Traslados queda como producto de esta tienda, con su lápiz.`}
      className="shrink-0 text-[10px] font-semibold text-amber-800 bg-amber-50 border border-amber-300 px-2 py-0.5 rounded-full whitespace-nowrap"
    >
      Falta confirmar en Traslados
    </span>
  ) : (
    <span
      title={isOut(product.stock)
        ? `Es de ${ownerNameOf(product)}. Llegó y se vendió aquí; queda en 0 como constancia. Para tener más, se pide a ${ownerNameOf(product)}.`
        : `Es de ${ownerNameOf(product)}: se cambia desde su tienda`}
      className="shrink-0 text-[10px] font-semibold text-blue-700 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded-full whitespace-nowrap"
    >
      De {ownerNameOf(product)}
    </span>
  );
  // Sin botón: se devuelve enviándolo desde Traslados (vuelve a su producto).

  const renderForeignDesktopRow = (product: Product, opts?: { indent?: boolean }) => {
    const tier = stockTier(product.stock, lowStockMax);
    return (
      <tr
        key={`f-${product.id}`}
        onClick={() => setSelectedProduct(product)}
        className={`border-b border-slate-100 transition cursor-pointer ${selectedProduct?.id === product.id ? 'bg-teal-50' : 'bg-blue-50/40 hover:bg-slate-50'}`}
      >
        {canDelete && <td className="p-3 pl-4 w-10" />}
        <td className={`p-3 text-slate-500 font-mono text-sm ${opts?.indent ? 'pl-8' : ''}`}>{product.sku_barcode}</td>
        <td className="p-3 font-medium text-slate-800">
          {/* La variante no repite el nombre ni la marca: ya están en la fila de su modelo. */}
          {!opts?.indent && <span className="inline-flex items-center gap-2 flex-wrap">{product.name}{foreignChip(product)}</span>}
        </td>
        <td className="p-3 text-sm text-slate-600">{variantLabel(product.talla, product.color)}</td>
        <td className="p-3">
          <span className="bg-blue-50 text-blue-700 px-2 py-1 rounded-full text-xs capitalize">{categoryLabel(product.category)}</span>
        </td>
        <td className="p-3 text-right font-medium text-slate-600">${product.price.toFixed(2)}</td>
        <td className="p-3">
          <div className="flex flex-col items-end gap-1">
            <span className={`inline-flex items-center justify-center min-w-[2.5rem] px-2.5 py-1 rounded-lg font-bold text-sm ${TIER_BADGE[tier]}`}>
              {product.stock}
            </span>
          </div>
        </td>
        <td className="p-3 text-center"><span className="text-slate-300">—</span></td>
      </tr>
    );
  };

  // Modelo de la otra tienda con piezas acá: misma fila que un modelo propio,
  // marcada «De <tienda>» y sin acciones (se cambia desde su tienda).
  const renderForeignDesktopGroup = (row: Extract<DisplayRow, { type: 'foreignGroup' }>) => {
    const { groupId, name, category, children } = row;
    const isExpanded = expandedGroups.has(groupId);
    const totalStock = children.reduce((s, c) => s + c.stock, 0);
    const prices = [...new Set(children.map(c => c.price))];
    const priceLabel = prices.length === 1 ? `$${prices[0].toFixed(2)}` : `desde $${Math.min(...prices).toFixed(2)}`;
    const tier = stockTier(totalStock, lowStockMax);
    const rows: React.ReactElement[] = [
      <tr
        key={`fgroup-${groupId}`}
        onClick={() => toggleGroupExpanded(groupId)}
        className={`border-b transition cursor-pointer ${isExpanded ? 'border-slate-200 bg-blue-50 hover:bg-blue-100/60' : 'border-slate-100 bg-blue-50/40 hover:bg-slate-100'}`}
      >
        {canDelete && <td className="p-3 pl-4 w-10" />}
        <td className="p-3 text-slate-500">
          {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </td>
        <td className="p-3 font-semibold text-slate-800">
          <span className="inline-flex items-center gap-2 flex-wrap">{name}{foreignChip(children[0])}</span>
        </td>
        <td className="p-3">
          <span className="inline-flex items-center gap-1 bg-blue-50 text-blue-700 px-2 py-1 rounded-full text-xs font-semibold">
            {children.length} {children.length === 1 ? 'variante' : 'variantes'}
          </span>
        </td>
        <td className="p-3">
          <span className="bg-blue-50 text-blue-700 px-2 py-1 rounded-full text-xs capitalize">{categoryLabel(category)}</span>
        </td>
        <td className="p-3 text-right font-medium text-slate-600">{priceLabel}</td>
        <td className="p-3">
          <div className="flex justify-end">
            <span className={`inline-flex items-center justify-center min-w-[2.5rem] px-2.5 py-1 rounded-lg font-bold text-sm ${TIER_BADGE[tier]}`}>
              {totalStock}
            </span>
          </div>
        </td>
        <td className="p-3 text-center"><span className="text-slate-300">—</span></td>
      </tr>,
    ];
    if (isExpanded) children.forEach(child => rows.push(renderForeignDesktopRow(child, { indent: true })));
    return rows;
  };

  const renderForeignMobileCard = (product: Product) => {
    const tier = stockTier(product.stock, lowStockMax);
    const variant = variantLabel(product.talla, product.color);
    const selected = selectedProduct?.id === product.id;
    return (
      <div
        key={`f-${product.id}`}
        onClick={() => setSelectedProduct(product)}
        className={`border rounded-xl p-3 shadow-sm flex flex-col gap-2 cursor-pointer transition ${selected ? 'border-teal-400 ring-2 ring-teal-100 bg-teal-50' : 'border-blue-200 bg-blue-50/40'}`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-bold text-slate-800 text-sm leading-snug">{product.name}</h3>
              {foreignChip(product)}
            </div>
            <p className="text-[11px] font-mono text-slate-500 mt-0.5">{product.sku_barcode}</p>
          </div>
          <div className="shrink-0 text-center">
            <span className={`inline-flex items-center justify-center min-w-[2.5rem] px-2.5 py-1 rounded-lg font-bold text-sm ${TIER_BADGE[tier]}`}>
              {product.stock}
            </span>
            <span className="block text-[9px] uppercase tracking-wide text-slate-400 mt-0.5">Stock</span>
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100">
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            <span className="bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full text-[10px] capitalize">{categoryLabel(product.category)}</span>
            {variant !== 'N/A' && <span className="text-[11px] text-slate-500 truncate">{variant}</span>}
            <span className="text-sm font-bold text-slate-700">${product.price.toFixed(2)}</span>
          </div>
        </div>
      </div>
    );
  };

  const renderForeignMobileGroup = (row: Extract<DisplayRow, { type: 'foreignGroup' }>) => {
    const { groupId, name, children } = row;
    const isExpanded = expandedGroups.has(groupId);
    const totalStock = children.reduce((s, c) => s + c.stock, 0);
    const tier = stockTier(totalStock, lowStockMax);
    return (
      <div key={`fgroup-${groupId}`} className="space-y-2">
        <div
          onClick={() => toggleGroupExpanded(groupId)}
          className={`border rounded-xl p-3 shadow-sm flex items-start justify-between gap-3 cursor-pointer transition ${isExpanded ? 'bg-blue-50 border-blue-300' : 'bg-blue-50/40 border-blue-200'}`}
        >
          <div className="min-w-0">
            <h3 className="font-bold text-slate-800 text-sm leading-snug flex items-center gap-1">
              {isExpanded ? <ChevronDown className="w-4 h-4 shrink-0" /> : <ChevronRight className="w-4 h-4 shrink-0" />}
              {name}
            </h3>
            <div className="mt-1 flex items-center gap-2 flex-wrap">
              {foreignChip(children[0])}
              <span className="bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full text-[10px] font-semibold">{children.length} {children.length === 1 ? 'variante' : 'variantes'}</span>
            </div>
          </div>
          <div className="shrink-0 text-center">
            <span className={`inline-flex items-center justify-center min-w-[2.5rem] px-2.5 py-1 rounded-lg font-bold text-sm ${TIER_BADGE[tier]}`}>
              {totalStock}
            </span>
            <span className="block text-[9px] uppercase tracking-wide text-slate-400 mt-0.5">Stock</span>
          </div>
        </div>
        {isExpanded && <div className="pl-2 space-y-2">{children.map(child => renderForeignMobileCard(child))}</div>}
      </div>
    );
  };

  // Fila de GRUPO (colapsada) + banner + filas hijas cuando está expandida.
  const renderDesktopGroup = (row: Extract<DisplayRow, { type: 'group' }>) => {
    const { groupId, group, children } = row;
    const isExpanded = expandedGroups.has(groupId);
    const totalStock = children.reduce((s, c) => s + c.stock, 0);
    const prices = [...new Set(children.map(c => c.price))];
    const priceLabel = prices.length === 1 ? `$${prices[0].toFixed(2)}` : `desde $${Math.min(...prices).toFixed(2)}`;
    const tier = stockTier(totalStock, lowStockMax);
    const rows: React.ReactElement[] = [
      <tr
        key={`group-${groupId}`}
        onClick={() => toggleGroupExpanded(groupId)}
        className={`border-b transition cursor-pointer ${isExpanded ? 'border-slate-200 bg-slate-100 hover:bg-slate-200/70' : 'border-slate-100 bg-slate-50/70 hover:bg-slate-100'}`}
      >
        {canDelete && (
          <td className="p-3 pl-4 w-10" onClick={e => e.stopPropagation()}>
            {/* Marca el modelo entero: sus variantes son las que se desactivan. */}
            <input
              type="checkbox"
              checked={children.length > 0 && children.every(c => isSelected(c.id))}
              ref={el => { if (el) el.indeterminate = children.some(c => isSelected(c.id)) && !children.every(c => isSelected(c.id)); }}
              onChange={e => toggleSelected(children.map(c => c.id), e.target.checked)}
              title="Seleccionar todas las variantes de este modelo"
              className="w-4 h-4 accent-teal-600 cursor-pointer align-middle"
            />
          </td>
        )}
        <td className="p-3 text-slate-500">
          {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </td>
        <td className="p-3 font-semibold text-slate-800">{group?.name ?? children[0]?.name}</td>
        <td className="p-3">
          <span className="inline-flex items-center gap-1 bg-blue-50 text-blue-700 px-2 py-1 rounded-full text-xs font-semibold">
            {children.length} {children.length === 1 ? 'variante' : 'variantes'}
          </span>
        </td>
        <td className="p-3">
          <span className="bg-blue-50 text-blue-700 px-2 py-1 rounded-full text-xs capitalize">{categoryLabel(group?.category ?? children[0]?.category ?? '')}</span>
        </td>
        <td className="p-3 text-right font-medium text-slate-600">{priceLabel}</td>
        <td className="p-3">
          <div className="flex justify-end">
            <span className={`inline-flex items-center justify-center min-w-[2.5rem] px-2.5 py-1 rounded-lg font-bold text-sm ${TIER_BADGE[tier]}`}>
              {totalStock}
            </span>
          </div>
        </td>
        <td className="p-3 text-center">
          {(canDelete && !isRestocker) || (group && canModelPrice) ? (
            <div className="inline-flex items-center gap-2">
              {group && canModelPrice && (
                <button
                  onClick={(e) => { e.stopPropagation(); openModelPriceModal(group); }}
                  className="text-slate-400 hover:bg-emerald-50 rounded transition p-1.5 cursor-pointer"
                  title="Precio del modelo (todas las variantes)"
                >
                  💲
                </button>
              )}
              {canDelete && !isRestocker && group && (
                <button
                  onClick={(e) => { e.stopPropagation(); openEditGroupModal(group); }}
                  className="text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded transition p-1.5 cursor-pointer"
                  title="Editar nombre del producto padre"
                >
                  ✏️
                </button>
              )}
              {canDelete && !isRestocker && (
                <button
                  onClick={(e) => handleDeleteGroup(e, groupId, children.map(c => c.id))}
                  className="text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition p-1.5 cursor-pointer"
                  title="Eliminar producto padre (las variantes no se borran)"
                >
                  🗑️
                </button>
              )}
            </div>
          ) : (
            <span className="text-slate-300">—</span>
          )}
        </td>
      </tr>,
    ];
    if (isExpanded) {
      rows.push(
        <tr key={`group-${groupId}-info`} className="bg-slate-100">
          <td colSpan={canDelete ? 8 : 7} className="px-6 py-2 text-xs text-slate-600 border-b border-slate-200">
            ℹ️ Se conservan los códigos ya impresos: cada variante mantiene su propio SKU de siempre.
          </td>
        </tr>
      );
      children.forEach(child => rows.push(renderDesktopRow(child, { indent: true })));
      if (group && canAdd) {
        rows.push(
          <tr key={`group-${groupId}-add`} className="bg-slate-100 border-b border-slate-200">
            <td colSpan={canDelete ? 8 : 7} className="px-6 py-2">
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); openAddVariantModal(group); }}
                className="text-sm font-semibold text-emerald-700 hover:text-emerald-800 cursor-pointer"
              >
                + Agregar variante a este producto padre
              </button>
            </td>
          </tr>
        );
      }
    }
    return rows;
  };

  const renderMobileCard = (product: Product, opts?: { indent?: boolean }) => {
    const tier = stockTier(product.stock, lowStockMax);
    const variant = variantLabel(product.talla, product.color);
    const selected = selectedProduct?.id === product.id;
    return (
      <div
        key={product.id}
        onClick={() => setSelectedProduct(product)}
        className={`border rounded-xl p-3 shadow-sm flex flex-col gap-2 cursor-pointer transition ${selected ? 'border-teal-400 ring-2 ring-teal-100 bg-teal-50' : opts?.indent ? 'border-slate-200 bg-slate-100' : 'border-slate-200 bg-white'} ${opts?.indent ? 'ml-3' : ''}`}
      >
        <div className="flex items-start justify-between gap-3">
          {canDelete && (
            <input
              type="checkbox"
              checked={isSelected(product.id)}
              onClick={e => e.stopPropagation()}
              onChange={e => toggleSelected([product.id], e.target.checked)}
              className="w-5 h-5 mt-0.5 shrink-0 accent-teal-600 cursor-pointer"
            />
          )}
          <div className="min-w-0">
            {/* La variante no repite el nombre del padre (ya se ve en la tarjeta del grupo): solo el badge "Nuevo" si aplica. */}
            {!opts?.indent && (
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-bold text-slate-800 text-sm leading-snug">{product.name}</h3>
                {isNewProduct(product) && (
                  <span className="shrink-0 text-[10px] font-bold text-teal-700 bg-teal-50 border border-teal-200 px-2 py-0.5 rounded-full">
                    Nuevo
                  </span>
                )}
              </div>
            )}
            <p className="text-[11px] font-mono text-slate-500 mt-0.5">{product.sku_barcode}</p>
          </div>
          <div className="shrink-0 text-center">
            <span className={`inline-flex items-center justify-center min-w-[2.5rem] px-2.5 py-1 rounded-lg font-bold text-sm ${TIER_BADGE[tier]}`}>
              {product.stock}
            </span>
            <span className="block text-[9px] uppercase tracking-wide text-slate-400 mt-0.5">Stock</span>
            {awayChip(product.id) && <span className="block mt-1">{awayChip(product.id)}</span>}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100">
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            <span className="bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full text-[10px] capitalize">{categoryLabel(product.category)}</span>
            {variant !== 'N/A' && <span className="text-[11px] text-slate-500 truncate">{variant}</span>}
            <span className="text-sm font-bold text-slate-700">${product.price.toFixed(2)}</span>
          </div>
          <div className="shrink-0 flex items-center">
            {canEditRow ? (
              <>
                <button
                  onClick={(e) => handleEdit(e, product)}
                  className="text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded transition p-2 cursor-pointer"
                  title={isRestocker ? 'Reponer stock' : 'Editar'}
                >
                  {isRestocker ? '📦' : '✏️'}
                </button>
                {canDelete && (
                  <button
                    onClick={(e) => handleDelete(e, product.id)}
                    className="text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition p-2 ml-1 cursor-pointer"
                    title="Desactivar Globalmente"
                  >
                    🗑️
                  </button>
                )}
                {canDelete && !isRestocker && !product.parent_group_id && (
                  <button
                    onClick={(e) => { e.stopPropagation(); openLinkModal(product); }}
                    className="text-slate-400 hover:text-purple-600 hover:bg-purple-50 rounded transition p-2 ml-1 cursor-pointer"
                    title="Vincular a producto padre"
                  >
                    🔗
                  </button>
                )}
                {canDelete && !isRestocker && product.parent_group_id && (
                  <button
                    onClick={(e) => handleUnlinkVariant(e, product)}
                    className="text-slate-400 hover:text-amber-600 hover:bg-amber-50 rounded transition p-2 ml-1 cursor-pointer"
                    title="Desvincular del grupo"
                  >
                    ⛓️‍💥
                  </button>
                )}
              </>
            ) : (
              <span className="text-slate-300 text-sm">—</span>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderMobileGroup = (row: Extract<DisplayRow, { type: 'group' }>) => {
    const { groupId, group, children } = row;
    const isExpanded = expandedGroups.has(groupId);
    const totalStock = children.reduce((s, c) => s + c.stock, 0);
    const prices = [...new Set(children.map(c => c.price))];
    const priceLabel = prices.length === 1 ? `$${prices[0].toFixed(2)}` : `desde $${Math.min(...prices).toFixed(2)}`;
    const tier = stockTier(totalStock, lowStockMax);
    return (
      <div key={`group-${groupId}`} className="space-y-2">
        <div
          onClick={() => toggleGroupExpanded(groupId)}
          className={`border rounded-xl p-3 shadow-sm flex flex-col gap-2 cursor-pointer transition ${isExpanded ? 'bg-slate-100 border-slate-300' : 'bg-white border-slate-200'}`}
        >
          <div className="flex items-start justify-between gap-3">
            {canDelete && (
              <input
                type="checkbox"
                checked={children.length > 0 && children.every(c => isSelected(c.id))}
                ref={el => { if (el) el.indeterminate = children.some(c => isSelected(c.id)) && !children.every(c => isSelected(c.id)); }}
                onClick={e => e.stopPropagation()}
                onChange={e => toggleSelected(children.map(c => c.id), e.target.checked)}
                title="Seleccionar todas las variantes de este modelo"
                className="w-5 h-5 mt-0.5 shrink-0 accent-teal-600 cursor-pointer"
              />
            )}
            <div className="min-w-0">
              <h3 className="font-bold text-slate-800 text-sm leading-snug flex items-center gap-1">
                {isExpanded ? <ChevronDown className="w-4 h-4 shrink-0" /> : <ChevronRight className="w-4 h-4 shrink-0" />}
                {group?.name ?? children[0]?.name}
              </h3>
            </div>
            <div className="shrink-0 text-center">
              <span className={`inline-flex items-center justify-center min-w-[2.5rem] px-2.5 py-1 rounded-lg font-bold text-sm ${TIER_BADGE[tier]}`}>
                {totalStock}
              </span>
              <span className="block text-[9px] uppercase tracking-wide text-slate-400 mt-0.5">Stock</span>
            </div>
          </div>
          <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100">
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <span className="bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full text-[10px] capitalize">{categoryLabel(group?.category ?? children[0]?.category ?? '')}</span>
              <span className="bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full text-[10px] font-semibold">{children.length} {children.length === 1 ? 'variante' : 'variantes'}</span>
              <span className="text-sm font-bold text-slate-700">{priceLabel}</span>
            </div>
            {((canDelete && !isRestocker) || (group && canModelPrice)) && (
              <div className="flex items-center">
                {group && canModelPrice && (
                  <button
                    onClick={(e) => { e.stopPropagation(); openModelPriceModal(group); }}
                    className="text-slate-400 hover:bg-emerald-50 rounded transition p-2 cursor-pointer"
                    title="Precio del modelo (todas las variantes)"
                  >
                    💲
                  </button>
                )}
                {canDelete && !isRestocker && group && (
                  <button
                    onClick={(e) => { e.stopPropagation(); openEditGroupModal(group); }}
                    className="text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded transition p-2 cursor-pointer"
                    title="Editar nombre del producto padre"
                  >
                    ✏️
                  </button>
                )}
                {canDelete && !isRestocker && (
                  <button
                    onClick={(e) => handleDeleteGroup(e, groupId, children.map(c => c.id))}
                    className="text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition p-2 cursor-pointer"
                    title="Eliminar producto padre"
                  >
                    🗑️
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
        {isExpanded && (
          <div className="pl-2 space-y-2">
            <p className="text-[11px] text-slate-600 bg-slate-100 border border-slate-200 rounded-lg px-3 py-1.5">
              ℹ️ Cada variante mantiene su propio SKU ya impreso.
            </p>
            {children.map(child => renderMobileCard(child, { indent: true }))}
            {group && canAdd && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); openAddVariantModal(group); }}
                className="text-sm font-semibold text-emerald-700 hover:text-emerald-800 cursor-pointer px-1"
              >
                + Agregar variante a este producto padre
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
  };
  // Indicador de orden: ↕ tenue en toda columna ordenable (señala que es clickeable),
  // y ▲/▼ sólido en la columna activa según la dirección.
  const sortIcon = (key: SortKey) => {
    const active = sortKey === key;
    return (
      <span className={`text-[10px] ${active ? 'opacity-100' : 'opacity-40'}`}>
        {active ? (sortDir === 'asc' ? '▲' : '▼') : '↕'}
      </span>
    );
  };
  const toggleStockFilter = (f: 'low' | 'out') => setStockFilter(prev => (prev === f ? 'all' : f));

  // Título/subtítulo del panel de la tabla según el filtro activo.
  const panelTitle = stockFilter === 'low' ? 'Productos con stock bajo'
    : stockFilter === 'out' ? 'Productos agotados'
    : 'Productos';
  const panelSubtitle = stockFilter === 'low'
    ? `${lowCount} ${lowCount === 1 ? 'producto necesita' : 'productos necesitan'} reposición`
    : stockFilter === 'out'
    ? `${outCount} ${outCount === 1 ? 'producto sin stock' : 'productos sin stock'}`
    : `${totalProducts} ${totalProducts === 1 ? 'producto' : 'productos'} en inventario`;
  const filterChipLabel = stockFilter === 'low' ? `Stock: ${lowStockMax} o menos` : 'Agotados';

  const originalPrice = selectedProduct?.price || 0;
  const finalPrice = originalPrice - (originalPrice * (discountPercent / 100));

  // Etiqueta sin precio: misma regla que /labels, decidida por la TIENDA DUEÑA
  // del producto y no por la que se está viendo. Solo la Tienda de Ropa; en la
  // juguetería el precio se sigue imprimiendo. El cajero puede forzar "con
  // precio" para un caso suelto (una feria, una liquidación puntual).
  const productStoreName = stores.find(st => st.id === selectedProduct?.owner_store_id)?.name;
  const labelWithoutPrice = labelPriceMode === 'auto'
    ? isClothingStore(productStoreName)
    : labelPriceMode === 'sin_precio';

  // Lo que hace el código leído con la cámara depende de qué botón la abrió.
  const handleCameraScan = (code: string) => {
    const target = cameraTarget;
    if (!target) return;
    if (target.kind === 'search') setSearchTerm(code);
    else if (target.kind === 'form') setValue('sku_barcode', code, { shouldDirty: true });
    else if (target.kind === 'variant')
      setVariantRows(rows => rows.map(r => (r.key === target.key ? { ...r, sku_barcode: code } : r)));
    else if (target.kind === 'addVariant') setAddVariantSku(code);
    else if (target.kind === 'barcode') setBarcodeValue(code);
  };

  if (!currentStore) {
    return <div className="h-full flex items-center justify-center text-slate-500">Cargando contexto de la sucursal...</div>;
  }

  return (
    <>
      {/* En móvil/tablet (< lg) el contenido fluye y scrollea el <main>; en PC
          ocupa el alto completo con scroll interno de la tabla (sin cambios). */}
      <div className="print:hidden flex flex-col gap-4 md:gap-6 lg:h-full font-sans">

        {/* Encabezado: título, tienda y acciones */}
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          <div className="flex flex-col">
            <h1 className="text-2xl font-bold text-slate-800">Inventario</h1>
            {isCashier ? (
              /* Filtro de VISTA (solo cajeros). Cambia qué inventario se ve;
                 no cambia la tienda asignada del cajero. */
              <div className="flex items-center gap-2 mt-1 flex-wrap">
                <span className="text-slate-500 text-sm">Ver inventario de:</span>
                <select
                  value={viewStoreId || currentStore.id}
                  onChange={(e) => { clearSelection(); setViewStoreId(e.target.value); }}
                  className="text-sm font-semibold text-teal-700 bg-teal-50 border border-teal-200 rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-teal-600 cursor-pointer"
                >
                  {stores.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
                {readOnly && (
                  <span className="text-[11px] font-bold uppercase tracking-wider text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded">
                    Solo lectura
                  </span>
                )}
                {isGlobalRestocker && (
                  <span className="text-[11px] font-bold uppercase tracking-wider text-teal-700 bg-teal-50 border border-teal-200 px-2 py-0.5 rounded">
                    Reponedor
                  </span>
                )}
                {isLocalRestocker && (
                  <span className="text-[11px] font-bold uppercase tracking-wider text-teal-700 bg-teal-50 border border-teal-200 px-2 py-0.5 rounded">
                    Reponedor · su tienda
                  </span>
                )}
              </div>
            ) : (
              <p className="text-slate-500 text-sm">Mostrando stock para: <strong className="text-teal-700">{currentStore.name}</strong></p>
            )}
          </div>

          <div className="flex gap-2 w-full md:w-auto">
            {/* Historial de transferencias entre tiendas: dueño y cajeros. */}
            {transfersOn && (isOwner || isCashier) && (
              <button onClick={() => void openTransferHistory()} className="flex-1 md:flex-none px-4 py-2 text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition cursor-pointer font-medium whitespace-nowrap">
                Transferencias
              </button>
            )}

            {/* Exportar Excel: solo el owner. */}
            {isOwner && (
              <button onClick={handleExportCSV} className="flex-1 md:flex-none px-4 py-2 text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition cursor-pointer font-medium">
                Exportar Excel
              </button>
            )}

            {/* Ajuste masivo de precios: mismo permiso que borrar (owner en su
                propia tienda), porque toca el catálogo entero de una vez. */}
            {canDelete && (
              <button onClick={openPriceModal} className="flex-1 md:flex-none px-4 py-2 text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition cursor-pointer font-medium whitespace-nowrap">
                Ajustar precios %
              </button>
            )}

            {/* Añadir: owner y cajero normal, solo en su propia tienda (no en vista de otra). */}
            {canAdd && (
              <button onClick={handleOpenAddModal} className="flex-1 md:flex-none px-4 py-2 text-white bg-[#0f5c5c] rounded-lg hover:bg-[#0a4545] transition whitespace-nowrap shadow-sm cursor-pointer font-medium">
                + Añadir Producto
              </button>
            )}
          </div>
        </div>

        {/* Tarjetas de resumen + filtros clickeables */}
        <div className={`grid gap-3 md:gap-4 grid-cols-2 sm:grid-cols-3 ${isOwner ? 'lg:grid-cols-5' : 'lg:grid-cols-4'}`}>
          <StatCard icon="🛍️" label="Productos" value={loading ? '—' : totalProducts} />
          <StatCard icon="📦" label="Unidades en stock" value={loading ? '—' : totalUnits} />
          {/* Costo del inventario: solo visible para el owner. */}
          {isOwner && (
            <StatCard
              icon="💰"
              label="Costo del inventario"
              value={loading ? '—' : `$${totalCost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              sub={<span className="inline-flex items-center gap-1 mt-1 text-[10px] font-semibold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded">🔒 Solo propietario</span>}
            />
          )}
          {/* Stock bajo: con existencias pero <= umbral de la tienda (juguetería 1, resto 2). */}
          <StatCard
            icon="⚠️"
            label="Stock bajo"
            value={loading ? '—' : lowCount}
            tone="amber"
            active={stockFilter === 'low'}
            onClick={() => toggleStockFilter('low')}
          />
          {/* Agotados: sin stock o negativo. Filtro clickeable. */}
          <StatCard
            icon="🚫"
            label="Agotados"
            value={loading ? '—' : outCount}
            tone="red"
            active={stockFilter === 'out'}
            onClick={() => toggleStockFilter('out')}
          />
        </div>

        {/* Contenido: tabla + descuento rápido (lado a lado solo en PC) */}
        <div className="flex flex-col lg:flex-row gap-4 lg:gap-6 lg:flex-1 lg:min-h-0">

          {/* Tabla de Productos */}
          <div className="flex-1 bg-white rounded-xl shadow-sm border border-slate-200 flex flex-col overflow-hidden">

            {/* Barra: título del panel + búsqueda (izquierda) + chip de filtro (derecha) */}
            <div className="p-4 md:p-6 md:pb-4 flex flex-col lg:flex-row lg:items-center gap-3 md:gap-4 border-b border-slate-100">
              <div className="min-w-0">
                <h2 className="text-base md:text-lg font-bold text-slate-800">{panelTitle}</h2>
                <p className="text-xs md:text-sm text-slate-500">{panelSubtitle}</p>
              </div>
              <div className="relative w-full lg:w-72 flex gap-2">
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="🔍 Buscar código o nombre..."
                  className="w-full pl-10 pr-4 py-2 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600 transition"
                />
                <ScanButton onClick={() => setCameraTarget({ kind: 'search' })} />
              </div>

              {/* Botón Filtros: muestra/oculta los chips de categoría EN LÍNEA
                  (la categoría activa va en negro; clic de nuevo la limpia). */}
              <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto">
                <button
                  onClick={() => setFiltersOpen(o => !o)}
                  className={`inline-flex items-center gap-2 text-sm font-semibold border rounded-lg px-4 py-2 transition cursor-pointer ${
                    filtersOpen || categoryFilter !== 'all'
                      ? 'text-teal-700 bg-teal-50 border-teal-400'
                      : 'text-slate-600 bg-white border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  <SlidersHorizontal className="w-4 h-4" />
                  Filtros
                  {/* Con los chips ocultos, el botón recuerda el filtro activo. */}
                  {!filtersOpen && categoryFilter !== 'all' && (
                    <span className="max-w-[10rem] truncate text-xs font-bold bg-teal-600 text-white px-2 py-0.5 rounded-full">
                      {categoryLabel(categoryFilter)}
                    </span>
                  )}
                </button>

                {filtersOpen && availableCategories.map(c => (
                  <button
                    key={c}
                    onClick={() => setCategoryFilter(prev => (prev === c ? 'all' : c))}
                    className={`text-sm font-semibold rounded-lg px-4 py-2 border transition cursor-pointer animate-in fade-in ${
                      categoryFilter === c
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    {categoryLabel(c)}
                  </button>
                ))}
              </div>
              {/* En móvil/tablet no hay encabezados de tabla: el orden va aquí. */}
              <div className="lg:hidden flex gap-2">
                <button
                  onClick={() => toggleSort('stock')}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-slate-600 bg-white border border-slate-300 rounded-lg px-3 py-2 hover:bg-slate-50 transition cursor-pointer"
                >
                  Ordenar por stock {sortIcon('stock')}
                </button>
                <button
                  onClick={() => toggleSort('variant')}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-slate-600 bg-white border border-slate-300 rounded-lg px-3 py-2 hover:bg-slate-50 transition cursor-pointer"
                >
                  Ordenar por talla/color {sortIcon('variant')}
                </button>
              </div>
              {stockFilter !== 'all' && (
                <div className="flex items-center gap-2 shrink-0 lg:ml-auto">
                  <span className={`inline-flex items-center gap-2 text-sm font-medium px-3 py-1.5 rounded-lg border ${stockFilter === 'out' ? 'text-red-700 bg-red-50 border-red-200' : 'text-amber-700 bg-amber-50 border-amber-200'}`}>
                    {filterChipLabel}
                    <button onClick={() => setStockFilter('all')} className="hover:opacity-70 cursor-pointer" title="Quitar filtro">✕</button>
                  </span>
                  <button onClick={() => setStockFilter('all')} className="text-sm font-medium text-slate-600 bg-white border border-slate-300 rounded-lg px-3 py-1.5 hover:bg-slate-50 transition cursor-pointer whitespace-nowrap">
                    Quitar filtro
                  </button>
                </div>
              )}
            </div>

            {/* Barra de selección. Solo aparece cuando hay algo marcado, para no
                robarle sitio a la lista el resto del tiempo. */}
            {canDelete && selectedIds.size > 0 && (
              <div className="sticky top-0 z-20 mx-3 lg:mx-6 mt-3 flex flex-wrap items-center justify-between gap-3 bg-teal-800 text-white rounded-xl px-4 py-3 shadow-lg">
                <div className="flex items-center gap-3 flex-wrap">
                  <span className="font-bold">
                    {selectedIds.size} {selectedIds.size === 1 ? 'producto seleccionado' : 'productos seleccionados'}
                  </span>
                  {allFilteredIds.length > pageProductIds.length && !allFilteredIds.every(isSelected) && (
                    <button
                      onClick={() => toggleSelected(allFilteredIds, true)}
                      className="text-xs font-semibold underline text-teal-100 hover:text-white cursor-pointer"
                    >
                      Seleccionar los {allFilteredIds.length} de todas las páginas
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={clearSelection}
                    title="Solo desmarca las casillas; no elimina nada"
                    className="text-sm font-medium px-3 py-1.5 rounded-lg border border-teal-500 hover:bg-teal-700 transition cursor-pointer"
                  >
                    Quitar selección
                  </button>
                  <button
                    onClick={() => { setBulkAceptaStock(false); setBulkError(null); setBulkOpen(true); }}
                    className="text-sm font-semibold px-4 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 transition cursor-pointer"
                  >
                    Eliminar seleccionados
                  </button>
                </div>
              </div>
            )}

            {/* MÓVIL/TABLET: lista de tarjetas (la tabla de 7 columnas no cabe). */}
            <div className="lg:hidden p-3 space-y-3 bg-slate-50/50">
              {loading ? (
                <p className="p-6 text-center text-sm text-slate-500">Sincronizando inventario con {effectiveStore?.name ?? currentStore.name}...</p>
              ) : displayRows.length === 0 ? (
                <p className="p-6 text-center text-sm text-slate-500">{searchTerm || stockFilter !== 'all' || categoryFilter !== 'all' ? 'No hay productos que coincidan con el filtro.' : 'No hay productos en esta tienda.'}</p>
              ) : (
                paginatedRows.map((row) => row.type === 'standalone' ? renderMobileCard(row.product) : row.type === 'foreign' ? renderForeignMobileCard(row.product) : row.type === 'foreignGroup' ? renderForeignMobileGroup(row) : renderMobileGroup(row))
              )}
            </div>

            {/* PC: tabla completa */}
            <div className="hidden lg:block flex-1 overflow-auto px-6">
              <table className="w-full text-left border-collapse min-w-[600px]">
                <thead className="sticky top-0 z-10">
                  <tr className="bg-slate-700 text-white text-sm">
                    {canDelete && (
                      <th className="p-3 pl-4 rounded-tl-lg w-10">
                        <input
                          type="checkbox"
                          checked={pageProductIds.length > 0 && pageProductIds.every(isSelected)}
                          ref={el => { if (el) el.indeterminate = pageProductIds.some(isSelected) && !pageProductIds.every(isSelected); }}
                          onChange={e => toggleSelected(pageProductIds, e.target.checked)}
                          title="Seleccionar todo lo de esta página"
                          className="w-4 h-4 accent-teal-600 cursor-pointer align-middle"
                        />
                      </th>
                    )}
                    <th className={`p-3 ${canDelete ? '' : 'rounded-tl-lg'}`}>
                      <div className="flex items-center gap-1.5">
                        <span>Código</span>
                        {allGroupIds.length > 0 && (
                          <button
                            type="button"
                            onClick={toggleAllGroupsExpanded}
                            className="text-slate-300 hover:text-white transition cursor-pointer"
                            title={allGroupsExpanded ? 'Colapsar todos los productos padre' : 'Expandir todos los productos padre'}
                          >
                            {allGroupsExpanded ? <ChevronsUp className="w-4 h-4" /> : <ChevronsDown className="w-4 h-4" />}
                          </button>
                        )}
                      </div>
                    </th>
                    <th className="p-3">Nombre</th>
                    <th className="p-3 cursor-pointer select-none hover:bg-slate-600 transition" onClick={() => toggleSort('variant')}>
                      <span className="inline-flex items-center gap-1">Talla/Color {sortIcon('variant')}</span>
                    </th>
                    <th className="p-3">Categoría</th>
                    <th className="p-3 text-right">Precio</th>
                    <th className="p-3 text-right cursor-pointer select-none hover:bg-slate-600 transition" onClick={() => toggleSort('stock')}>
                      <span className="inline-flex items-center gap-1 justify-end">Stock Local {sortIcon('stock')}</span>
                    </th>
                    <th className="p-3 text-center rounded-tr-lg">Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr><td colSpan={canDelete ? 8 : 7} className="p-8 text-center text-slate-500">Sincronizando inventario con {effectiveStore?.name ?? currentStore.name}...</td></tr>
                  ) : displayRows.length === 0 ? (
                    <tr><td colSpan={canDelete ? 8 : 7} className="p-8 text-center text-slate-500">{searchTerm || stockFilter !== 'all' || categoryFilter !== 'all' ? 'No hay productos que coincidan con el filtro.' : 'No hay productos en esta tienda.'}</td></tr>
                  ) : (
                    paginatedRows.flatMap((row) => row.type === 'standalone' ? [renderDesktopRow(row.product)] : row.type === 'foreign' ? [renderForeignDesktopRow(row.product)] : row.type === 'foreignGroup' ? renderForeignDesktopGroup(row) : renderDesktopGroup(row))
                  )}
                </tbody>
              </table>
            </div>

            {/* Pie: conteo + paginación (los controles aparecen con más de 50 filas) */}
            {!loading && displayRows.length > 0 && (
              <div className="px-4 md:px-6 py-3 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs md:text-sm text-slate-500">
                <span>Mostrando {paginatedRows.length} de {displayRows.length} productos</span>
                {totalPages > 1 && (
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setPage(currentPage - 1)}
                      disabled={currentPage === 1}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                    >
                      ‹ Anterior
                    </button>
                    <span className="font-medium text-slate-600">Página {currentPage} de {totalPages}</span>
                    <button
                      onClick={() => setPage(currentPage + 1)}
                      disabled={currentPage === totalPages}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                    >
                      Siguiente ›
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Panel Descuento Rápido */}
          <div className="w-full lg:w-80 shrink-0 bg-white rounded-xl shadow-sm border border-slate-200 p-4 md:p-6">
            <div className="flex items-center gap-2 mb-4 md:mb-6">
              <span className="bg-blue-100 p-2 rounded-full">🏷️</span>
              <h3 className="font-bold text-slate-800">Descuento Rápido</h3>
            </div>

            {!selectedProduct ? (
              <div className="text-center text-slate-500 text-sm py-8 border-2 border-dashed border-slate-200 rounded-lg">
                Selecciona un producto de la lista para generar su etiqueta.
              </div>
            ) : (
              <div className="space-y-4 animate-in fade-in">
                <div className="mb-4">
                  <p className="text-base font-bold text-slate-800 leading-tight">{selectedProduct.name}</p>
                  {formatVariant(selectedProduct.talla, selectedProduct.color) && (
                    <p className="text-sm text-slate-500">{formatVariant(selectedProduct.talla, selectedProduct.color)}</p>
                  )}
                  <p className="text-sm text-slate-500 font-mono">{selectedProduct.sku_barcode}</p>
                  <p className="text-[11px] uppercase font-bold text-teal-600 mt-1 bg-teal-50 inline-block px-2 py-0.5 rounded">Stock Actual: {selectedProduct.stock}</p>
                </div>
                {/* Con precio / Sin precio. La propuesta quita el precio de la
                    etiqueta SOLO en la tienda de ropa: así un cambio de precio
                    no obliga a reimprimir. La juguetería lo mantiene. */}
                <div>
                  <label className="text-sm font-semibold text-slate-500">Formato</label>
                  <div className="bg-slate-100 p-1 rounded-lg flex mt-1">
                    {(['auto', 'sin_precio', 'con_precio'] as const).map(mode => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setLabelPriceMode(mode)}
                        className={`flex-1 px-2 py-1.5 text-xs font-bold rounded-md transition-all cursor-pointer ${
                          labelPriceMode === mode ? 'bg-white shadow-sm text-teal-800' : 'text-slate-500 hover:text-slate-700'
                        }`}
                      >
                        {mode === 'auto' ? 'Automático' : mode === 'sin_precio' ? 'Sin precio' : 'Con precio'}
                      </button>
                    ))}
                  </div>
                  <p className="text-[10px] text-slate-400 mt-1">
                    {labelPriceMode === 'auto'
                      ? `Automático: ${isClothingStore(productStoreName) ? 'sin precio (Tienda de Ropa)' : 'con precio'}.`
                      : labelPriceMode === 'sin_precio'
                      ? 'Forzado sin precio, aunque el producto no sea de ropa.'
                      : 'Forzado con precio (ferias, ventas fuera de la tienda).'}
                  </p>
                </div>

                <div>
                  <label className="text-sm font-semibold text-slate-500">Nombre de Promoción</label>
                  <input
                    type="text"
                    value={promoName}
                    onChange={(e) => setPromoName(e.target.value)}
                    className="w-full p-2 border border-slate-300 bg-white text-slate-800 rounded-md mt-1 focus:outline-none focus:ring-2 focus:ring-teal-600 transition"
                  />
                </div>
                <div className="flex gap-4">
                  <div className="flex-1">
                    <label className="text-sm font-semibold text-slate-500 whitespace-nowrap">Precio Original</label>
                    <input
                      type="text"
                      disabled
                      value={`$ ${originalPrice.toFixed(2)}`}
                      className="w-full p-2 border border-slate-200 bg-slate-50 text-slate-500 rounded-md mt-1"
                    />
                  </div>
                  <div className="flex-1">
                    <label className="text-sm font-semibold text-slate-500 whitespace-nowrap">% Descuento</label>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      value={discountPercent}
                      onChange={(e) => setDiscountPercent(Number(e.target.value))}
                      className="w-full p-2 border border-slate-300 bg-white text-slate-800 rounded-md mt-1 focus:outline-none focus:ring-2 focus:ring-teal-600 transition"
                    />
                  </div>
                </div>
                <p className="text-xs text-slate-400 -mt-2">
                  {labelWithoutPrice
                    ? 'Esta etiqueta va sin precio: el descuento no se imprime. Las ofertas se cargan en /ofertas y el teléfono las muestra.'
                    : 'El descuento es opcional. Con 0% se imprime el precio normal.'}
                </p>
                {/* Mismo aviso que en /labels: este % solo se dibuja en el
                    papel, no toca products.price. La caja sigue cobrando el
                    precio completo. */}
                {discountPercent > 0 && !labelWithoutPrice && (
                  <div className="bg-red-50 border border-red-300 text-red-800 text-[11px] rounded-lg px-3 py-2.5 leading-relaxed">
                    <p className="font-bold mb-1">⚠️ Este descuento solo se imprime en el papel</p>
                    <p>
                      <strong>No cambia el precio del producto.</strong> La caja va a seguir cobrando
                      ${originalPrice.toFixed(2)}, aunque la etiqueta diga ${finalPrice.toFixed(2)}.
                    </p>
                    <p className="mt-1">
                      Para que la caja cobre el descuento sola, el dueño tiene que cargarlo como{' '}
                      <strong>oferta</strong> en el módulo <strong>Ofertas</strong>.
                    </p>
                  </div>
                )}

                <div className="bg-blue-50 p-4 rounded-lg mt-4 flex justify-between items-center border border-blue-100">
                  <span className="text-sm font-medium text-blue-900">Precio Final</span>
                  <span className="text-2xl font-bold text-[#0f5c5c]">${finalPrice.toFixed(2)}</span>
                </div>
                <button
                  onClick={handlePrint}
                  className="w-full mt-6 bg-[#0f5c5c] text-white py-3 rounded-lg font-medium hover:bg-[#0a4545] transition flex justify-center items-center gap-2 cursor-pointer"
                >
                  🖨️ Imprimir Etiqueta
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* MODAL: AÑADIR / EDITAR PRODUCTO */}
      <div className="print:hidden">
        <Modal
          isOpen={isModalOpen}
          onClose={requestCloseModal}
          title={editStockOnly ? "Reponer Stock" : (editingProduct ? "Editar Producto" : "Registrar Nuevo Producto")}
        >
          <form onSubmit={handleSubmit(onSubmitProduct)} className="space-y-4">

            <div className="bg-teal-50 text-teal-800 text-xs font-semibold px-3 py-2 rounded-lg border border-teal-200 mb-4">
              {editingProduct
                ? <>{editStockOnly ? 'Reponiendo' : 'Gestionando'} stock en: {effectiveStore?.name ?? currentStore.name}</>
                : <>El producto pertenecerá a: {formStore?.name ?? currentStore.name}</>}
              {editingProduct && isCashier && (
                <span className="block font-normal text-teal-700/80 mt-0.5">Como cajero solo puedes aumentar el stock, no reducirlo.</span>
              )}
            </div>

            {formError && (
              <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm font-medium whitespace-pre-line animate-in fade-in">
                {formError}
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">
                {editingProduct ? 'Código de Barras' : 'Código de Barras (Escanea o deja vacío)'}
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  autoFocus={!editingProduct}
                  readOnly={!!editingProduct}
                  {...register('sku_barcode')}
                  placeholder="Escanea el código aquí..."
                  className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none read-only:bg-slate-100 read-only:text-slate-500 read-only:cursor-not-allowed"
                />
                {!editingProduct && <ScanButton onClick={() => setCameraTarget({ kind: 'form' })} />}
              </div>
              {editingProduct && (
                <div className="mt-2">
                  {canAdd ? (
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                      <button
                        type="button"
                        onClick={() => openBarcodeModal(editingProduct)}
                        className="text-sm font-semibold text-teal-700 hover:text-teal-900 underline cursor-pointer"
                      >
                        Cambiar código
                      </button>
                      {/* Producto creado en la tienda equivocada: pasa entero a la otra. */}
                      {canMoveProduct && !editStockOnly && (
                        <button
                          type="button"
                          onClick={() => openMoveProduct(editingProduct)}
                          className="text-sm font-semibold text-indigo-700 hover:text-indigo-900 underline cursor-pointer"
                        >
                          Pasar a {otherViewStore?.name}
                        </button>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-400">
                      No tienes permiso para cambiar el código de este producto.
                    </p>
                  )}
                </div>
              )}
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Nombre del Producto (Global)</label>
              {/* En el reintento de un modelo a medias (savedModel) el modelo ya
                  existe: nombre, tienda, categoría y precio global quedan fijos.
                  readOnly / pointer-events-none, NUNCA disabled: react-hook-form
                  descarta los campos disabled y la validación fallaría. */}
              <input type="text" readOnly={editStockOnly || !!savedModel} {...register('name')} placeholder="Ej: Muñeca Articulada Básica" className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none read-only:bg-slate-100 read-only:text-slate-400 read-only:cursor-not-allowed" />
              {errors.name && <p className="text-red-500 text-xs mt-1">{errors.name.message}</p>}
            </div>

            {/* Tienda dueña (solo al registrar): define en qué inventario aparece. */}
            {!editingProduct && (
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Tienda a la que pertenece</label>
                {/* El reponedor LOCAL solo puede crear productos en su tienda asignada:
                    se bloquea con una única opción (sin `disabled`, para no perder el valor en RHF). */}
                {/* Si al cambiar de tienda la categoría elegida deja de estar disponible
                    (p. ej. Útiles Escolares fuera de Juguetes), vuelve a la default de esa tienda. */}
                <select
                  {...register('owner_store_id', {
                    onChange: (e) => {
                      const st = stores.find(s => s.id === e.target.value);
                      if (!categoriesForStore(st?.name).includes(getValues('category'))) {
                        setValue('category', defaultCategoryForStore(st?.name ?? ''), { shouldValidate: true, shouldDirty: true });
                      }
                    },
                  })}
                  tabIndex={savedModel ? -1 : undefined}
                  className={`w-full p-2.5 border border-slate-300 rounded-lg text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none ${isLocalRestocker || savedModel ? 'bg-slate-100 text-slate-500 pointer-events-none' : 'bg-white'}`}
                >
                  {(isLocalRestocker ? stores.filter(s => s.id === currentStore.id) : stores).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
                {errors.owner_store_id && <p className="text-red-500 text-xs mt-1">{errors.owner_store_id.message}</p>}
              </div>
            )}

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Categoría</label>
                <select tabIndex={editStockOnly || savedModel ? -1 : undefined} {...register('category')} className={`w-full p-2.5 border border-slate-300 rounded-lg text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none ${editStockOnly || savedModel ? 'bg-slate-100 text-slate-400 pointer-events-none' : 'bg-white'}`}>
                  {selectableCategories.map(c => <option key={c} value={c}>{categoryLabel(c)}</option>)}
                </select>
                {errors.category && <p className="text-red-500 text-xs mt-1">{errors.category.message}</p>}
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Precio Global ($)</label>
                <input type="number" step="0.01" min={raisingPrice && !canLowerPrice ? editingProduct?.price : undefined} readOnly={(editStockOnly && !raisingPrice) || !!savedModel} {...register('price', { valueAsNumber: true })} onFocus={(e) => e.target.select()} placeholder="0.00" className={`w-full p-2.5 border rounded-lg bg-white text-slate-800 focus:ring-2 outline-none read-only:bg-slate-100 read-only:text-slate-400 read-only:cursor-not-allowed ${priceTooLow ? 'border-red-400 focus:ring-red-500' : 'border-slate-300 focus:ring-teal-600'}`} />
                {errors.price && <p className="text-red-500 text-xs mt-1">{errors.price.message}</p>}
                {raisingPrice && editingProduct && !errors.price && (
                  priceTooLow ? (
                    <p className="text-red-600 text-xs mt-1 font-semibold">No se puede bajar: el mínimo es ${editingProduct.price.toFixed(2)}</p>
                  ) : priceRise > 0 ? (
                    <p className="text-emerald-700 text-xs mt-1 font-semibold">▲ Sube de ${editingProduct.price.toFixed(2)} a ${(editingProduct.price + priceRise).toFixed(2)} (+${priceRise.toFixed(2)})</p>
                  ) : priceRise < 0 && typedPrice > 0 ? (
                    <p className="text-red-600 text-xs mt-1 font-semibold">▼ Baja de ${editingProduct.price.toFixed(2)} a ${typedPrice.toFixed(2)} (−${Math.abs(priceRise).toFixed(2)}). El dueño lo verá en Novedades.</p>
                  ) : canLowerPrice ? (
                    <p className="text-slate-500 text-xs mt-1">Puedes subirlo o bajarlo. El dueño lo verá en Novedades.</p>
                  ) : (
                    <p className="text-slate-500 text-xs mt-1">Solo se puede subir. Para bajarlo, el dueño.</p>
                  )
                )}
              </div>
            </div>

            {/* ¿Tiene variantes?: solo al dar de alta (no en edición ni reposición). */}
            {!editingProduct && (
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">¿Este producto tiene variantes?</label>
                <div className="flex gap-3">
                  <button
                    type="button"
                    disabled={!!savedModel}
                    onClick={() => setHasVariants(false)}
                    className={`flex-1 px-3 py-2 rounded-lg border text-sm font-semibold transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${!hasVariants ? 'bg-slate-800 text-white border-slate-800' : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'}`}
                  >
                    No
                  </button>
                  <button
                    type="button"
                    disabled={!!savedModel}
                    onClick={() => {
                      setHasVariants(true);
                      if (variantRows.length === 0) setVariantRows([newVariantRow(watch('price') || 0)]);
                    }}
                    className={`flex-1 px-3 py-2 rounded-lg border text-sm font-semibold transition cursor-pointer ${hasVariants ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'}`}
                  >
                    Sí
                  </button>
                </div>
              </div>
            )}

            {hasVariants && !editingProduct ? (
              <div className="space-y-3">
                <div className="border border-slate-200 rounded-lg overflow-x-auto">
                  <table className="w-full text-sm min-w-[560px]">
                    <thead>
                      <tr className="bg-slate-100 text-slate-600 text-xs uppercase">
                        <th className="p-2 text-left">Código existente</th>
                        <th className="p-2 text-left">Talla</th>
                        <th className="p-2 text-left">Color</th>
                        <th className="p-2 text-right">Stock</th>
                        <th className="p-2 text-right">Precio</th>
                        <th className="p-2 text-center">Acciones</th>
                      </tr>
                    </thead>
                    <tbody>
                      {variantRows.map((v, idx) => (
                        <tr key={v.key} className="border-t border-slate-100">
                          <td className="p-2">
                            <div className="flex gap-1">
                              {/* v.productId: la talla ya se creó en el intento
                                  anterior y solo le falta el stock. Código,
                                  talla y color quedan fijos. */}
                              <input
                                type="text"
                                value={v.productId ? (v.savedSku ?? '') : v.sku_barcode}
                                readOnly={!!v.productId}
                                onChange={(e) => setVariantRows(rows => rows.map((r, i) => i === idx ? { ...r, sku_barcode: e.target.value } : r))}
                                placeholder="Escanea o deja vacío"
                                className="w-full min-w-24 p-1.5 border border-slate-300 rounded bg-white text-slate-800 text-sm focus:ring-2 focus:ring-teal-600 outline-none read-only:bg-slate-100 read-only:text-slate-500"
                              />
                              {!v.productId && <ScanButton onClick={() => setCameraTarget({ kind: 'variant', key: v.key })} className="lg:hidden px-2 py-1" />}
                            </div>
                            {v.productId && <p className="text-[11px] text-amber-700 mt-0.5">Ya creada: falta cargar el stock</p>}
                          </td>
                          <td className="p-2">
                            <input
                              type="text"
                              value={v.talla}
                              readOnly={!!v.productId}
                              onChange={(e) => setVariantRows(rows => rows.map((r, i) => i === idx ? { ...r, talla: e.target.value } : r))}
                              placeholder="S, M, 10..."
                              className="w-20 p-1.5 border border-slate-300 rounded bg-white text-slate-800 text-sm focus:ring-2 focus:ring-teal-600 outline-none read-only:bg-slate-100 read-only:text-slate-500"
                            />
                          </td>
                          <td className="p-2">
                            <input
                              type="text"
                              value={v.color}
                              readOnly={!!v.productId}
                              onChange={(e) => setVariantRows(rows => rows.map((r, i) => i === idx ? { ...r, color: e.target.value } : r))}
                              placeholder="Negro..."
                              className="w-24 p-1.5 border border-slate-300 rounded bg-white text-slate-800 text-sm focus:ring-2 focus:ring-teal-600 outline-none read-only:bg-slate-100 read-only:text-slate-500"
                            />
                          </td>
                          <td className="p-2">
                            <input
                              type="number"
                              value={v.stock}
                              onChange={(e) => setVariantRows(rows => rows.map((r, i) => i === idx ? { ...r, stock: e.target.value === '' ? '' : Number(e.target.value) } : r))}
                              onFocus={(e) => e.target.select()}
                              className="w-16 p-1.5 border border-slate-300 rounded bg-white text-slate-800 text-sm text-right focus:ring-2 focus:ring-teal-600 outline-none"
                            />
                          </td>
                          <td className="p-2">
                            <input
                              type="number"
                              step="0.01"
                              value={v.price}
                              onChange={(e) => setVariantRows(rows => rows.map((r, i) => i === idx ? { ...r, price: e.target.value === '' ? '' : Number(e.target.value) } : r))}
                              onFocus={(e) => e.target.select()}
                              className="w-20 p-1.5 border border-slate-300 rounded bg-white text-slate-800 text-sm text-right focus:ring-2 focus:ring-teal-600 outline-none"
                            />
                          </td>
                          <td className="p-2 text-center">
                            <button
                              type="button"
                              onClick={() => setVariantRows(rows => rows.filter((_, i) => i !== idx))}
                              className="text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition p-1 cursor-pointer"
                              title="Quitar variante"
                            >
                              🗑️
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <button
                  type="button"
                  onClick={() => setVariantRows(rows => [...rows, newVariantRow(watch('price') || 0)])}
                  className="text-sm font-semibold text-emerald-700 hover:text-emerald-800 cursor-pointer"
                >
                  + Agregar variante
                </button>
                <p className="text-xs text-slate-400 -mt-2">Cada variante arranca con el Precio Global de arriba; puedes cambiarlo por fila.</p>
              </div>
            ) : (
              <>
                {/* Talla y Color: opcionales. Se muestran juntos como "Talla · Color". */}
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">Talla <span className="text-slate-400 font-normal">(opcional)</span></label>
                    <input type="text" readOnly={editStockOnly} {...register('talla')} placeholder="Ej: S, M, 10, 38" className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none read-only:bg-slate-100 read-only:text-slate-400 read-only:cursor-not-allowed" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">Color <span className="text-slate-400 font-normal">(opcional)</span></label>
                    <input type="text" readOnly={editStockOnly} {...register('color')} placeholder="Ej: Beige, Negro" className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none read-only:bg-slate-100 read-only:text-slate-400 read-only:cursor-not-allowed" />
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">
                    Stock {editingProduct ? `para ${effectiveStore?.name ?? currentStore.name}` : `inicial (${formStore?.name ?? currentStore.name})`}
                  </label>
                  <input
                    type="number"
                    min={editingProduct && userRole === 'cashier' ? editingProduct.stock : undefined}
                    {...register('stock', { valueAsNumber: true })}
                    onFocus={(e) => e.target.select()}
                    placeholder="0"
                    className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none"
                  />
                  {errors.stock && <p className="text-red-500 text-xs mt-1">{errors.stock.message}</p>}
                </div>
              </>
            )}

            <div className="flex justify-end gap-3 pt-4 border-t border-slate-100 mt-4">
              {/* Mientras guarda no se puede cerrar: la grabación termina en
                  este formulario (ver savingRef). */}
              <button type="button" onClick={requestCloseModal} disabled={isSubmitting || saving} className="px-4 py-2 border border-slate-300 rounded-lg font-medium text-slate-700 hover:bg-slate-50 transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed">Cancelar</button>
              {/* Bloqueado mientras guarda. Sin esto, con internet lento el
                  primer clic salia, la pantalla no cambiaba, y el segundo clic
                  creaba un producto (o un modelo entero) repetido. */}
              <button
                type="submit"
                disabled={isSubmitting || saving || priceTooLow}
                className="px-4 py-2 bg-[#0f5c5c] text-white rounded-lg font-medium hover:bg-[#0a4545] transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {isSubmitting || saving
                  ? 'Guardando…'
                  : editingProduct ? 'Guardar Cambios'
                  : savedModel ? 'Guardar las tallas que faltan'
                  : hasVariants ? 'Guardar producto con variantes' : 'Guardar Producto'}
              </button>
            </div>
          </form>
        </Modal>

        {/* MODAL: AJUSTE MASIVO DE PRECIOS (solo owner) */}
        <Modal
          isOpen={priceModalOpen}
          onClose={() => setPriceModalOpen(false)}
          title={`Ajustar precios · ${effectiveStore?.name ?? ''}`}
        >
          {priceResult ? (
            <div className="space-y-4">
              {priceResult.kind === 'applied' ? (
                <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 px-4 py-3 rounded-lg text-sm font-medium">
                  ✓ Listo: se actualizaron <strong>{priceResult.products}</strong>{' '}
                  {priceResult.products === 1 ? 'producto' : 'productos'} de <strong>{effectiveStore?.name}</strong>.
                </div>
              ) : (
                <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 px-4 py-3 rounded-lg text-sm font-medium">
                  ↩ Ajuste deshecho: <strong>{priceResult.restored}</strong>{' '}
                  {priceResult.restored === 1 ? 'producto volvió' : 'productos volvieron'} a su precio anterior.
                  {priceResult.skipped > 0 && (
                    <span className="block mt-1 font-normal">
                      {priceResult.skipped}{' '}
                      {priceResult.skipped === 1 ? 'producto quedó como estaba porque su precio se cambió' : 'productos quedaron como estaban porque su precio se cambió'}{' '}
                      a mano después del ajuste.
                    </span>
                  )}
                </div>
              )}

              {priceError && (
                <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm font-medium">
                  {priceError}
                </div>
              )}

              {/* Deshacer en caliente: el ajuste que se acaba de aplicar. */}
              {priceResult.kind === 'applied' && lastAdjustment && (
                priceRevertConfirming ? (
                  <div className="bg-amber-50 border border-amber-300 rounded-lg p-4 space-y-3">
                    <p className="text-sm text-amber-900 font-medium">
                      Se devolverán los precios exactamente como estaban antes de este ajuste.
                    </p>
                    <div className="flex flex-wrap justify-end gap-3">
                      <button
                        type="button"
                        disabled={priceReverting}
                        onClick={() => setPriceRevertConfirming(false)}
                        className="px-4 py-2 border border-slate-300 rounded-lg font-medium text-slate-700 hover:bg-slate-50 transition cursor-pointer disabled:opacity-50"
                      >
                        Volver
                      </button>
                      <button
                        type="button"
                        disabled={priceReverting}
                        onClick={revertLastAdjustment}
                        className="px-4 py-2 bg-amber-600 text-white rounded-lg font-bold hover:bg-amber-700 transition cursor-pointer disabled:opacity-50"
                      >
                        {priceReverting ? 'Deshaciendo…' : 'Sí, deshacer'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => { setPriceError(null); setPriceRevertConfirming(true); }}
                    className="w-full px-4 py-2 border border-amber-300 text-amber-800 bg-amber-50 rounded-lg font-semibold hover:bg-amber-100 transition cursor-pointer"
                  >
                    ↩ Deshacer este ajuste
                  </button>
                )
              )}

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setPriceModalOpen(false)}
                  className="px-4 py-2 bg-[#0f5c5c] text-white rounded-lg font-medium hover:bg-[#0a4545] transition cursor-pointer"
                >
                  Cerrar
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Ajuste anterior todavía reversible */}
              {lastAdjustment && (
                <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-3">
                  <p className="text-sm text-slate-700">
                    Último ajuste:{' '}
                    <strong className={lastAdjustment.percent < 0 ? 'text-red-600' : 'text-teal-700'}>
                      {lastAdjustment.percent > 0 ? '+' : ''}{lastAdjustment.percent}%
                    </strong>{' '}
                    el{' '}
                    {new Date(lastAdjustment.created_at).toLocaleString('es-VE', {
                      timeZone: 'America/Caracas',
                      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
                    })}
                    {' · '}
                    {lastAdjustment.products_count}{' '}
                    {lastAdjustment.products_count === 1 ? 'producto' : 'productos'}.
                  </p>
                  {priceRevertConfirming ? (
                    <div className="bg-amber-50 border border-amber-300 rounded-lg p-3 space-y-3">
                      <p className="text-sm text-amber-900 font-medium">
                        Se devolverán los precios exactamente como estaban antes de ese ajuste. Los productos
                        cuyo precio se haya cambiado a mano después se dejan como están.
                      </p>
                      <div className="flex flex-wrap justify-end gap-3">
                        <button
                          type="button"
                          disabled={priceReverting}
                          onClick={() => setPriceRevertConfirming(false)}
                          className="px-4 py-2 border border-slate-300 rounded-lg font-medium text-slate-700 hover:bg-white transition cursor-pointer disabled:opacity-50"
                        >
                          Volver
                        </button>
                        <button
                          type="button"
                          disabled={priceReverting}
                          onClick={revertLastAdjustment}
                          className="px-4 py-2 bg-amber-600 text-white rounded-lg font-bold hover:bg-amber-700 transition cursor-pointer disabled:opacity-50"
                        >
                          {priceReverting ? 'Deshaciendo…' : 'Sí, deshacer'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => { setPriceError(null); setPriceRevertConfirming(true); }}
                      className="w-full px-4 py-2 border border-amber-300 text-amber-800 bg-amber-50 rounded-lg font-semibold hover:bg-amber-100 transition cursor-pointer"
                    >
                      ↩ Deshacer ese ajuste
                    </button>
                  )}
                </div>
              )}

              <p className="text-sm text-slate-600">
                Cambia de una sola vez el precio de los <strong>{totalProducts}</strong>{' '}
                {totalProducts === 1 ? 'producto activo' : 'productos activos'} de{' '}
                <strong className="text-teal-700">{effectiveStore?.name}</strong>. No afecta a las otras tiendas
                ni al stock.
              </p>

              {/* Subir / Bajar */}
              <div className="flex gap-2">
                {([['up', '↑ Subir'], ['down', '↓ Bajar']] as const).map(([dir, label]) => (
                  <button
                    key={dir}
                    type="button"
                    onClick={() => { setPriceDirection(dir); setPriceConfirming(false); }}
                    className={`flex-1 px-4 py-2 rounded-lg border font-semibold text-sm transition cursor-pointer ${
                      priceDirection === dir
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Porcentaje</label>
                  <div className="relative">
                    <input
                      type="number"
                      min={0}
                      max={priceDirection === 'down' ? 90 : 300}
                      step="0.5"
                      value={pricePercent}
                      onChange={(e) => {
                        setPriceConfirming(false);
                        setPricePercent(e.target.value === '' ? '' : Number(e.target.value));
                      }}
                      className="w-full pr-8 pl-4 py-2 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600"
                    />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 font-medium">%</span>
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Redondeo</label>
                  <select
                    value={priceRoundTo}
                    onChange={(e) => { setPriceConfirming(false); setPriceRoundTo(Number(e.target.value)); }}
                    className="w-full px-4 py-2 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600 cursor-pointer"
                  >
                    <option value={1}>Sin decimales ($142)</option>
                    <option value={0.5}>Al $0,50 más cercano</option>
                    <option value={0.01}>Exacto, con centavos</option>
                  </select>
                </div>
              </div>

              {/* Vista previa: cómo queda el catálogo ANTES de tocar nada */}
              {priceSignedPercent !== 0 && priceSamples.length > 0 && (
                <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-2">
                  <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Vista previa</p>
                  {priceSamples.map(sample => (
                    <div key={sample.id} className="flex items-center justify-between gap-3 text-sm">
                      <span className="text-slate-600 truncate">{sample.name}</span>
                      <span className="shrink-0 font-medium text-slate-500">
                        ${Number(sample.price).toFixed(2)}{' → '}
                        <span className={priceDirection === 'down' ? 'text-red-600 font-bold' : 'text-teal-700 font-bold'}>
                          ${previewPrice(sample.price).toFixed(priceRoundTo >= 1 ? 0 : 2)}
                        </span>
                      </span>
                    </div>
                  ))}
                  <div className="pt-2 border-t border-slate-200 flex items-center justify-between gap-3 text-sm">
                    <span className="text-slate-600 font-medium">Costo del inventario</span>
                    <span className="shrink-0 font-medium text-slate-500">
                      ${totalCost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}{' → '}
                      <span className={priceDirection === 'down' ? 'text-red-600 font-bold' : 'text-teal-700 font-bold'}>
                        ${totalCostAfter.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                    </span>
                  </div>
                </div>
              )}

              {priceError && (
                <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm font-medium">
                  {priceError}
                </div>
              )}

              {priceConfirming ? (
                <div className="bg-amber-50 border border-amber-300 rounded-lg p-4 space-y-3">
                  <p className="text-sm text-amber-900 font-medium">
                    Se va a {priceDirection === 'down' ? 'BAJAR' : 'SUBIR'} un{' '}
                    <strong>{Math.abs(priceSignedPercent)}%</strong> el precio de{' '}
                    <strong>{totalProducts}</strong> {totalProducts === 1 ? 'producto' : 'productos'} de{' '}
                    <strong>{effectiveStore?.name}</strong>. Se puede deshacer desde este mismo modal.
                  </p>
                  <div className="flex flex-wrap justify-end gap-3">
                    <button
                      type="button"
                      disabled={priceApplying}
                      onClick={() => setPriceConfirming(false)}
                      className="px-4 py-2 border border-slate-300 rounded-lg font-medium text-slate-700 hover:bg-slate-50 transition cursor-pointer disabled:opacity-50"
                    >
                      Volver
                    </button>
                    <button
                      type="button"
                      disabled={priceApplying}
                      onClick={applyBulkPriceUpdate}
                      className="px-4 py-2 bg-amber-600 text-white rounded-lg font-bold hover:bg-amber-700 transition cursor-pointer disabled:opacity-50"
                    >
                      {priceApplying ? 'Aplicando…' : 'Sí, aplicar a toda la tienda'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex justify-end gap-3 pt-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setPriceModalOpen(false)}
                    className="px-4 py-2 border border-slate-300 rounded-lg font-medium text-slate-700 hover:bg-slate-50 transition cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={priceSignedPercent === 0 || totalProducts === 0}
                    onClick={() => { setPriceError(null); setPriceConfirming(true); }}
                    className="px-4 py-2 bg-[#0f5c5c] text-white rounded-lg font-medium hover:bg-[#0a4545] transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    Revisar y aplicar
                  </button>
                </div>
              )}
            </div>
          )}
        </Modal>

        {/* MODAL: DESACTIVAR VARIOS PRODUCTOS */}
        <Modal isOpen={bulkOpen} onClose={closeBulk} title={`Eliminar ${selectedIds.size} producto(s)`}>
          {/* Modal devuelve null cerrado, pero los hijos se evaluan igual: sin
              este guardia se filtrarian los 2.500 productos en cada render. */}
          {bulkOpen && (() => {
            const sel = products.filter(pr => selectedIds.has(pr.id));
            const conStock = sel.filter(pr => pr.stock > 0);
            const unidades = conStock.reduce((a, pr) => a + pr.stock, 0);
            return (
              <div className="space-y-4">
                <p className="text-sm text-slate-600">
                  Se van a eliminar del inventario <strong>{sel.length} producto(s)</strong> de{' '}
                  {effectiveStore?.name ?? currentStore.name}. Dejan de aparecer en el inventario, en la caja
                  y en Consultar precio.
                </p>

                {/* Lo que de verdad hay que entender antes de aceptar. */}
                {unidades > 0 && (
                  <div className="bg-red-50 border border-red-300 text-red-800 text-sm rounded-lg px-3 py-3 leading-relaxed">
                    <p className="font-bold mb-1">⚠️ Te vas a llevar {unidades} unidades del conteo</p>
                    <p>
                      {conStock.length} de los seleccionados tienen stock. Al desactivarlos, esas{' '}
                      <strong>{unidades} unidades desaparecen del inventario</strong>. Si son duplicados y esa
                      mercancía existe de verdad, primero pásale las unidades a la ficha que vas a conservar.
                    </p>
                  </div>
                )}

                <div className="bg-slate-50 border border-slate-200 text-slate-600 text-xs rounded-lg px-3 py-2.5 leading-relaxed">
                  <p><strong>Eliminar acá no borra nada</strong> —igual que el botón de la papelera de cada
                  fila—: el producto se apaga y deja de aparecer, pero su ficha y sus ventas se quedan
                  guardadas, así que el historial y los reportes siguen cuadrando igual que antes.</p>
                  <p className="mt-1"><strong>Desde el POS no se puede deshacer:</strong> no hay botón para
                  reactivar un producto. Si te equivocas hay que corregirlo en la base de datos.</p>
                </div>

                <div className="border border-slate-200 rounded-lg max-h-52 overflow-y-auto divide-y divide-slate-100">
                  {sel.map(pr => (
                    <div key={pr.id} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                      <span className="min-w-0">
                        <span className="block font-medium text-slate-700 truncate">{pr.name}</span>
                        <span className="block text-slate-400 font-mono">
                          {pr.sku_barcode}
                          {formatVariant(pr.talla, pr.color) && ` · ${formatVariant(pr.talla, pr.color)}`}
                        </span>
                      </span>
                      <span className={`shrink-0 font-bold ${pr.stock > 0 ? 'text-red-600' : 'text-slate-400'}`}>
                        {pr.stock > 0 ? `${pr.stock} en stock` : 'sin stock'}
                      </span>
                    </div>
                  ))}
                </div>

                {unidades > 0 && (
                  <label className="flex items-start gap-2 text-sm text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={bulkAceptaStock}
                      onChange={e => setBulkAceptaStock(e.target.checked)}
                      className="w-4 h-4 mt-0.5 accent-red-600 cursor-pointer"
                    />
                    <span>Entiendo que esas {unidades} unidades salen del inventario.</span>
                  </label>
                )}

                {bulkError && (
                  <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm font-medium">
                    {bulkError}
                  </div>
                )}

                <div className="flex gap-3 pt-1">
                  <button
                    type="button"
                    onClick={closeBulk}
                    className="flex-1 py-2.5 rounded-lg border border-slate-300 text-slate-600 font-medium hover:bg-slate-50 transition cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleBulkDeactivate()}
                    disabled={bulkBusy || sel.length === 0 || (unidades > 0 && !bulkAceptaStock)}
                    className="flex-1 py-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-medium transition disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {bulkBusy ? 'Eliminando…' : `Eliminar ${sel.length}`}
                  </button>
                </div>
              </div>
            );
          })()}
        </Modal>

        {/* MODAL: CAMBIAR EL CÓDIGO DE BARRAS */}
        <Modal isOpen={!!barcodeTarget} onClose={closeBarcodeModal} title="Cambiar código de barras">
          {barcodeTarget && (
            <div className="space-y-4">
              <div>
                <p className="font-bold text-slate-800 leading-tight">{barcodeTarget.name}</p>
                {formatVariant(barcodeTarget.talla, barcodeTarget.color) && (
                  <p className="text-sm text-slate-500">{formatVariant(barcodeTarget.talla, barcodeTarget.color)}</p>
                )}
              </div>

              <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
                <p className="text-[10px] uppercase tracking-widest text-slate-400 font-bold">Código actual</p>
                <p className="font-mono text-slate-700">{barcodeTarget.sku_barcode}</p>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Código nuevo</label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    autoFocus
                    value={barcodeValue}
                    onChange={(e) => setBarcodeValue(e.target.value)}
                    onKeyDown={(e) => {
                      // El escáner manda Enter al final: así se cambia el código
                      // escaneando la etiqueta nueva, sin tocar el teclado.
                      if (e.key === 'Enter') { e.preventDefault(); void submitBarcodeChange(); }
                    }}
                    placeholder="Escribe el código nuevo..."
                    className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 font-mono focus:ring-2 focus:ring-teal-600 outline-none"
                  />
                  {/* Con la cámara solo se llena el campo: el cambio se confirma
                      con el botón, porque deja inservibles las etiquetas viejas. */}
                  <ScanButton onClick={() => setCameraTarget({ kind: 'barcode' })} />
                </div>
              </div>

              <div className="bg-amber-50 border border-amber-200 text-amber-800 text-xs rounded-lg px-3 py-2 font-medium leading-relaxed">
                ⚠️ Las etiquetas ya impresas con el código anterior <strong>dejarán de escanear</strong>.
                Hay que volver a etiquetar las unidades de este producto que estén en el piso de venta.
              </div>

              {barcodeError && (
                <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm font-medium">
                  {barcodeError}
                </div>
              )}

              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={closeBarcodeModal}
                  className="flex-1 py-2.5 rounded-lg border border-slate-300 text-slate-600 font-medium hover:bg-slate-50 transition cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={() => void submitBarcodeChange()}
                  disabled={barcodeSaving || !barcodeValue.trim()}
                  className="flex-1 py-2.5 rounded-lg bg-[#0f5c5c] hover:bg-[#0a4545] text-white font-medium transition disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  {barcodeSaving ? 'Guardando…' : 'Cambiar código'}
                </button>
              </div>
            </div>
          )}
        </Modal>

        {/* MODAL: VINCULAR A PRODUCTO PADRE */}
        <Modal isOpen={!!linkingProduct} onClose={closeLinkModal} title="Vincular a producto padre">
          {linkingProduct && (
            <div className="space-y-4">
              <div className="bg-teal-50 text-teal-800 text-xs font-semibold px-3 py-2 rounded-lg border border-teal-200">
                {linkingProduct.name} ({linkingProduct.sku_barcode})
              </div>
              {linkError && (
                <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm font-medium">{linkError}</div>
              )}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setLinkMode('new')}
                  className={`flex-1 px-3 py-2 rounded-lg border text-sm font-semibold transition cursor-pointer ${linkMode === 'new' ? 'bg-slate-800 text-white border-slate-800' : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'}`}
                >
                  Crear producto padre
                </button>
                <button
                  type="button"
                  onClick={() => setLinkMode('existing')}
                  className={`flex-1 px-3 py-2 rounded-lg border text-sm font-semibold transition cursor-pointer ${linkMode === 'existing' ? 'bg-slate-800 text-white border-slate-800' : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'}`}
                >
                  Usar uno existente
                </button>
              </div>

              {linkMode === 'new' ? (
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Nombre del producto padre</label>
                  <input
                    type="text"
                    value={linkNewGroupName}
                    onChange={(e) => setLinkNewGroupName(e.target.value)}
                    className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none"
                  />
                  <p className="text-xs text-slate-400 mt-1">Categoría y precio se toman de este producto ({categoryLabel(linkingProduct.category)}, ${linkingProduct.price.toFixed(2)}).</p>
                </div>
              ) : (
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Buscar producto padre</label>
                  <input
                    type="text"
                    value={linkGroupSearch}
                    onChange={(e) => setLinkGroupSearch(e.target.value)}
                    placeholder="Nombre del producto padre..."
                    className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none mb-2"
                  />
                  <div className="max-h-48 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                    {matchingGroups.length === 0 ? (
                      <p className="p-3 text-sm text-slate-400">Sin productos padre que coincidan.</p>
                    ) : matchingGroups.map(g => (
                      <button
                        key={g.id}
                        type="button"
                        disabled={linkSubmitting}
                        onClick={() => handleLinkExisting(g.id, g.name)}
                        className="w-full text-left p-3 hover:bg-teal-50 transition cursor-pointer disabled:opacity-50"
                      >
                        <p className="font-medium text-slate-800 text-sm">{g.name}</p>
                        <p className="text-xs text-slate-500">{categoryLabel(g.category)} · ${g.default_price.toFixed(2)}</p>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-3 pt-4 border-t border-slate-100">
                <button type="button" onClick={closeLinkModal} className="px-4 py-2 border border-slate-300 rounded-lg font-medium text-slate-700 hover:bg-slate-50 transition cursor-pointer">Cancelar</button>
                {linkMode === 'new' && (
                  <button
                    type="button"
                    disabled={linkSubmitting}
                    onClick={handleLinkCreateNew}
                    className="px-4 py-2 bg-[#0f5c5c] text-white rounded-lg font-medium hover:bg-[#0a4545] transition cursor-pointer disabled:opacity-50"
                  >
                    Crear y vincular
                  </button>
                )}
              </div>
            </div>
          )}
        </Modal>

        {/* MODAL: EDITAR NOMBRE DEL PRODUCTO PADRE */}
        <Modal isOpen={!!editingGroup} onClose={closeEditGroupModal} title="Editar producto padre">
          {editingGroup && (
            <div className="space-y-4">
              <div className="bg-teal-50 text-teal-800 text-xs font-semibold px-3 py-2 rounded-lg border border-teal-200">
                {categoryLabel(editingGroup.category)} · ${editingGroup.default_price.toFixed(2)}
              </div>
              {editGroupError && (
                <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm font-medium">{editGroupError}</div>
              )}
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Nombre</label>
                <input
                  type="text"
                  autoFocus
                  value={editGroupName}
                  onChange={(e) => setEditGroupName(e.target.value)}
                  onFocus={(e) => e.target.select()}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleSaveGroupName(); }}
                  className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none"
                />
                <p className="text-xs text-slate-400 mt-1">Solo cambia el nombre del producto padre; el nombre de cada variante (SKU) no se toca.</p>
              </div>
              <div className="flex justify-end gap-3 pt-4 border-t border-slate-100">
                <button type="button" onClick={closeEditGroupModal} className="px-4 py-2 border border-slate-300 rounded-lg font-medium text-slate-700 hover:bg-slate-50 transition cursor-pointer">Cancelar</button>
                <button
                  type="button"
                  disabled={editGroupSubmitting}
                  onClick={handleSaveGroupName}
                  className="px-4 py-2 bg-[#0f5c5c] text-white rounded-lg font-medium hover:bg-[#0a4545] transition cursor-pointer disabled:opacity-50"
                >
                  Guardar
                </button>
              </div>
            </div>
          )}
        </Modal>

        {/* MODAL: PRECIO DEL MODELO (💲) — todas las variantes de una vez */}
        <Modal isOpen={!!modelPriceGroup} onClose={closeModelPriceModal} title="Precio del modelo">
          {modelPriceGroup && (
            <div className="space-y-4">
              <div className="bg-teal-50 text-teal-800 text-xs font-semibold px-3 py-2 rounded-lg border border-teal-200">
                {modelPriceGroup.name} &middot; {categoryLabel(modelPriceGroup.category)} &middot; {modelPriceVariants.length} {modelPriceVariants.length === 1 ? 'variante' : 'variantes'}
              </div>

              {modelPriceMixed && (
                <div className="flex items-center gap-2 bg-red-50 border border-red-200 text-red-800 px-3 py-2.5 rounded-lg text-sm">
                  <CircleX className="w-5 h-5 shrink-0 text-red-600" />
                  Las variantes no tienen el mismo precio.
                </div>
              )}

              {modelPriceError && (
                <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm font-medium">{modelPriceError}</div>
              )}

              {/* Con precios distintos se elige cómo cambiar; con uno solo, es «todas a este precio». */}
              {modelPriceMixed && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {([
                    ['same', 'Todas al mismo precio', 'Quedan todas iguales'],
                    ['add', 'Sumar lo mismo a cada una', 'Se mantiene la diferencia entre tallas'],
                  ] as const).map(([mode, label, help]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => chooseModelPriceMode(mode)}
                      className={`text-left px-3 py-2.5 rounded-lg border transition cursor-pointer ${modelPriceMode === mode ? 'border-teal-600 bg-teal-50 ring-1 ring-teal-600' : 'border-slate-200 bg-white hover:bg-slate-50'}`}
                    >
                      <span className="flex items-center gap-2 text-sm font-bold text-slate-800">
                        <span className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${modelPriceMode === mode ? 'border-teal-600' : 'border-slate-300'}`}>
                          {modelPriceMode === mode && <span className="w-2 h-2 rounded-full bg-teal-600" />}
                        </span>
                        {label}
                      </span>
                      <span className="block text-xs text-slate-500 mt-0.5 pl-6">{help}</span>
                    </button>
                  ))}
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  {modelPriceEffMode === 'same' ? 'Precio nuevo ($)' : 'Sumar a cada una ($)'}
                </label>
                <div className="flex items-center gap-3 flex-wrap">
                  <input
                    type="number"
                    step="0.01"
                    autoFocus
                    value={modelPriceValue}
                    onChange={(e) => { setModelPriceValue(e.target.value === '' ? '' : Number(e.target.value)); setModelPriceError(null); }}
                    onFocus={(e) => e.target.select()}
                    onKeyDown={(e) => { if (e.key === 'Enter') handleSaveModelPrice(); }}
                    placeholder={modelPriceEffMode === 'same' ? '0.00' : 'Ej: 5'}
                    className={`w-36 p-2.5 border rounded-lg bg-white text-slate-800 font-semibold focus:ring-2 outline-none ${modelPriceProblem ? 'border-red-400 focus:ring-red-500' : 'border-slate-300 focus:ring-teal-600'}`}
                  />
                  {!modelPriceProblem && modelPriceChanged.length > 0 && (
                    <span className={`text-sm font-semibold ${modelPriceDown > 0 && modelPriceDown === modelPriceChanged.length ? 'text-red-600' : 'text-emerald-700'}`}>
                      {modelPriceDiffs.length === 1
                        ? `${modelPriceDiffs[0] > 0 ? '▲ Sube' : '▼ Baja'} $${Math.abs(modelPriceDiffs[0]).toFixed(2)} en ${modelPriceChanged.length === modelPriceVariants.length ? `las ${modelPriceVariants.length}` : `${modelPriceChanged.length} de ${modelPriceVariants.length}`}`
                        : `Cambian ${modelPriceChanged.length} de ${modelPriceVariants.length}`}
                    </span>
                  )}
                </div>
                {modelPriceProblem && <p className="text-xs text-red-600 font-medium mt-1">{modelPriceProblem}</p>}
                {/* Al abrir, el campo trae el precio de hoy: todavía no hay nada que guardar. */}
                {!modelPriceProblem && modelPriceValid && modelPriceChanged.length === 0 && (
                  <p className="text-xs text-slate-500 mt-1">
                    {modelPriceEffMode === 'same' ? 'Escribe el precio nuevo.' : 'Escribe cuánto sumar.'}
                  </p>
                )}
                {!modelPriceProblem && modelPriceEffMode === 'add' && !modelPriceRaiseOnly && (
                  <p className="text-xs text-slate-400 mt-1">Para bajar, escribe un número negativo (ej: -5).</p>
                )}
                {!modelPriceProblem && modelPriceRaiseOnly && (
                  <p className="text-xs text-slate-400 mt-1">Solo se puede subir. El dueño lo verá en Novedades.</p>
                )}
                {!modelPriceProblem && !isOwner && !modelPriceRaiseOnly && (
                  <p className="text-xs text-slate-400 mt-1">Puedes subir o bajar. El dueño lo verá en Novedades.</p>
                )}
              </div>

              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <div className="max-h-72 overflow-y-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 sticky top-0">
                      <tr className="text-[11px] uppercase tracking-wide text-slate-500">
                        <th className="text-left font-semibold px-3 py-2">Variante</th>
                        <th className="text-right font-semibold px-3 py-2">Antes</th>
                        <th className="text-right font-semibold px-3 py-2">Después</th>
                      </tr>
                    </thead>
                    <tbody>
                      {modelPricePreview.map(({ v, before, after }) => (
                        <tr key={v.id} className="border-t border-slate-100">
                          <td className="px-3 py-1.5 text-slate-700">{variantLabel(v.talla, v.color)}</td>
                          <td className={`px-3 py-1.5 text-right ${after !== before ? 'text-slate-400 line-through' : 'text-slate-600'}`}>${before.toFixed(2)}</td>
                          <td className={`px-3 py-1.5 text-right font-bold ${after > before ? 'text-emerald-700' : after < before ? 'text-red-600' : 'text-slate-400 font-normal'}`}>
                            {after !== before ? `$${after.toFixed(2)}` : 'sin cambio'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="flex justify-end gap-3 pt-4 border-t border-slate-100">
                <button type="button" onClick={closeModelPriceModal} className="px-4 py-2 border border-slate-300 rounded-lg font-medium text-slate-700 hover:bg-slate-50 transition cursor-pointer">Cancelar</button>
                <button
                  type="button"
                  disabled={!modelPriceCanSave}
                  onClick={handleSaveModelPrice}
                  className="px-4 py-2 bg-[#0f5c5c] text-white rounded-lg font-medium hover:bg-[#0a4545] transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {modelPriceSaving
                    ? 'Guardando…'
                    : modelPriceVariants.length === 1
                      ? 'Guardar'
                    : modelPriceChanged.length > 0 && modelPriceChanged.length < modelPriceVariants.length
                      ? `Guardar ${modelPriceChanged.length} de ${modelPriceVariants.length}`
                      : `Guardar las ${modelPriceVariants.length}`}
                </button>
              </div>
            </div>
          )}
        </Modal>

        {/* MODAL: AGREGAR VARIANTE A UN PRODUCTO PADRE EXISTENTE */}
        <Modal isOpen={!!addingVariantGroup} onClose={requestCloseAddVariantModal} title="Agregar variante">
          {addingVariantGroup && (
            <div className="space-y-4">
              <div className="bg-teal-50 text-teal-800 text-xs font-semibold px-3 py-2 rounded-lg border border-teal-200">
                {addingVariantGroup.name} &middot; {categoryLabel(addingVariantGroup.category)}
              </div>
              {addVariantError && (
                <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm font-medium">{addVariantError}</div>
              )}
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Código de Barras (Escanea o deja vacío)</label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    autoFocus
                    value={addVariantSku}
                    onChange={(e) => setAddVariantSku(e.target.value)}
                    placeholder="Escanea el código aquí..."
                    className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none"
                  />
                  <ScanButton onClick={() => setCameraTarget({ kind: 'addVariant' })} />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Talla</label>
                  <input
                    type="text"
                    value={addVariantTalla}
                    onChange={(e) => setAddVariantTalla(e.target.value)}
                    placeholder="S, M, 10..."
                    className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Color</label>
                  <input
                    type="text"
                    value={addVariantColor}
                    onChange={(e) => setAddVariantColor(e.target.value)}
                    placeholder="Negro, Beige..."
                    className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Stock ({effectiveStore?.name ?? currentStore.name})</label>
                  <input
                    type="number"
                    value={addVariantStock}
                    onChange={(e) => setAddVariantStock(e.target.value === '' ? '' : Number(e.target.value))}
                    onFocus={(e) => e.target.select()}
                    className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Precio ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={addVariantPrice}
                    onChange={(e) => setAddVariantPrice(e.target.value === '' ? '' : Number(e.target.value))}
                    onFocus={(e) => e.target.select()}
                    className="w-full p-2.5 border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-teal-600 outline-none"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-3 pt-4 border-t border-slate-100">
                <button type="button" onClick={requestCloseAddVariantModal} disabled={addVariantSubmitting} className="px-4 py-2 border border-slate-300 rounded-lg font-medium text-slate-700 hover:bg-slate-50 transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">Cancelar</button>
                <button
                  type="button"
                  disabled={addVariantSubmitting}
                  onClick={handleAddVariantSubmit}
                  className="px-4 py-2 bg-[#0f5c5c] text-white rounded-lg font-medium hover:bg-[#0a4545] transition cursor-pointer disabled:opacity-50"
                >
                  Agregar variante
                </button>
              </div>
            </div>
          )}
        </Modal>
      </div>

      {/* TRANSFERENCIAS ENTRE TIENDAS: ventana de transferir y el historial. */}
      <div className="print:hidden">
        <TransferModal
          isOpen={!!transferTarget}
          onClose={() => setTransferTarget(null)}
          onDone={() => { if (viewStoreId) void refreshInventory(viewStoreId); }}
          onMoved={handleProductMoved}
          product={transferTarget?.product ?? null}
          stores={stores}
          fromStoreId={transferTarget?.fromStoreId ?? null}
          toStoreId={transferTarget?.toStoreId ?? null}
          source="inventory"
          title={`Pasar a ${otherViewStore?.name ?? 'la otra tienda'}`}
          allowMove
          moveOnly
          groupInfo={transferTarget?.groupInfo ?? null}
          showNote
          requireNote
          confirmNegative
          showSuccess
        />

        <Modal isOpen={historyOpen} onClose={() => setHistoryOpen(false)} title="Historial de transferencias">
          {historyLoading ? (
            <p className="text-slate-500">Cargando…</p>
          ) : historyError ? (
            <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm font-medium">{historyError}</div>
          ) : historyRows.length === 0 ? (
            <p className="text-slate-500">Todavía no se ha hecho ninguna transferencia.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm min-w-[760px]">
                <thead className="text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="py-2 pr-3 font-semibold">Fecha</th>
                    <th className="py-2 pr-3 font-semibold">Quién</th>
                    <th className="py-2 pr-3 font-semibold">Producto</th>
                    <th className="py-2 pr-3 font-semibold text-center">Cant.</th>
                    <th className="py-2 pr-3 font-semibold">Movimiento</th>
                    <th className="py-2 pr-3 font-semibold">Motivo</th>
                    <th className="py-2 font-semibold">Hecho desde</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {historyRows.map(t => {
                    const storeNameOf = (id: string) => shortStoreName(stores.find(st => st.id === id)?.name);
                    const variant = formatVariant(t.products?.talla, t.products?.color);
                    return (
                      <tr key={t.id}>
                        <td className="py-2 pr-3 text-slate-600 whitespace-nowrap">
                          {new Date(t.created_at).toLocaleString('es-VE', {
                            timeZone: 'America/Caracas', day: '2-digit', month: '2-digit', year: 'numeric',
                            hour: '2-digit', minute: '2-digit', hour12: true,
                          })}
                        </td>
                        <td className="py-2 pr-3 text-slate-700">{t.profiles?.full_name ?? '—'}</td>
                        <td className="py-2 pr-3">
                          <span className="font-medium text-slate-800">{t.products?.name ?? 'Producto'}</span>
                          <span className="block text-xs text-slate-500">
                            {variant && `${variant} · `}<span className="font-mono">{t.products?.sku_barcode}</span>
                          </span>
                        </td>
                        <td className="py-2 pr-3 text-center font-bold text-slate-800">{t.quantity}</td>
                        <td className="py-2 pr-3 text-slate-700 whitespace-nowrap">
                          De {storeNameOf(t.from_store_id)} a {storeNameOf(t.to_store_id)}
                          {t.changes_owner && (
                            <span className="block text-xs font-semibold text-teal-700">
                              Pasó a ser de {storeNameOf(t.to_store_id)}
                            </span>
                          )}
                        </td>
                        <td className="py-2 pr-3 text-slate-700 min-w-[10rem]">{t.note ?? <span className="text-slate-300">—</span>}</td>
                        <td className="py-2 text-slate-600">{TRANSFER_SOURCE_LABEL[t.source] ?? t.source}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <p className="mt-3 text-xs text-slate-400">Se muestran los últimos 100 movimientos.</p>
            </div>
          )}
        </Modal>
      </div>

      {/* VISTA DE IMPRESIÓN */}
      {selectedProduct && (
        <div className="hidden print:block">
          <BarcodeLabel
            name={promoName}
            skuBarcode={selectedProduct.sku_barcode}
            talla={selectedProduct.talla}
            color={selectedProduct.color}
            price={finalPrice}
            originalPrice={discountPercent > 0 ? originalPrice : null}
            showPrice={!labelWithoutPrice}
          />
        </div>
      )}

      <CameraScanner
        isOpen={!!cameraTarget}
        onClose={() => setCameraTarget(null)}
        onScan={handleCameraScan}
        title={cameraTarget?.kind === 'search' ? 'Buscar por código' : 'Leer código de barras'}
      />
    </>
  );
}
