/**
 * "Add from suppliers" picker for the Customers page.
 *
 * Lists active suppliers with a local search and lets the user pick one to
 * prefill the new-customer form. No schema link is created between the two
 * records.
 */
import { useEffect, useMemo, useState } from 'react'
import { RefreshCw, Search, TriangleAlert, Users, X } from 'lucide-react'
import { suppliersApi, type SupplierDto } from '../../lib/api'
import { apiErrorText } from '../../lib/cartV2'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import customersStrings from '../../i18n/v2/customers'
import { Badge } from '../kit/Badge'
import { Button } from '../kit/Button'
import { EmptyState } from '../kit/EmptyState'
import { Input } from '../kit/Input'
import { Modal } from '../kit/Modal'
import { Skeleton } from '../kit/Skeleton'

export interface SupplierImportModalProps {
  open: boolean
  onClose: () => void
  onPick: (supplier: SupplierDto) => void
}

export function SupplierImportModal({ open, onClose, onPick }: SupplierImportModalProps) {
  const { lang } = useI18n()
  const s = tr(customersStrings, lang)

  const [search, setSearch] = useState('')
  const [suppliers, setSuppliers] = useState<SupplierDto[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    if (!open) return
    setSearch('')
    setSuppliers([])
    setError(null)
  }, [open])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)
    suppliersApi
      .list()
      .then((rows) => {
        if (cancelled) return
        setSuppliers(Array.isArray(rows) ? rows : [])
        setLoading(false)
      })
      .catch((e) => {
        if (cancelled) return
        setError(apiErrorText(e, s.supplierImport.loadError))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, reloadKey])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return suppliers
    return suppliers.filter((supplier) =>
      [supplier.name, supplier.phone, supplier.email, supplier.address, supplier.notes].some(
        (value) => (value ?? '').toLowerCase().includes(q),
      ),
    )
  }, [suppliers, search])

  const loadingInitial = loading && suppliers.length === 0

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={s.supplierImport.title}
      description={s.supplierImport.description}
      icon={<Users className="size-4" />}
      size="lg"
      closeLabel={s.close}
      footer={
        <Button variant="secondary" onClick={onClose}>
          {s.close}
        </Button>
      }
    >
      <div className="space-y-3">
        <p className="rounded-control bg-surface-2 px-4 py-3 text-xs text-muted">
          {s.supplierImport.hint}
        </p>

        <div className="flex items-center gap-2">
          <Input
            autoFocus
            data-autofocus
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={s.supplierImport.searchPlaceholder}
            aria-label={s.supplierImport.searchAria}
            leading={<Search className="size-4" />}
            trailing={
              search ? (
                <button
                  type="button"
                  aria-label={s.clearSearch}
                  title={s.clearSearch}
                  onClick={() => setSearch('')}
                  className="pointer-events-auto flex size-5 items-center justify-center rounded-control text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-4" />
                </button>
              ) : null
            }
          />
          <Button
            variant="secondary"
            size="icon"
            aria-label={s.supplierImport.retry}
            title={s.refresh}
            disabled={loading}
            onClick={() => setReloadKey((value) => value + 1)}
          >
            <RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} />
          </Button>
        </div>

        {loadingInitial ? (
          <div className="space-y-2">
            {[0, 1, 2, 3].map((index) => (
              <Skeleton key={index} className="h-16 w-full rounded-card" />
            ))}
          </div>
        ) : error && suppliers.length === 0 ? (
          <EmptyState
            compact
            icon={<TriangleAlert className="size-4" />}
            title={s.supplierImport.loadError}
            description={error}
            action={
              <Button variant="secondary" onClick={() => setReloadKey((value) => value + 1)}>
                {s.supplierImport.retry}
              </Button>
            }
          />
        ) : suppliers.length === 0 ? (
          <EmptyState
            compact
            icon={<Users className="size-4" />}
            title={s.supplierImport.empty}
            description={s.supplierImport.emptyDesc}
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            compact
            icon={<Search className="size-4" />}
            title={s.supplierImport.noMatch}
            description={s.supplierImport.noMatchDesc}
            action={
              <Button variant="secondary" size="sm" onClick={() => setSearch('')}>
                {s.clearSearch}
              </Button>
            }
          />
        ) : (
          <div className="thin-scroll max-h-[46vh] space-y-2 overflow-y-auto pe-1">
            {filtered.map((supplier) => {
              const contact = [supplier.phone, supplier.email, supplier.address]
                .map((value) => (value ?? '').trim())
                .filter(Boolean)
                .join(' · ')
              return (
                <button
                  key={supplier.id}
                  type="button"
                  onClick={() => onPick(supplier)}
                  aria-label={fill(s.supplierImport.chooseAria, { name: supplier.name })}
                  className="flex w-full items-start justify-between gap-3 rounded-card border border-line bg-surface px-4 py-3 text-start transition-colors duration-150 hover:border-line-strong hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-ink">{supplier.name}</p>
                    <p className="mt-1 truncate text-xs text-muted">
                      {contact || s.supplierImport.noContact}
                    </p>
                    <p className="mt-1 truncate text-xs text-muted">
                      {supplier.notes?.trim() ? supplier.notes : s.supplierImport.noNotes}
                    </p>
                  </div>
                  <Badge tone="accent" className="shrink-0">
                    {s.supplierImport.choose}
                  </Badge>
                </button>
              )
            })}
          </div>
        )}
      </div>
    </Modal>
  )
}

export default SupplierImportModal
