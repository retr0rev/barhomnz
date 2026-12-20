/**
 * Purchases page (v2) — three tabs:
 *  1. Purchase Orders (new workflow: stats, filters, table, receive/cancel,
 *     detail drawer with progress + linked invoices, new PO modal).
 *  2. Purchase Invoices (existing Barhomnz ledger: restyled stats/table,
 *     legacy PurchaseDetail drawer, create/edit invoice modal, opening import).
 *  3. Suppliers (directory with search/add/edit/archive/restore/delete).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  Building2,
  CircleAlert,
  CircleCheck,
  CircleX,
  ClipboardList,
  Download,
  Eye,
  FileUp,
  Mail,
  PackageCheck,
  PackageSearch,
  Pencil,
  Phone,
  Plus,
  ReceiptText,
  RefreshCw,
  Scale,
  Search,
  Trash2,
  TriangleAlert,
  Truck,
  Wallet,
} from 'lucide-react'
import { toast } from 'sonner'
import type { PurchasePaymentStatus } from '../../shared/types'
import {
  ApiRequestError,
  exportCsvUrl,
  productsApi,
  purchaseOrdersApi,
  purchasesApi,
  suppliersApi,
  type ProductSummary,
  type PurchaseDto,
  type PurchaseOrderDetailDto,
  type PurchaseOrderDto,
  type PurchaseOrderStatus,
  type SupplierDto,
} from '../lib/api'
import { saveUrl } from '../lib/download'
import { cn } from '../lib/cn'
import {
  PO_STATUSES,
  PO_STATUS_LABELS,
  PO_STATUS_TONES,
  PURCHASE_STATUS_LABELS,
} from '../lib/constants'
import { formatMoney, formatNumber, getInitials } from '../lib/format'
import { navigate } from '../lib/router'
import { useAppStore } from '../store/useAppStore'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { fill, tr } from '../i18n/v2/tr'
import purchasesStrings from '../i18n/v2/purchases'
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Drawer,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  Segmented,
  Skeleton,
  StatCard,
  type BadgeTone,
  type SegmentOption,
} from '../components/kit'
import { PurchaseDetail } from '../components/PurchaseDetail'
import { OpeningImport } from '../components/OpeningImport'
import {
  NewPurchaseOrderModal,
  type NewPurchaseOrderInitialItem,
} from '../components/purchases/NewPurchaseOrderModal'
import { ReceivePurchaseModal } from '../components/purchases/ReceivePurchaseModal'
import { PODetailDrawer } from '../components/purchases/PODetailDrawer'
import { SupplierFormModal } from '../components/purchases/SupplierFormModal'
import { PurchaseInvoiceModal } from '../components/purchases/PurchaseInvoiceModal'
import { PriceComparisonTab } from '../components/purchases/PriceComparisonTab'
import {
  errorMessage,
  formatMaybeDate,
  formatTimestamp,
  InlineRefreshError,
  invoicesLabel,
  ordersLabel,
  poItemsLabel,
  supplierCountLabel,
  type PurchasesStrings,
} from '../components/purchases/helpers'

type PurchaseTab = 'orders' | 'invoices' | 'suppliers' | 'prices'
type PoStatusFilter = 'all' | PurchaseOrderStatus
type InvoiceStatusFilter = 'all' | PurchasePaymentStatus

const INVOICE_STATUSES: readonly PurchasePaymentStatus[] = ['unpaid', 'partial', 'paid']
const PURCHASE_TABS: readonly PurchaseTab[] = ['orders', 'invoices', 'suppliers', 'prices']

function isPurchaseTab(value: string | undefined): value is PurchaseTab {
  return value !== undefined && (PURCHASE_TABS as readonly string[]).includes(value)
}

/** Parse a positive integer route param (reorder deep links). */
function positiveIntParam(value: string | undefined): number | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function timestampMs(value: string): number {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : 0
}

function paymentBadgeTone(status: PurchasePaymentStatus): BadgeTone {
  if (status === 'paid') return 'success'
  if (status === 'partial') return 'warning'
  return 'neutral'
}

/** Invoice payable incl. input VAT (falls back to subtotal + tax for older rows). */
function payableUsdCents(purchase: PurchaseDto): number {
  return (
    purchase.totalDueUsdCents ??
    purchase.totalCostUsdCents + (purchase.taxUsdCents ?? 0)
  )
}

function poActionError(err: unknown, strings: PurchasesStrings): string {
  if (err instanceof ApiRequestError) {
    if (err.code === 'PO_NOT_FOUND') return strings.orders.receiveModal.errNotFound
    if (err.code === 'PO_ALREADY_CANCELLED') return strings.orders.cancel.errAlreadyCancelled
    if (err.code === 'PO_HAS_RECEIPTS') return strings.orders.cancel.errHasReceipts
    if (err.code === 'PO_FULLY_RECEIVED') return strings.orders.receiveModal.errFullyReceived
    if (err.code === 'PO_RECEIVE_EXCEEDS') return strings.orders.receiveModal.errExceeds
  }
  return errorMessage(err) || strings.common.genericError
}

function ChipLabel({
  label,
  count,
  loading,
  lang,
}: {
  label: string
  count: number
  loading: boolean
  lang: Lang
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span>{label}</span>
      <span className="num text-[10.5px] opacity-60">
        {loading ? '…' : formatNumber(count, 0, 0, lang)}
      </span>
    </span>
  )
}

function TableSkeleton({ columns, rows = 6 }: { columns: number; rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }).map((_, rowIndex) => (
        <tr key={rowIndex} className="border-t border-line/70">
          {Array.from({ length: columns }).map((__, cellIndex) => (
            <td key={cellIndex} className="px-3 py-3.5">
              <Skeleton
                className={cn(
                  'h-3.5',
                  cellIndex === 0
                    ? 'w-24'
                    : cellIndex === columns - 1
                      ? 'ms-auto w-20'
                      : 'w-16',
                )}
              />
            </td>
          ))}
        </tr>
      ))}
    </>
  )
}

export default function PurchasesPage({
  params,
}: {
  params?: Record<string, string>
}) {
  const { lang } = useI18n()
  const strings = tr(purchasesStrings, lang)
  const bumpData = useAppStore((state) => state.bumpData)

  /* ------------------------------- data -------------------------------- */

  const [suppliers, setSuppliers] = useState<SupplierDto[]>([])
  const [products, setProducts] = useState<ProductSummary[]>([])
  const [orders, setOrders] = useState<PurchaseOrderDto[]>([])
  const [invoices, setInvoices] = useState<PurchaseDto[]>([])
  const [initialLoading, setInitialLoading] = useState(true)
  const [fatal, setFatal] = useState(false)
  const [fatalMessage, setFatalMessage] = useState('')
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const hasLoadedRef = useRef(false)

  const loadAll = useCallback(async () => {
    setInitialLoading(true)
    setFatal(false)
    try {
      const [nextSuppliers, nextProducts, nextOrders, nextInvoices] = await Promise.all([
        suppliersApi.list(true),
        productsApi.list(),
        purchaseOrdersApi.list(),
        purchasesApi.list(),
      ])
      setSuppliers(nextSuppliers)
      setProducts(nextProducts)
      setOrders(nextOrders)
      setInvoices(nextInvoices)
      hasLoadedRef.current = true
      setRefreshError(null)
    } catch (err) {
      if (hasLoadedRef.current) {
        setRefreshError(errorMessage(err))
      } else {
        setFatal(true)
        setFatalMessage(errorMessage(err))
      }
    } finally {
      setInitialLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const reloadSuppliers = useCallback(async () => {
    try {
      setSuppliers(await suppliersApi.list(true))
      setRefreshError(null)
    } catch (err) {
      setRefreshError(errorMessage(err))
    }
  }, [])

  const reloadOrders = useCallback(async () => {
    try {
      setOrders(await purchaseOrdersApi.list())
      setRefreshError(null)
    } catch (err) {
      setRefreshError(errorMessage(err))
    }
  }, [])

  const reloadInvoices = useCallback(async () => {
    try {
      setInvoices(await purchasesApi.list())
      setRefreshError(null)
    } catch (err) {
      setRefreshError(errorMessage(err))
    }
  }, [])

  const reloadProducts = useCallback(async () => {
    try {
      setProducts(await productsApi.list())
    } catch {
      // Keep the current catalog; the mutation itself already succeeded.
    }
  }, [])

  /* ------------------------------- tabs --------------------------------- */

  const [tab, setTab] = useState<PurchaseTab>('orders')
  const tabRef = useRef<PurchaseTab>('orders')
  useEffect(() => {
    tabRef.current = tab
  }, [tab])

  const consumedParamsRef = useRef(false)

  /* --------------------- reorder deep-link (reports) --------------------- */

  // Captured once from `#/purchases?newPoProduct=..&newPoQty=..`; consumed
  // once data is loaded (below), then cleared from the URL so a refresh does
  // not reopen the modal.
  const [deepLink, setDeepLink] = useState<{
    productId: number
    qty: number
  } | null>(null)

  useEffect(() => {
    if (consumedParamsRef.current) return
    consumedParamsRef.current = true
    const requested = params?.tab
    if (isPurchaseTab(requested)) {
      setTab(requested)
      tabRef.current = requested
    }
    const productId = positiveIntParam(params?.newPoProduct)
    if (productId !== null) {
      const qty = positiveIntParam(params?.newPoQty) ?? 1
      setDeepLink({ productId, qty })
      if (!isPurchaseTab(requested)) {
        setTab('orders')
        tabRef.current = 'orders'
      }
    }
    if (params && Object.keys(params).length > 0) navigate('purchases')
  }, [params])

  /* --------------------------- shared UI state -------------------------- */

  const [exporting, setExporting] = useState(false)
  const [poQuery, setPoQuery] = useState('')
  const [poStatus, setPoStatus] = useState<PoStatusFilter>('all')
  const [invoiceQuery, setInvoiceQuery] = useState('')
  const [invoiceStatus, setInvoiceStatus] = useState<InvoiceStatusFilter>('all')
  const [supplierQuery, setSupplierQuery] = useState('')
  const [busySupplierId, setBusySupplierId] = useState<number | null>(null)

  async function handleExport() {
    if (exporting) return
    setExporting(true)
    try {
      const saved = await saveUrl(exportCsvUrl('purchases'), 'barhomnz-purchases.csv')
      if (saved) toast.success(strings.page.exportSuccess)
    } catch {
      toast.error(strings.page.exportError)
    } finally {
      setExporting(false)
    }
  }

  /* --------------------------- purchase orders -------------------------- */

  const [newOrderOpen, setNewOrderOpen] = useState(false)
  const [poInitialItems, setPoInitialItems] = useState<
    NewPurchaseOrderInitialItem[] | undefined
  >(undefined)
  const deepLinkHandledRef = useRef(false)

  // Open the new-PO modal prefilled from a reorder report deep link, once the
  // catalog/suppliers/orders have finished loading.
  useEffect(() => {
    if (!deepLink || deepLinkHandledRef.current) return
    if (initialLoading || fatal) return
    deepLinkHandledRef.current = true
    const product = products.find((entry) => entry.id === deepLink.productId)
    if (!product) {
      toast.error(strings.orders.newModal.errProductMissing)
      setDeepLink(null)
      return
    }
    setPoInitialItems([{ productId: product.id, qty: deepLink.qty }])
    setTab('orders')
    tabRef.current = 'orders'
    setNewOrderOpen(true)
    setDeepLink(null)
  }, [deepLink, initialLoading, fatal, products, strings])

  const [detailId, setDetailId] = useState<number | null>(null)
  const [detail, setDetail] = useState<PurchaseOrderDetailDto | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const detailReq = useRef(0)

  const [receiveTarget, setReceiveTarget] = useState<{
    detail: PurchaseOrderDetailDto
    fromDrawer: boolean
  } | null>(null)
  const [receiveFetchId, setReceiveFetchId] = useState<number | null>(null)
  const [cancelTarget, setCancelTarget] = useState<{
    order: PurchaseOrderDto
    fromDrawer: boolean
  } | null>(null)
  const [cancelling, setCancelling] = useState(false)

  const poStatusCounts = useMemo(() => {
    const counts: Record<PoStatusFilter, number> = {
      all: orders.length,
      ordered: 0,
      partial: 0,
      received: 0,
      cancelled: 0,
    }
    for (const order of orders) counts[order.status] += 1
    return counts
  }, [orders])

  const filteredOrders = useMemo(() => {
    const q = poQuery.trim().toLowerCase()
    return orders
      .filter((order) => {
        if (poStatus !== 'all' && order.status !== poStatus) return false
        if (q) {
          const haystack = `${order.poNo} ${order.supplierName}`.toLowerCase()
          if (!haystack.includes(q)) return false
        }
        return true
      })
      .sort(
        (a, b) => timestampMs(b.createdAt) - timestampMs(a.createdAt) || b.id - a.id,
      )
  }, [orders, poStatus, poQuery])

  const poSummary = useMemo(() => {
    let open = 0
    let received = 0
    let cancelled = 0
    let openValue = 0
    let receivedValue = 0
    for (const order of orders) {
      if (order.status === 'ordered' || order.status === 'partial') {
        open += 1
        openValue += order.totalUsdCents
      } else if (order.status === 'received') {
        received += 1
        receivedValue += order.totalUsdCents
      } else if (order.status === 'cancelled') {
        cancelled += 1
      }
    }
    return { total: orders.length, open, received, cancelled, openValue, receivedValue }
  }, [orders])

  const hasPoFilters = poStatus !== 'all' || poQuery.trim() !== ''

  function clearPoFilters() {
    setPoStatus('all')
    setPoQuery('')
  }

  async function openOrderDetail(id: number) {
    const req = ++detailReq.current
    setDetailId(id)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    try {
      const next = await purchaseOrdersApi.get(id)
      if (req !== detailReq.current) return
      setDetail(next)
    } catch (err) {
      if (req !== detailReq.current) return
      setDetailError(errorMessage(err) || strings.orders.drawer.loadErrorTitle)
    } finally {
      if (req === detailReq.current) setDetailLoading(false)
    }
  }

  function closeOrderDetail() {
    detailReq.current += 1
    setDetailId(null)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(false)
  }

  async function openReceiveFromRow(order: PurchaseOrderDto) {
    if (receiveFetchId !== null) return
    setReceiveFetchId(order.id)
    try {
      const fetched = await purchaseOrdersApi.get(order.id)
      if (tabRef.current !== 'orders') return
      setReceiveTarget({ detail: fetched, fromDrawer: false })
    } catch (err) {
      toast.error(poActionError(err, strings))
    } finally {
      setReceiveFetchId(null)
    }
  }

  function handleReceiveDone(updated: PurchaseOrderDetailDto) {
    const fromDrawer = receiveTarget?.fromDrawer ?? false
    setReceiveTarget(null)
    void reloadOrders()
    void reloadInvoices()
    void reloadProducts()
    bumpData()
    if (fromDrawer) {
      detailReq.current += 1
      setDetailId(updated.purchaseOrder.id)
      setDetail(updated)
      setDetailError(null)
      setDetailLoading(false)
    }
    toast.success(
      fill(
        updated.purchaseOrder.status === 'received'
          ? strings.orders.receiveModal.toastFull
          : strings.orders.receiveModal.toastPartial,
        { poNo: updated.purchaseOrder.poNo },
      ),
    )
  }

  async function handleCancelConfirm() {
    if (!cancelTarget || cancelling) return
    const { order, fromDrawer } = cancelTarget
    setCancelling(true)
    try {
      const updated = await purchaseOrdersApi.cancel(order.id)
      toast.success(fill(strings.orders.cancel.toastCancelled, { poNo: order.poNo }))
      if (fromDrawer) {
        detailReq.current += 1
        setDetailId(updated.purchaseOrder.id)
        setDetail(updated)
        setDetailError(null)
        setDetailLoading(false)
      }
      setCancelTarget(null)
      void reloadOrders()
      bumpData()
    } catch (err) {
      toast.error(poActionError(err, strings))
    } finally {
      setCancelling(false)
    }
  }

  function handleOrderCreated(created: PurchaseOrderDetailDto) {
    setNewOrderOpen(false)
    setPoInitialItems(undefined)
    void reloadOrders()
    bumpData()
    toast.success(
      fill(strings.orders.cancel.toastCreated, { poNo: created.purchaseOrder.poNo }),
    )
    void openOrderDetail(created.purchaseOrder.id)
  }

  function openLinkedInvoice(purchaseId: number) {
    closeOrderDetail()
    setInvoiceDetailId(purchaseId)
    setTab('invoices')
    void reloadInvoices()
  }

  /* --------------------------- purchase invoices ------------------------ */

  const [invoiceDetailId, setInvoiceDetailId] = useState<number | null>(null)
  const [invoiceModal, setInvoiceModal] = useState<
    { mode: 'create' } | { mode: 'edit'; purchase: PurchaseDto } | null
  >(null)
  const [openingOpen, setOpeningOpen] = useState(false)

  const selectedInvoice =
    invoiceDetailId === null
      ? null
      : invoices.find((purchase) => purchase.id === invoiceDetailId) ?? null

  const invoiceStatusCounts = useMemo(() => {
    const counts: Record<InvoiceStatusFilter, number> = {
      all: invoices.length,
      unpaid: 0,
      partial: 0,
      paid: 0,
    }
    for (const purchase of invoices) counts[purchase.paymentStatus] += 1
    return counts
  }, [invoices])

  const filteredInvoices = useMemo(() => {
    const q = invoiceQuery.trim().toLowerCase()
    return invoices
      .filter((purchase) => {
        if (invoiceStatus !== 'all' && purchase.paymentStatus !== invoiceStatus) return false
        if (q) {
          const haystack = `${purchase.supplierName} ${purchase.invoiceRef ?? ''} ${purchase.id}`.toLowerCase()
          if (!haystack.includes(q)) return false
        }
        return true
      })
      .sort(
        (a, b) => timestampMs(b.receivedAt) - timestampMs(a.receivedAt) || b.id - a.id,
      )
  }, [invoices, invoiceStatus, invoiceQuery])

  const invoiceSummary = useMemo(() => {
    let totalValue = 0
    let unpaid = 0
    let unpaidValue = 0
    let partial = 0
    let partialRemaining = 0
    let paid = 0
    let paidValue = 0
    for (const purchase of invoices) {
      const payable = payableUsdCents(purchase)
      totalValue += payable
      if (purchase.paymentStatus === 'unpaid') {
        unpaid += 1
        unpaidValue += payable
      } else if (purchase.paymentStatus === 'partial') {
        partial += 1
        partialRemaining += purchase.balanceUsdCents
      } else if (purchase.paymentStatus === 'paid') {
        paid += 1
        paidValue += payable
      }
    }
    return {
      total: invoices.length,
      totalValue,
      unpaid,
      unpaidValue,
      partial,
      partialRemaining,
      paid,
      paidValue,
    }
  }, [invoices])

  const hasInvoiceFilters = invoiceStatus !== 'all' || invoiceQuery.trim() !== ''

  function clearInvoiceFilters() {
    setInvoiceStatus('all')
    setInvoiceQuery('')
  }

  const handleInvoiceChanged = useCallback(async () => {
    await reloadInvoices()
    await reloadProducts()
    bumpData()
  }, [reloadInvoices, reloadProducts, bumpData])

  function handleInvoiceDeleted() {
    setInvoiceDetailId(null)
    void reloadInvoices()
    void reloadProducts()
    bumpData()
    toast.success(strings.invoices.table.toastDeleted)
  }

  function openEditInvoice(purchase: PurchaseDto) {
    setInvoiceDetailId(null)
    setInvoiceModal({ mode: 'edit', purchase })
  }

  function handleInvoiceSaved(result: { mode: 'create' | 'edit'; purchase: PurchaseDto }) {
    setInvoiceModal(null)
    void reloadInvoices()
    void reloadProducts()
    bumpData()
    toast.success(
      result.mode === 'edit'
        ? strings.invoices.table.toastUpdated
        : strings.invoices.table.toastPosted,
    )
  }

  function handleOpeningImported() {
    void reloadInvoices()
    void reloadProducts()
    void reloadSuppliers()
    void reloadOrders()
    bumpData()
    toast.success(strings.invoices.opening.toastImported)
  }

  function handleProductCreated(product: ProductSummary) {
    setProducts((previous) =>
      previous.some((entry) => entry.id === product.id) ? previous : [...previous, product],
    )
  }

  /* ------------------------------ suppliers ----------------------------- */

  const [supplierModal, setSupplierModal] = useState<
    { mode: 'create' } | { mode: 'edit'; supplier: SupplierDto } | null
  >(null)
  const [supplierDelete, setSupplierDelete] = useState<SupplierDto | null>(null)
  const [deletingSupplier, setDeletingSupplier] = useState(false)

  const collator = useMemo(() => new Intl.Collator(lang === 'ar' ? 'ar' : 'en'), [lang])

  const filteredSuppliers = useMemo(() => {
    const q = supplierQuery.trim().toLowerCase()
    return suppliers
      .filter((supplier) => {
        if (!q) return true
        const haystack = `${supplier.name} ${supplier.phone ?? ''} ${supplier.email ?? ''} ${supplier.address ?? ''} ${supplier.notes ?? ''}`.toLowerCase()
        return haystack.includes(q)
      })
      .sort(
        (a, b) =>
          Number(b.active) - Number(a.active) ||
          collator.compare(a.name, b.name) ||
          a.id - b.id,
      )
  }, [suppliers, supplierQuery, collator])

  const ordersBySupplier = useMemo(() => {
    const map = new Map<number, number>()
    for (const order of orders) {
      map.set(order.supplierId, (map.get(order.supplierId) ?? 0) + 1)
    }
    return map
  }, [orders])

  const hasSupplierQuery = supplierQuery.trim() !== ''

  function handleSupplierSaved(result: { name: string; created: boolean }) {
    setSupplierModal(null)
    void reloadSuppliers()
    bumpData()
    toast.success(
      fill(
        result.created ? strings.suppliers.toasts.created : strings.suppliers.toasts.updated,
        { name: result.name },
      ),
    )
  }

  async function toggleSupplierActive(supplier: SupplierDto) {
    if (busySupplierId !== null) return
    setBusySupplierId(supplier.id)
    try {
      await suppliersApi.update(supplier.id, { active: !supplier.active })
      await reloadSuppliers()
      bumpData()
      toast.success(
        fill(
          supplier.active
            ? strings.suppliers.toasts.archived
            : strings.suppliers.toasts.restored,
          { name: supplier.name },
        ),
      )
    } catch (err) {
      toast.error(errorMessage(err) || strings.suppliers.toasts.saveError)
    } finally {
      setBusySupplierId(null)
    }
  }

  async function handleDeleteSupplier() {
    if (!supplierDelete || deletingSupplier) return
    const target = supplierDelete
    setDeletingSupplier(true)
    try {
      await suppliersApi.remove(target.id)
      toast.success(fill(strings.suppliers.toasts.deleted, { name: target.name }))
      setSupplierDelete(null)
      await reloadSuppliers()
      bumpData()
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'SUPPLIER_IN_USE') {
        toast.error(strings.suppliers.toasts.inUse)
      } else {
        toast.error(errorMessage(err) || strings.suppliers.toasts.deleteError)
      }
    } finally {
      setDeletingSupplier(false)
    }
  }

  /* ---------------------------- header + tabs --------------------------- */

  const pageSubtitle =
    tab === 'orders'
      ? strings.page.subtitleOrders
      : tab === 'invoices'
        ? strings.page.subtitleInvoices
        : tab === 'suppliers'
          ? strings.page.subtitleSuppliers
          : strings.page.subtitlePrices

  function openNewOrder() {
    setPoInitialItems(undefined)
    setNewOrderOpen(true)
  }

  const headerActions =
    tab === 'orders' ? (
      <>
        <Button
          icon={<Plus className="size-4" />}
          onClick={openNewOrder}
          disabled={initialLoading || fatal}
        >
          {strings.page.actions.newOrder}
        </Button>
        <Button
          variant="secondary"
          icon={<Download className="size-4" />}
          loading={exporting}
          onClick={() => void handleExport()}
        >
          {strings.page.actions.exportCsv}
        </Button>
      </>
    ) : tab === 'invoices' ? (
      <>
        <Button
          icon={<Plus className="size-4" />}
          onClick={() => setInvoiceModal({ mode: 'create' })}
          disabled={initialLoading || fatal}
        >
          {strings.page.actions.newInvoice}
        </Button>
        <Button
          variant="secondary"
          icon={<FileUp className="size-4" />}
          onClick={() => setOpeningOpen(true)}
          disabled={initialLoading || fatal}
        >
          {strings.page.actions.openingImport}
        </Button>
        <Button
          variant="secondary"
          icon={<Download className="size-4" />}
          loading={exporting}
          onClick={() => void handleExport()}
        >
          {strings.page.actions.exportCsv}
        </Button>
      </>
    ) : tab === 'suppliers' ? (
      <Button
        icon={<Plus className="size-4" />}
        onClick={() => setSupplierModal({ mode: 'create' })}
        disabled={initialLoading || fatal}
      >
        {strings.page.actions.newSupplier}
      </Button>
    ) : undefined

  const loadingHint = <Skeleton className="h-3 w-28" />

  const poStatusOptions: SegmentOption<PoStatusFilter>[] = [
    {
      value: 'all',
      label: (
        <ChipLabel
          label={strings.common.all}
          count={poStatusCounts.all}
          loading={initialLoading}
          lang={lang}
        />
      ),
    },
    ...PO_STATUSES.map((status) => ({
      value: status as PoStatusFilter,
      label: (
        <ChipLabel
          label={PO_STATUS_LABELS[status][lang]}
          count={poStatusCounts[status]}
          loading={initialLoading}
          lang={lang}
        />
      ),
    })),
  ]

  const invoiceStatusOptions: SegmentOption<InvoiceStatusFilter>[] = [
    {
      value: 'all',
      label: (
        <ChipLabel
          label={strings.common.all}
          count={invoiceStatusCounts.all}
          loading={initialLoading}
          lang={lang}
        />
      ),
    },
    ...INVOICE_STATUSES.map((status) => ({
      value: status as InvoiceStatusFilter,
      label: (
        <ChipLabel
          label={PURCHASE_STATUS_LABELS[status][lang]}
          count={invoiceStatusCounts[status]}
          loading={initialLoading}
          lang={lang}
        />
      ),
    })),
  ]

  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="view-enter mx-auto w-full max-w-[1500px]">
        <PageHeader title={strings.page.title} description={pageSubtitle} actions={headerActions} />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <Segmented<PurchaseTab>
            value={tab}
            onChange={setTab}
            options={[
              {
                value: 'orders',
                label: strings.page.tabs.orders,
                icon: <ClipboardList className="size-3.5" />,
              },
              {
                value: 'invoices',
                label: strings.page.tabs.invoices,
                icon: <ReceiptText className="size-3.5" />,
              },
              {
                value: 'suppliers',
                label: strings.page.tabs.suppliers,
                icon: <Building2 className="size-3.5" />,
              },
              {
                value: 'prices',
                label: strings.page.tabs.prices,
                icon: <Scale className="size-3.5" />,
              },
            ]}
          />
        </div>

        {refreshError !== null && !fatal ? (
          <div className="mt-4">
            <InlineRefreshError
              message={refreshError || strings.common.genericError}
              prefix={strings.common.refreshErrorPrefix}
              retryLabel={strings.common.retry}
              onRetry={() => void loadAll()}
            />
          </div>
        ) : null}

        {fatal ? (
          <Card className="mt-4">
            <EmptyState
              icon={<TriangleAlert className="size-6" />}
              title={strings.common.loadErrorTitle}
              description={fatalMessage || strings.common.loadErrorDescription}
              action={
                <Button
                  variant="secondary"
                  icon={<RefreshCw className="size-4" />}
                  onClick={() => void loadAll()}
                >
                  {strings.common.retry}
                </Button>
              }
            />
          </Card>
        ) : tab === 'orders' ? (
          /* ------------------------------ Orders tab ------------------------------ */
          <>
            <div className="stagger-children mt-4 grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
              <StatCard
                label={strings.orders.stats.total}
                value={
                  <span className="num">{formatNumber(poSummary.total, 0, 0, lang)}</span>
                }
                icon={<ClipboardList className="size-5" />}
                tone="brand"
                loading={initialLoading}
                hint={
                  initialLoading
                    ? loadingHint
                    : fill(strings.orders.stats.totalHint, {
                        value: formatMoney(poSummary.openValue + poSummary.receivedValue, 'USD', lang),
                      })
                }
              />
              <StatCard
                label={strings.orders.stats.open}
                value={
                  <span className="num">{formatNumber(poSummary.open, 0, 0, lang)}</span>
                }
                icon={<Truck className="size-5" />}
                tone="info"
                loading={initialLoading}
                hint={
                  initialLoading
                    ? loadingHint
                    : fill(strings.orders.stats.openHint, {
                        value: formatMoney(poSummary.openValue, 'USD', lang),
                      })
                }
              />
              <StatCard
                label={strings.orders.stats.received}
                value={
                  <span className="num">{formatNumber(poSummary.received, 0, 0, lang)}</span>
                }
                icon={<PackageCheck className="size-5" />}
                tone="success"
                loading={initialLoading}
                hint={
                  initialLoading
                    ? loadingHint
                    : fill(strings.orders.stats.receivedHint, {
                        value: formatMoney(poSummary.receivedValue, 'USD', lang),
                      })
                }
              />
              <StatCard
                label={strings.orders.stats.cancelled}
                value={
                  <span className="num">{formatNumber(poSummary.cancelled, 0, 0, lang)}</span>
                }
                icon={<CircleX className="size-5" />}
                tone="danger"
                loading={initialLoading}
                hint={initialLoading ? loadingHint : strings.orders.stats.cancelledHint}
              />
            </div>

            <Card className="mt-4 overflow-hidden">
              <div className="border-b border-line px-4 pb-4 pt-4 sm:px-5">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-[16px] font-semibold text-ink">
                    {strings.orders.table.title}
                  </h2>
                  <Badge tone="neutral" className="num">
                    {initialLoading ? '…' : ordersLabel(filteredOrders.length, lang)}
                  </Badge>
                </div>
                <div className="mt-3.5 flex flex-wrap items-center gap-2">
                  <Input
                    leading={<Search className="size-4" />}
                    wrapperClassName="min-w-[220px] flex-1"
                    value={poQuery}
                    onChange={(e) => setPoQuery(e.target.value)}
                    placeholder={strings.orders.table.searchPlaceholder}
                    aria-label={strings.orders.table.searchAria}
                    autoComplete="off"
                  />
                  <div className="no-scrollbar max-w-full overflow-x-auto">
                    <Segmented<PoStatusFilter>
                      value={poStatus}
                      onChange={setPoStatus}
                      options={poStatusOptions}
                    />
                  </div>
                </div>
              </div>

              {initialLoading ? (
                <div className="thin-scroll overflow-x-auto px-2 pb-2">
                  <table className="w-full min-w-[880px] text-start">
                    <thead>
                      <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.poNo}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.supplier}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.date}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.items}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.total}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.status}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                          {strings.orders.table.columns.actions}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <TableSkeleton columns={7} />
                    </tbody>
                  </table>
                </div>
              ) : orders.length === 0 ? (
                <EmptyState
                  icon={<ClipboardList className="size-6" />}
                  title={strings.orders.table.emptyTitle}
                  description={strings.orders.table.emptyDescription}
                  action={
                    <Button
                      icon={<Plus className="size-4" />}
                      onClick={openNewOrder}
                    >
                      {strings.page.actions.newOrder}
                    </Button>
                  }
                />
              ) : filteredOrders.length === 0 ? (
                <EmptyState
                  icon={<PackageSearch className="size-6" />}
                  title={strings.orders.table.noMatchTitle}
                  description={strings.orders.table.noMatchDescription}
                  action={
                    hasPoFilters ? (
                      <Button variant="secondary" onClick={clearPoFilters}>
                        {strings.orders.table.clearFilters}
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <div className="thin-scroll overflow-x-auto px-2 pb-2">
                  <table className="w-full min-w-[880px] text-start">
                    <thead>
                      <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.poNo}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.supplier}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.date}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.items}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.total}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.orders.table.columns.status}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                          {strings.orders.table.columns.actions}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredOrders.map((order) => {
                        const canReceive =
                          order.status === 'ordered' || order.status === 'partial'
                        const canCancel = order.status === 'ordered'
                        const supplierName =
                          order.supplierName || strings.orders.table.noSupplier
                        return (
                          <tr
                            key={order.id}
                            tabIndex={0}
                            onClick={() => void openOrderDetail(order.id)}
                            onKeyDown={(e) => {
                              if (e.target !== e.currentTarget) return
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                void openOrderDetail(order.id)
                              }
                            }}
                            className="cursor-pointer border-t border-line/70 align-middle transition-colors hover:bg-surface-2/60 focus-visible:bg-surface-2/70"
                          >
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              <span
                                dir="ltr"
                                className="bidi-ltr num inline-flex items-center rounded-lg bg-surface-2 px-2 py-0.5 text-[11.5px] font-semibold leading-5 text-ink"
                              >
                                {order.poNo}
                              </span>
                            </td>
                            <td className="px-3 py-3 align-middle">
                              <div className="flex items-center gap-2.5">
                                <span
                                  className={cn(
                                    'flex size-8 shrink-0 items-center justify-center rounded-[10px] font-display text-[11px] font-semibold',
                                    order.supplierName
                                      ? 'bg-brand-soft text-brand'
                                      : 'bg-surface-2 text-muted',
                                  )}
                                  aria-hidden="true"
                                >
                                  {order.supplierName ? (
                                    getInitials(order.supplierName)
                                  ) : (
                                    <Building2 className="size-4" />
                                  )}
                                </span>
                                <p
                                  className={cn(
                                    'max-w-[170px] truncate text-[12.5px] font-medium leading-5',
                                    order.supplierName ? 'text-ink' : 'text-muted',
                                  )}
                                  title={supplierName}
                                >
                                  {supplierName}
                                </p>
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              <span className="num text-[12px] text-ink">
                                {formatMaybeDate(order.createdAt, lang) ?? '—'}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              <span className="text-[12px] text-ink">
                                {poItemsLabel(order.itemCount, lang)}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              <span
                                dir="ltr"
                                className="num text-[12.5px] font-semibold text-ink"
                              >
                                {formatMoney(order.totalUsdCents, 'USD', lang)}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              <Badge tone={PO_STATUS_TONES[order.status]} dot>
                                {PO_STATUS_LABELS[order.status][lang]}
                              </Badge>
                            </td>
                            <td className="px-3 py-3 align-middle">
                              <div className="flex items-center justify-end gap-1">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  icon={<Eye className="size-4" />}
                                  aria-label={fill(strings.orders.table.viewAria, {
                                    poNo: order.poNo,
                                  })}
                                  title={strings.orders.table.viewTitle}
                                  className="h-9 px-2.5 text-[12.5px] text-muted hover:text-ink"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void openOrderDetail(order.id)
                                  }}
                                >
                                  {strings.common.view}
                                </Button>
                                {canReceive ? (
                                  <Button
                                    variant="soft"
                                    size="sm"
                                    icon={<PackageCheck className="size-4" />}
                                    aria-label={fill(strings.orders.table.receiveAria, {
                                      poNo: order.poNo,
                                    })}
                                    title={strings.orders.table.receiveTitle}
                                    loading={receiveFetchId === order.id}
                                    disabled={
                                      receiveFetchId !== null && receiveFetchId !== order.id
                                    }
                                    className="h-9 px-2.5 text-[12.5px]"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      void openReceiveFromRow(order)
                                    }}
                                  >
                                    {strings.orders.table.receive}
                                  </Button>
                                ) : null}
                                {canCancel ? (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    icon={<CircleX className="size-4" />}
                                    aria-label={fill(strings.orders.table.cancelAria, {
                                      poNo: order.poNo,
                                    })}
                                    title={strings.orders.table.cancelTitle}
                                    className="h-9 px-2.5 text-[12.5px] text-danger hover:bg-danger-soft"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      setCancelTarget({ order, fromDrawer: false })
                                    }}
                                  >
                                    {strings.orders.table.cancel}
                                  </Button>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </>
        ) : tab === 'invoices' ? (
          /* ----------------------------- Invoices tab ----------------------------- */
          <>
            <div className="stagger-children mt-4 grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
              <StatCard
                label={strings.invoices.stats.total}
                value={
                  <span className="num">{formatNumber(invoiceSummary.total, 0, 0, lang)}</span>
                }
                icon={<ReceiptText className="size-5" />}
                tone="brand"
                loading={initialLoading}
                hint={
                  initialLoading
                    ? loadingHint
                    : fill(strings.invoices.stats.totalHint, {
                        value: formatMoney(invoiceSummary.totalValue, 'USD', lang),
                      })
                }
              />
              <StatCard
                label={strings.invoices.stats.unpaid}
                value={
                  <span className="num">{formatNumber(invoiceSummary.unpaid, 0, 0, lang)}</span>
                }
                icon={<CircleAlert className="size-5" />}
                tone="danger"
                loading={initialLoading}
                hint={
                  initialLoading
                    ? loadingHint
                    : fill(strings.invoices.stats.unpaidHint, {
                        value: formatMoney(invoiceSummary.unpaidValue, 'USD', lang),
                      })
                }
              />
              <StatCard
                label={strings.invoices.stats.partial}
                value={
                  <span className="num">{formatNumber(invoiceSummary.partial, 0, 0, lang)}</span>
                }
                icon={<Wallet className="size-5" />}
                tone="warning"
                loading={initialLoading}
                hint={
                  initialLoading
                    ? loadingHint
                    : fill(strings.invoices.stats.partialHint, {
                        value: formatMoney(invoiceSummary.partialRemaining, 'USD', lang),
                      })
                }
              />
              <StatCard
                label={strings.invoices.stats.paid}
                value={
                  <span className="num">{formatNumber(invoiceSummary.paid, 0, 0, lang)}</span>
                }
                icon={<CircleCheck className="size-5" />}
                tone="success"
                loading={initialLoading}
                hint={
                  initialLoading
                    ? loadingHint
                    : fill(strings.invoices.stats.paidHint, {
                        value: formatMoney(invoiceSummary.paidValue, 'USD', lang),
                      })
                }
              />
            </div>

            <Card className="mt-4 overflow-hidden">
              <div className="border-b border-line px-4 pb-4 pt-4 sm:px-5">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-[16px] font-semibold text-ink">
                    {strings.invoices.table.title}
                  </h2>
                  <Badge tone="neutral" className="num">
                    {initialLoading ? '…' : invoicesLabel(filteredInvoices.length, lang)}
                  </Badge>
                </div>
                <div className="mt-3.5 flex flex-wrap items-center gap-2">
                  <Input
                    leading={<Search className="size-4" />}
                    wrapperClassName="min-w-[220px] flex-1"
                    value={invoiceQuery}
                    onChange={(e) => setInvoiceQuery(e.target.value)}
                    placeholder={strings.invoices.table.searchPlaceholder}
                    aria-label={strings.invoices.table.searchAria}
                    autoComplete="off"
                  />
                  <div className="no-scrollbar max-w-full overflow-x-auto">
                    <Segmented<InvoiceStatusFilter>
                      value={invoiceStatus}
                      onChange={setInvoiceStatus}
                      options={invoiceStatusOptions}
                    />
                  </div>
                </div>
              </div>

              {initialLoading ? (
                <div className="thin-scroll overflow-x-auto px-2 pb-2">
                  <table className="w-full min-w-[980px] text-start">
                    <thead>
                      <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.supplier}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.invoiceRef}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.date}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.total}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.tax}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.paymentStatus}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.remaining}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                          {strings.invoices.table.columns.actions}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <TableSkeleton columns={8} />
                    </tbody>
                  </table>
                </div>
              ) : invoices.length === 0 ? (
                <EmptyState
                  icon={<ReceiptText className="size-6" />}
                  title={strings.invoices.table.emptyTitle}
                  description={strings.invoices.table.emptyDescription}
                  action={
                    <Button
                      icon={<Plus className="size-4" />}
                      onClick={() => setInvoiceModal({ mode: 'create' })}
                    >
                      {strings.page.actions.newInvoice}
                    </Button>
                  }
                />
              ) : filteredInvoices.length === 0 ? (
                <EmptyState
                  icon={<PackageSearch className="size-6" />}
                  title={strings.invoices.table.noMatchTitle}
                  description={strings.invoices.table.noMatchDescription}
                  action={
                    hasInvoiceFilters ? (
                      <Button variant="secondary" onClick={clearInvoiceFilters}>
                        {strings.invoices.table.clearFilters}
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <div className="thin-scroll overflow-x-auto px-2 pb-2">
                  <table className="w-full min-w-[980px] text-start">
                    <thead>
                      <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.supplier}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.invoiceRef}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.date}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.total}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.tax}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.paymentStatus}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                          {strings.invoices.table.columns.remaining}
                        </th>
                        <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                          {strings.invoices.table.columns.actions}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredInvoices.map((purchase) => {
                        const supplierLabel =
                          purchase.supplierName || strings.orders.table.noSupplier
                        const hasInvoiceReturns = (purchase.returnsTotalUsdCents ?? 0) > 0
                        const taxCents = purchase.taxUsdCents ?? 0
                        const taxRateBp = purchase.taxRateBp ?? 0
                        return (
                          <tr
                            key={purchase.id}
                            tabIndex={0}
                            onClick={() => setInvoiceDetailId(purchase.id)}
                            onKeyDown={(e) => {
                              if (e.target !== e.currentTarget) return
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                setInvoiceDetailId(purchase.id)
                              }
                            }}
                            className="cursor-pointer border-t border-line/70 align-middle transition-colors hover:bg-surface-2/60 focus-visible:bg-surface-2/70"
                          >
                            <td className="px-3 py-3 align-middle">
                              <div className="flex items-center gap-2.5">
                                <span
                                  className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-brand-soft font-display text-[11px] font-semibold text-brand"
                                  aria-hidden="true"
                                >
                                  {getInitials(supplierLabel)}
                                </span>
                                <div className="min-w-0">
                                  <p
                                    className="max-w-[170px] truncate text-[12.5px] font-medium leading-5 text-ink"
                                    title={supplierLabel}
                                  >
                                    {supplierLabel}
                                  </p>
                                  <p className="num mt-0.5 text-[10.5px] leading-4 text-muted">
                                    #{purchase.id}
                                  </p>
                                </div>
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              {purchase.invoiceRef ? (
                                <span
                                  dir="ltr"
                                  className="bidi-ltr num inline-flex items-center rounded-lg bg-surface-2 px-2 py-0.5 text-[11.5px] font-semibold leading-5 text-ink"
                                >
                                  {purchase.invoiceRef}
                                </span>
                              ) : (
                                <span className="text-[12px] text-muted">
                                  {strings.invoices.table.noRef}
                                </span>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              <span className="num text-[12px] text-ink">
                                {formatTimestamp(purchase.receivedAt, lang)}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              <span
                                dir="ltr"
                                className="num text-[12.5px] font-semibold text-ink"
                              >
                                {formatMoney(payableUsdCents(purchase), 'USD', lang)}
                              </span>
                              {taxCents > 0 ? (
                                <span className="block text-[10px] leading-4 text-muted">
                                  {strings.invoices.table.inclTax}
                                </span>
                              ) : null}
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              {taxCents > 0 ? (
                                <>
                                  <span dir="ltr" className="num text-[12px] text-ink">
                                    {formatMoney(taxCents, 'USD', lang)}
                                  </span>
                                  {taxRateBp > 0 ? (
                                    <span
                                      dir="ltr"
                                      className="num block text-[10px] leading-4 text-muted"
                                    >
                                      {taxRateBp / 100}%
                                    </span>
                                  ) : null}
                                </>
                              ) : (
                                <span className="text-[12px] text-muted">—</span>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              <Badge tone={paymentBadgeTone(purchase.paymentStatus)} dot>
                                {PURCHASE_STATUS_LABELS[purchase.paymentStatus][lang]}
                              </Badge>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 align-middle">
                              <span
                                dir="ltr"
                                className={cn(
                                  'num text-[12px]',
                                  purchase.balanceUsdCents > 0
                                    ? 'font-medium text-warning'
                                    : 'text-muted',
                                )}
                              >
                                {formatMoney(purchase.balanceUsdCents, 'USD', lang)}
                              </span>
                            </td>
                            <td className="px-3 py-3 align-middle">
                              <div className="flex items-center justify-end gap-0.5">
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  aria-label={fill(strings.invoices.table.viewAria, {
                                    id: purchase.id,
                                  })}
                                  title={strings.invoices.table.viewTitle}
                                  className="text-muted hover:text-ink"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setInvoiceDetailId(purchase.id)
                                  }}
                                >
                                  <Eye className="size-4" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  aria-label={fill(strings.invoices.table.editAria, {
                                    id: purchase.id,
                                  })}
                                  title={
                                    hasInvoiceReturns
                                      ? strings.returns.editBlockedHint
                                      : strings.invoices.table.editTitle
                                  }
                                  className="text-muted hover:text-ink"
                                  disabled={hasInvoiceReturns}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    if (hasInvoiceReturns) return
                                    openEditInvoice(purchase)
                                  }}
                                >
                                  <Pencil className="size-4" />
                                </Button>
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </>
        ) : tab === 'suppliers' ? (
          /* ----------------------------- Suppliers tab ---------------------------- */
          <Card className="mt-4 overflow-hidden">
            <div className="border-b border-line px-4 pb-4 pt-4 sm:px-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-[16px] font-semibold text-ink">
                    {strings.suppliers.table.title}
                  </h2>
                  <Badge tone="neutral" className="num">
                    {initialLoading
                      ? '…'
                      : supplierCountLabel(filteredSuppliers.length, lang)}
                  </Badge>
                </div>
                <Input
                  leading={<Search className="size-4" />}
                  wrapperClassName="w-full sm:w-[270px]"
                  value={supplierQuery}
                  onChange={(e) => setSupplierQuery(e.target.value)}
                  placeholder={strings.suppliers.table.searchPlaceholder}
                  aria-label={strings.suppliers.table.searchAria}
                  autoComplete="off"
                />
              </div>
            </div>

            {initialLoading ? (
              <div className="thin-scroll overflow-x-auto px-2 pb-2">
                <table className="w-full min-w-[880px] text-start">
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {strings.suppliers.table.columns.supplier}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {strings.suppliers.table.columns.phone}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {strings.suppliers.table.columns.email}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {strings.suppliers.table.columns.address}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {strings.suppliers.table.columns.actions}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <TableSkeleton columns={5} rows={5} />
                  </tbody>
                </table>
              </div>
            ) : suppliers.length === 0 ? (
              <EmptyState
                icon={<Building2 className="size-6" />}
                title={strings.suppliers.table.emptyTitle}
                description={strings.suppliers.table.emptyDescription}
                action={
                  <Button
                    icon={<Plus className="size-4" />}
                    onClick={() => setSupplierModal({ mode: 'create' })}
                  >
                    {strings.page.actions.newSupplier}
                  </Button>
                }
              />
            ) : filteredSuppliers.length === 0 ? (
              <EmptyState
                icon={<PackageSearch className="size-6" />}
                title={strings.suppliers.table.noMatchTitle}
                description={strings.suppliers.table.noMatchDescription}
                action={
                  hasSupplierQuery ? (
                    <Button variant="secondary" onClick={() => setSupplierQuery('')}>
                      {strings.suppliers.table.clearSearch}
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="thin-scroll overflow-x-auto px-2 pb-2">
                <table className="w-full min-w-[880px] text-start">
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {strings.suppliers.table.columns.supplier}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {strings.suppliers.table.columns.phone}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {strings.suppliers.table.columns.email}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {strings.suppliers.table.columns.address}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {strings.suppliers.table.columns.actions}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSuppliers.map((supplier) => {
                      const orderCount = ordersBySupplier.get(supplier.id) ?? 0
                      const ordersText =
                        orderCount === 0
                          ? strings.suppliers.table.noOrders
                          : ordersLabel(orderCount, lang)
                      return (
                        <tr
                          key={supplier.id}
                          className={cn(
                            'border-t border-line/70 align-middle transition-colors hover:bg-surface-2/60',
                            !supplier.active && 'opacity-70',
                          )}
                        >
                          <td className="px-3 py-3 align-middle">
                            <div className="flex items-center gap-3">
                              <span
                                className={cn(
                                  'flex size-10 shrink-0 items-center justify-center rounded-xl font-display text-[12px] font-semibold',
                                  supplier.active
                                    ? 'bg-brand-soft text-brand'
                                    : 'bg-surface-2 text-muted',
                                )}
                                aria-hidden="true"
                              >
                                {getInitials(supplier.name)}
                              </span>
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <p
                                    className="max-w-[190px] truncate text-[13px] font-medium text-ink"
                                    title={supplier.name}
                                  >
                                    {supplier.name}
                                  </p>
                                  {!supplier.active ? (
                                    <Badge tone="neutral">{strings.suppliers.table.archived}</Badge>
                                  ) : null}
                                </div>
                                <p className="mt-0.5 text-[10.5px] leading-4 text-muted">
                                  {ordersText}
                                </p>
                              </div>
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3 py-3 align-middle">
                            {supplier.phone ? (
                              <span
                                className="inline-flex items-center gap-1.5"
                                title={supplier.phone}
                              >
                                <Phone
                                  className="size-3.5 shrink-0 text-muted"
                                  aria-hidden="true"
                                />
                                <span dir="ltr" className="num text-[12px] text-ink">
                                  {supplier.phone}
                                </span>
                              </span>
                            ) : (
                              <span className="text-[12px] text-muted">—</span>
                            )}
                          </td>
                          <td className="px-3 py-3 align-middle">
                            {supplier.email ? (
                              <span
                                className="inline-flex max-w-[200px] items-center gap-1.5"
                                title={supplier.email}
                              >
                                <Mail
                                  className="size-3.5 shrink-0 text-muted"
                                  aria-hidden="true"
                                />
                                <span dir="ltr" className="truncate text-[12px] text-ink">
                                  {supplier.email}
                                </span>
                              </span>
                            ) : (
                              <span className="text-[12px] text-muted">—</span>
                            )}
                          </td>
                          <td className="px-3 py-3 align-middle">
                            {supplier.address || supplier.notes ? (
                              <div className="min-w-0">
                                {supplier.address ? (
                                  <p
                                    className="max-w-[220px] truncate text-[12px] leading-5 text-ink"
                                    title={supplier.address}
                                  >
                                    {supplier.address}
                                  </p>
                                ) : null}
                                {supplier.notes ? (
                                  <p
                                    className="max-w-[220px] truncate text-[10.5px] leading-4 text-muted"
                                    title={supplier.notes}
                                  >
                                    {supplier.notes}
                                  </p>
                                ) : null}
                              </div>
                            ) : (
                              <span className="text-[12px] text-muted">—</span>
                            )}
                          </td>
                          <td className="px-3 py-3 align-middle">
                            <div className="flex items-center justify-end gap-0.5">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={fill(strings.suppliers.table.editAria, {
                                  name: supplier.name,
                                })}
                                title={strings.suppliers.table.editTitle}
                                className="text-muted hover:text-ink"
                                onClick={() =>
                                  setSupplierModal({ mode: 'edit', supplier })
                                }
                              >
                                <Pencil className="size-4" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={fill(
                                  supplier.active
                                    ? strings.suppliers.table.archiveAria
                                    : strings.suppliers.table.restoreAria,
                                  { name: supplier.name },
                                )}
                                title={
                                  supplier.active
                                    ? strings.suppliers.table.archiveTitle
                                    : strings.suppliers.table.restoreTitle
                                }
                                className="text-muted hover:text-ink"
                                loading={busySupplierId === supplier.id}
                                disabled={busySupplierId !== null && busySupplierId !== supplier.id}
                                icon={
                                  supplier.active ? (
                                    <Archive className="size-4" />
                                  ) : (
                                    <ArchiveRestore className="size-4" />
                                  )
                                }
                                onClick={() => void toggleSupplierActive(supplier)}
                              />
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={fill(strings.suppliers.table.deleteAria, {
                                  name: supplier.name,
                                })}
                                title={strings.suppliers.table.deleteTitle}
                                className="text-muted hover:bg-danger-soft hover:text-danger"
                                onClick={() => setSupplierDelete(supplier)}
                              >
                                <Trash2 className="size-4" />
                              </Button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        ) : (
          /* ---------------------------- Price comparison --------------------------- */
          <PriceComparisonTab active={tab === 'prices'} />
        )}
      </div>

      {/* ------------------------------- Modals & drawers ------------------------------- */}

      {newOrderOpen ? (
        <NewPurchaseOrderModal
          suppliers={suppliers}
          products={products}
          initialItems={poInitialItems}
          onClose={() => {
            setNewOrderOpen(false)
            setPoInitialItems(undefined)
          }}
          onCreated={handleOrderCreated}
          onGoToSuppliers={() => {
            setNewOrderOpen(false)
            setPoInitialItems(undefined)
            setSupplierQuery('')
            setTab('suppliers')
            setSupplierModal({ mode: 'create' })
          }}
          onGoToProducts={() => {
            setNewOrderOpen(false)
            setPoInitialItems(undefined)
            navigate('products', { action: 'new' })
          }}
        />
      ) : null}

      {supplierModal ? (
        <SupplierFormModal
          supplier={supplierModal.mode === 'edit' ? supplierModal.supplier : null}
          onClose={() => setSupplierModal(null)}
          onSaved={handleSupplierSaved}
        />
      ) : null}

      {detailId !== null ? (
        <PODetailDrawer
          open={receiveTarget === null && cancelTarget === null}
          detail={detail}
          loading={detailLoading}
          error={detailError}
          onClose={closeOrderDetail}
          onRetry={() => {
            if (detailId !== null) void openOrderDetail(detailId)
          }}
          onReceive={() => {
            if (detail) setReceiveTarget({ detail, fromDrawer: true })
          }}
          onCancel={() => {
            if (detail) setCancelTarget({ order: detail.purchaseOrder, fromDrawer: true })
          }}
          onOpenInvoice={openLinkedInvoice}
        />
      ) : null}

      {receiveTarget ? (
        <ReceivePurchaseModal
          detail={receiveTarget.detail}
          onClose={() => setReceiveTarget(null)}
          onDone={handleReceiveDone}
        />
      ) : null}

      <ConfirmDialog
        open={cancelTarget !== null}
        title={strings.orders.cancel.title}
        description={
          cancelTarget
            ? fill(strings.orders.cancel.description, { poNo: cancelTarget.order.poNo })
            : undefined
        }
        confirmLabel={strings.orders.cancel.confirmLabel}
        cancelLabel={strings.common.cancel}
        loading={cancelling}
        onClose={() => {
          if (!cancelling) setCancelTarget(null)
        }}
        onConfirm={() => void handleCancelConfirm()}
      >
        <p className="text-[12.5px] leading-6 text-muted">{strings.orders.cancel.body}</p>
      </ConfirmDialog>

      {openingOpen ? (
        <Modal
          open
          onClose={() => setOpeningOpen(false)}
          size="2xl"
          title={strings.invoices.opening.title}
          description={strings.invoices.opening.description}
          icon={<FileUp className="size-5" />}
          closeLabel={strings.common.close}
          bodyClassName="p-0 sm:p-0"
        >
          <OpeningImport
            onClose={() => setOpeningOpen(false)}
            onImported={handleOpeningImported}
          />
        </Modal>
      ) : null}

      {invoiceModal ? (
        <PurchaseInvoiceModal
          key={invoiceModal.mode === 'edit' ? `edit-${invoiceModal.purchase.id}` : 'create'}
          purchase={invoiceModal.mode === 'edit' ? invoiceModal.purchase : null}
          suppliers={suppliers}
          products={products}
          onClose={() => setInvoiceModal(null)}
          onSaved={handleInvoiceSaved}
          onGoToSuppliers={() => {
            setInvoiceModal(null)
            setSupplierQuery('')
            setTab('suppliers')
            setSupplierModal({ mode: 'create' })
          }}
          onGoToProducts={() => {
            setInvoiceModal(null)
            navigate('products', { action: 'new' })
          }}
          onProductCreated={handleProductCreated}
        />
      ) : null}

      {selectedInvoice ? (
        <Drawer
          open={invoiceDetailId !== null}
          onClose={() => setInvoiceDetailId(null)}
          widthClass="max-w-[900px]"
          title={strings.invoices.detail.title}
          description={fill(strings.invoices.detail.description, { id: selectedInvoice.id })}
          closeLabel={strings.common.close}
          bodyClassName="p-0"
        >
          <PurchaseDetail
            purchase={selectedInvoice}
            onBack={() => setInvoiceDetailId(null)}
            onEdit={() => openEditInvoice(selectedInvoice)}
            onDeleted={handleInvoiceDeleted}
            onChanged={handleInvoiceChanged}
          />
        </Drawer>
      ) : null}

      <ConfirmDialog
        open={supplierDelete !== null}
        title={strings.suppliers.delete.title}
        description={
          supplierDelete
            ? fill(strings.suppliers.delete.description, { name: supplierDelete.name })
            : undefined
        }
        confirmLabel={strings.suppliers.delete.confirmLabel}
        cancelLabel={strings.common.cancel}
        loading={deletingSupplier}
        onClose={() => {
          if (!deletingSupplier) setSupplierDelete(null)
        }}
        onConfirm={() => void handleDeleteSupplier()}
      >
        <p className="text-[12.5px] leading-6 text-muted">{strings.suppliers.delete.body}</p>
      </ConfirmDialog>
    </div>
  )
}
