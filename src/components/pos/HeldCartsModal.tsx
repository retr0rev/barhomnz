/**
 * Held orders modal for the POS (Barhomnz 2.0).
 *
 * Lists parked carts with label, item/customer badges, saved total in its
 * currency, relative time and note, and lets the cashier resume or delete
 * them.
 */
import { useState } from 'react'
import { Clock, History, Play, Trash2 } from 'lucide-react'
import type { HeldCartDto } from '../../lib/api'
import { parseHeldPayload } from '../../lib/cartV2'
import { CURRENCY_META } from '../../lib/constants'
import { formatItemCount, formatMoney, formatQty, formatRelativeTime } from '../../lib/format'
import { useI18n } from '../../i18n'
import { tr } from '../../i18n/v2/tr'
import posStrings from '../../i18n/v2/pos'
import { Badge } from '../kit/Badge'
import { Button } from '../kit/Button'
import { EmptyState } from '../kit/EmptyState'
import { Modal } from '../kit/Modal'

export interface HeldCartsModalProps {
  open: boolean
  onClose: () => void
  held: HeldCartDto[]
  onResume: (held: HeldCartDto) => void | Promise<void>
  onDelete: (id: number) => void | Promise<void>
}

export function HeldCartsModal({
  open,
  onClose,
  held,
  onResume,
  onDelete,
}: HeldCartsModalProps) {
  const { lang } = useI18n()
  const s = tr(posStrings, lang)
  const [busyId, setBusyId] = useState<number | null>(null)

  const handleResume = async (cart: HeldCartDto) => {
    if (busyId !== null) return
    setBusyId(cart.id)
    try {
      await onResume(cart)
    } finally {
      setBusyId(null)
    }
  }

  const handleDelete = async (id: number) => {
    if (busyId !== null) return
    setBusyId(id)
    try {
      await onDelete(id)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={s.held.title}
      description={s.held.description}
      icon={<History className="size-5" />}
      size="md"
      dismissible={busyId === null}
    >
      {held.length === 0 ? (
        <EmptyState
          compact
          icon={<Clock className="size-5" />}
          title={s.held.emptyTitle}
          description={s.held.emptyDesc}
          className="py-10"
        />
      ) : (
        <div className="space-y-2.5">
          {held.map((cart) => {
            const payload = parseHeldPayload(cart.payload, cart.currency)
            const code = cart.currency
            const meta = CURRENCY_META[code] ?? CURRENCY_META.USD
            const qtyTotal = payload
              ? payload.lines.reduce((sum, line) => sum + line.qty, 0)
              : 0
            const busy = busyId === cart.id
            return (
              <div
                key={cart.id}
                className="flex flex-wrap items-center gap-3 rounded-2xl border border-line bg-surface-2 p-3.5"
              >
                <div className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-accent-soft text-accent">
                  <Clock className="size-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="truncate text-[13px] font-semibold text-ink">{cart.label}</p>
                    <Badge tone="neutral">{formatItemCount(cart.itemCount, lang)}</Badge>
                    {cart.customerName ? (
                      <Badge tone="brand">{cart.customerName}</Badge>
                    ) : null}
                  </div>
                  <p className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
                    <span>{formatRelativeTime(cart.createdAt, lang)}</span>
                    {qtyTotal > 0 ? (
                      <>
                        <span>·</span>
                        <span className="num">{formatQty(qtyTotal, lang)}</span>
                      </>
                    ) : null}
                    {payload?.note ? (
                      <>
                        <span>·</span>
                        <span className="truncate">{payload.note}</span>
                      </>
                    ) : null}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <div className="text-end">
                    <p className="num text-[14px] font-semibold text-ink">
                      {formatMoney(cart.totalMinor, code, lang)}
                    </p>
                    <p className="text-[10px] text-muted">{meta.name[lang]}</p>
                  </div>
                  <Button
                    size="sm"
                    icon={<Play className="size-3.5" />}
                    loading={busy}
                    disabled={busyId !== null}
                    aria-label={`${s.held.resume}: ${cart.label}`}
                    onClick={() => void handleResume(cart)}
                  >
                    {s.held.resume}
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`${s.held.deleteAria}: ${cart.label}`}
                    title={s.held.deleteTitle}
                    disabled={busyId !== null}
                    className="text-muted hover:bg-danger-soft hover:text-danger"
                    onClick={() => void handleDelete(cart.id)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Modal>
  )
}

export default HeldCartsModal
