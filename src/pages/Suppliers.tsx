/**
 * Suppliers page (Task 8): table of suppliers + add/edit modal + archive
 * toggle. Archiving (`active: false`) is the only "delete" — purchases
 * reference suppliers forever.
 *
 * All copy comes from `t.suppliers.*`; the server error envelope's `code`
 * is mapped to a catalog message instead of surfacing raw text.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { ApiRequestError, suppliersApi, type SupplierDto } from '../lib/api'
import { useI18n } from '../i18n'
import { Badge, Button, Icon, IconButton } from '../components/ui'

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

interface SupplierForm {
  name: string
  phone: string
  notes: string
}

const EMPTY_FORM: SupplierForm = { name: '', phone: '', notes: '' }

export function Suppliers() {
  const { t } = useI18n()

  const [suppliers, setSuppliers] = useState<SupplierDto[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)

  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<SupplierDto | null>(null)
  const [form, setForm] = useState<SupplierForm>(EMPTY_FORM)
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<number | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      setSuppliers(await suppliersApi.list(showArchived))
    } catch {
      setLoadError(t.suppliers.errLoad)
    } finally {
      setLoading(false)
    }
  }, [showArchived, t])

  useEffect(() => {
    void load()
  }, [load])

  function openCreate() {
    setEditing(null)
    setForm(EMPTY_FORM)
    setFormError(null)
    setFormOpen(true)
  }

  function openEdit(supplier: SupplierDto) {
    setEditing(supplier)
    setForm({
      name: supplier.name,
      phone: supplier.phone ?? '',
      notes: supplier.notes ?? '',
    })
    setFormError(null)
    setFormOpen(true)
  }

  function closeForm() {
    if (saving) return
    setFormOpen(false)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = form.name.trim()
    if (!name) {
      setFormError(t.suppliers.errName)
      return
    }

    setSaving(true)
    setFormError(null)
    const payload = {
      name,
      phone: form.phone.trim() || null,
      notes: form.notes.trim() || null,
    }
    try {
      if (editing) {
        await suppliersApi.update(editing.id, payload)
      } else {
        await suppliersApi.create(payload)
      }
      setFormOpen(false)
      setForm(EMPTY_FORM)
      await load()
    } catch (err) {
      setFormError(
        err instanceof ApiRequestError && err.code === 'VALIDATION_ERROR'
          ? t.suppliers.errName
          : t.suppliers.errSave,
      )
    } finally {
      setSaving(false)
    }
  }

  async function toggleActive(supplier: SupplierDto) {
    setBusyId(supplier.id)
    setLoadError(null)
    try {
      await suppliersApi.update(supplier.id, { active: !supplier.active })
      await load()
    } catch {
      setLoadError(t.suppliers.errUpdate)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="space-y-4 p-4 lg:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-ink">{t.suppliers.title}</h1>
          <p className="mt-0.5 text-sm text-slate-500">{t.suppliers.subtitle}</p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex cursor-pointer select-none items-center gap-2 text-sm text-slate-600">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(event) => setShowArchived(event.target.checked)}
              className="h-4 w-4 rounded border-border text-primary focus:ring-primary/30"
            />
            {t.suppliers.showArchived}
          </label>
          <Button onClick={openCreate}>
            <Icon name="plus" className="h-4 w-4" />
            {t.suppliers.add}
          </Button>
        </div>
      </header>

      {loadError ? (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
        >
          {loadError}
        </div>
      ) : null}

      <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        {loading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 4 }, (_, index) => (
              <div key={index} className="h-10 animate-pulse rounded-md bg-slate-100" />
            ))}
          </div>
        ) : suppliers.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <p className="text-sm font-medium text-slate-600">
              {showArchived ? t.suppliers.noResults : t.suppliers.empty}
            </p>
            {showArchived ? null : (
              <>
                <p className="mt-1 text-xs text-slate-500">{t.suppliers.emptyHint}</p>
                <Button className="mt-4" onClick={openCreate}>
                  <Icon name="plus" className="h-4 w-4" />
                  {t.suppliers.add}
                </Button>
              </>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-start text-sm">
              <thead className="border-b border-border bg-slate-50 text-xs text-slate-500">
                <tr>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.suppliers.name}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.suppliers.phone}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.suppliers.notes}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-medium">
                    {t.suppliers.status}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-medium">
                    {t.suppliers.actions}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {suppliers.map((supplier) => (
                  <tr key={supplier.id} className="align-middle">
                    <td className="px-4 py-2.5 font-medium text-ink">{supplier.name}</td>
                    <td className="px-4 py-2.5 tabular-nums text-slate-600">
                      {supplier.phone ?? '—'}
                    </td>
                    <td className="max-w-[18rem] truncate px-4 py-2.5 text-slate-600">
                      {supplier.notes ?? '—'}
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge tone={supplier.active ? 'success' : 'neutral'}>
                        {supplier.active ? t.suppliers.active : t.suppliers.archived}
                      </Badge>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          variant="secondary"
                          className="min-h-9 px-2.5 py-2 text-xs"
                          onClick={() => openEdit(supplier)}
                        >
                          {t.suppliers.edit}
                        </Button>
                        <Button
                          variant="ghost"
                          className="min-h-9 px-2.5 py-2 text-xs"
                          disabled={busyId === supplier.id}
                          onClick={() => void toggleActive(supplier)}
                        >
                          {supplier.active ? t.suppliers.archive : t.suppliers.restore}
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {formOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={editing ? t.suppliers.edit : t.suppliers.add}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeForm()
          }}
        >
          <form
            onSubmit={(event) => void handleSubmit(event)}
            className="w-full max-w-md space-y-4 overflow-y-auto max-h-[90vh] rounded-xl border border-border bg-card p-5 shadow-xl"
          >
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-base font-semibold text-ink">
                {editing ? t.suppliers.edit : t.suppliers.add}
              </h2>
              <IconButton
                aria-label={t.suppliers.cancel}
                onClick={closeForm}
                disabled={saving}
              >
                <Icon name="close" className="h-4 w-4" />
              </IconButton>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="supplier-name" className="text-xs font-medium text-slate-600">
                {t.suppliers.name}
              </label>
              <input
                id="supplier-name"
                required
                maxLength={200}
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder={t.suppliers.namePlaceholder}
                className={INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="supplier-phone" className="text-xs font-medium text-slate-600">
                {t.suppliers.phone}
              </label>
              <input
                id="supplier-phone"
                maxLength={50}
                value={form.phone}
                onChange={(event) => setForm({ ...form, phone: event.target.value })}
                placeholder={t.suppliers.phonePlaceholder}
                className={INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="supplier-notes" className="text-xs font-medium text-slate-600">
                {t.suppliers.notes}
              </label>
              <textarea
                id="supplier-notes"
                rows={3}
                maxLength={1000}
                value={form.notes}
                onChange={(event) => setForm({ ...form, notes: event.target.value })}
                placeholder={t.suppliers.notesPlaceholder}
                className={INPUT_CLASS}
              />
            </div>

            {formError ? (
              <p role="alert" className="text-sm text-rose-600">
                {formError}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button variant="secondary" onClick={closeForm} disabled={saving}>
                {t.suppliers.cancel}
              </Button>
              <Button type="submit" disabled={saving}>
                {t.suppliers.save}
              </Button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  )
}
