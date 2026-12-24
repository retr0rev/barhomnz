/**
 * Add / edit supplier modal (Purchases → Suppliers tab, and reached from the
 * purchase order / purchase invoice "add supplier" shortcut when the list is empty).
 */
import { useState, type FormEvent } from 'react'
import { Building2, Check, Pencil } from 'lucide-react'
import { toast } from 'sonner'
import { suppliersApi, type SupplierDto } from '../../lib/api'
import { useI18n } from '../../i18n'
import { tr } from '../../i18n/v2/tr'
import purchasesStrings from '../../i18n/v2/purchases'
import { Button, Field, Input, Modal, Textarea } from '../kit'
import { errorMessage } from './helpers'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function SupplierFormModal({
  supplier,
  onClose,
  onSaved,
}: {
  supplier: SupplierDto | null
  onClose: () => void
  onSaved: (result: { name: string; created: boolean }) => void
}) {
  const { lang } = useI18n()
  const strings = tr(purchasesStrings, lang)
  const s = strings.suppliers

  const isEdit = supplier !== null
  const [name, setName] = useState(supplier?.name ?? '')
  const [phone, setPhone] = useState(supplier?.phone ?? '')
  const [email, setEmail] = useState(supplier?.email ?? '')
  const [address, setAddress] = useState(supplier?.address ?? '')
  const [notes, setNotes] = useState(supplier?.notes ?? '')
  const [errors, setErrors] = useState<{ name?: string; email?: string }>({})
  const [saving, setSaving] = useState(false)

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const next: { name?: string; email?: string } = {}
    const trimmedName = name.trim()
    if (!trimmedName) next.name = s.form.nameRequired
    const trimmedEmail = email.trim()
    if (trimmedEmail && !EMAIL_PATTERN.test(trimmedEmail)) {
      next.email = s.form.emailInvalid
    }
    if (next.name || next.email) {
      setErrors(next)
      requestAnimationFrame(() =>
        document
          .getElementById(next.name ? 'supplier-name' : 'supplier-email')
          ?.focus(),
      )
      return
    }

    const input = {
      name: trimmedName,
      phone: phone.trim() || null,
      email: trimmedEmail || null,
      address: address.trim() || null,
      notes: notes.trim() || null,
    }

    setSaving(true)
    try {
      if (supplier) {
        await suppliersApi.update(supplier.id, input)
      } else {
        await suppliersApi.create(input)
      }
      onSaved({ name: trimmedName, created: !isEdit })
    } catch (err) {
      toast.error(errorMessage(err) || s.toasts.saveError)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      dismissible={!saving}
      title={isEdit ? s.form.editTitle : s.form.createTitle}
      description={isEdit ? s.form.editDescription : s.form.createDescription}
      icon={isEdit ? <Pencil className="size-4" /> : <Building2 className="size-4" />}
      closeLabel={strings.common.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {strings.common.cancel}
          </Button>
          <Button
            type="submit"
            form="supplier-form"
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {isEdit ? s.form.saveEdit : s.form.create}
          </Button>
        </>
      }
    >
      <form
        id="supplier-form"
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="space-y-4"
      >
        <Field label={s.form.name} required error={errors.name} htmlFor="supplier-name">
          <Input
            id="supplier-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              if (errors.name) setErrors((prev) => ({ ...prev, name: undefined }))
            }}
            placeholder={s.form.namePlaceholder}
            maxLength={200}
            invalid={!!errors.name}
            data-autofocus
            autoComplete="off"
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={s.form.phone} htmlFor="supplier-phone">
            <Input
              id="supplier-phone"
              dir="ltr"
              inputMode="tel"
              className="num text-start"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder={s.form.phonePlaceholder}
              maxLength={50}
              autoComplete="off"
            />
          </Field>
          <Field label={s.form.email} error={errors.email} htmlFor="supplier-email">
            <Input
              id="supplier-email"
              dir="ltr"
              type="email"
              className="text-start"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value)
                if (errors.email) setErrors((prev) => ({ ...prev, email: undefined }))
              }}
              placeholder={s.form.emailPlaceholder}
              maxLength={160}
              invalid={!!errors.email}
              autoComplete="off"
            />
          </Field>
        </div>

        <Field label={s.form.address} htmlFor="supplier-address">
          <Input
            id="supplier-address"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={s.form.addressPlaceholder}
            maxLength={240}
            autoComplete="off"
          />
        </Field>

        <Field label={s.form.notes} htmlFor="supplier-notes" hint={s.form.notesHint}>
          <Textarea
            id="supplier-notes"
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={s.form.notesPlaceholder}
            className="min-h-[72px]"
            maxLength={1000}
          />
        </Field>
      </form>
    </Modal>
  )
}
