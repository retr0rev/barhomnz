/**
 * Settings → Printers tab: ESC/POS receipt printer + cash drawer settings,
 * test print / drawer actions, and label printer dimensions.
 * Saves only its own keys through `PUT /api/settings`.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { Play, Printer, RefreshCw, Tag, Wallet } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import settingsStrings from '../../i18n/v2/settings'
import {
  Button,
  Card,
  CardHeader,
  Field,
  Input,
  Segmented,
} from '../kit'
import {
  ApiRequestError,
  printApi,
  saveSettings,
  type ParsedSettingsV2,
} from '../../lib/api'
import { normalizeDigits } from '../../lib/format'
import { ToggleRow } from './ToggleRow'
import { settingsErrorMessage, type SettingsStrings } from './shared'

type PrinterConnection = 'network' | 'usb'
type PrinterEncoding = 'cp1256' | 'utf8'

interface ReceiptForm {
  printerEnabled: boolean
  printerConnection: PrinterConnection
  printerHost: string
  printerPort: string
  printerName: string
  printerEncoding: PrinterEncoding
  printerCodepage: string
  printerCols: string
  printCopies: string
  autoPrintReceipt: boolean
  autoOpenDrawer: boolean
  receiptShowQr: boolean
}

type ReceiptField = keyof ReceiptForm
type ReceiptErrors = Partial<Record<ReceiptField, string>>

interface LabelForm {
  labelWidthMm: string
  labelHeightMm: string
  labelShowCost: boolean
}

type LabelField = keyof LabelForm
type LabelErrors = Partial<Record<LabelField, string>>

function receiptFormFromSettings(settings: ParsedSettingsV2): ReceiptForm {
  return {
    printerEnabled: settings.printerEnabled,
    printerConnection: settings.printerConnection,
    printerHost: settings.printerHost,
    printerPort: String(settings.printerPort),
    printerName: settings.printerName,
    printerEncoding: settings.printerEncoding,
    printerCodepage: String(settings.printerCodepage),
    printerCols: String(settings.printerCols),
    printCopies: String(settings.printCopies),
    autoPrintReceipt: settings.autoPrintReceipt,
    autoOpenDrawer: settings.autoOpenDrawer,
    receiptShowQr: settings.receiptShowQr,
  }
}

function labelFormFromSettings(settings: ParsedSettingsV2): LabelForm {
  return {
    labelWidthMm: String(settings.labelWidthMm),
    labelHeightMm: String(settings.labelHeightMm),
    labelShowCost: settings.labelShowCost,
  }
}

function parseIntInRange(text: string, min: number, max: number): number | null {
  const raw = normalizeDigits(text ?? '').trim()
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

export function PrintersTab({
  settings,
  refreshSettings,
}: {
  settings: ParsedSettingsV2
  refreshSettings: () => Promise<void>
}) {
  const { lang } = useI18n()
  const s: SettingsStrings = tr(settingsStrings, lang)

  /* ---------------- Receipt printer form ---------------- */
  const [receiptForm, setReceiptForm] = useState<ReceiptForm>(() =>
    receiptFormFromSettings(settings),
  )
  const [receiptErrors, setReceiptErrors] = useState<ReceiptErrors>({})
  const [saving, setSaving] = useState(false)

  const receiptSignature = [
    settings.printerEnabled,
    settings.printerConnection,
    settings.printerHost,
    settings.printerPort,
    settings.printerName,
    settings.printerEncoding,
    settings.printerCodepage,
    settings.printerCols,
    settings.printCopies,
    settings.autoPrintReceipt,
    settings.autoOpenDrawer,
    settings.receiptShowQr,
  ].join('|')
  useEffect(() => {
    setReceiptForm(receiptFormFromSettings(settings))
    setReceiptErrors({})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receiptSignature])

  function setReceiptField<K extends ReceiptField>(field: K, value: ReceiptForm[K]) {
    setReceiptForm((prev) => ({ ...prev, [field]: value }))
    setReceiptErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  /* ---------------- Windows printer list ---------------- */
  const [printers, setPrinters] = useState<string[] | null>(null)
  const [printersLoading, setPrintersLoading] = useState(false)
  const [printersError, setPrintersError] = useState(false)

  async function loadPrinters() {
    if (printersLoading) return
    setPrintersLoading(true)
    setPrintersError(false)
    try {
      const result = await printApi.listPrinters()
      setPrinters(result.printers)
    } catch {
      setPrintersError(true)
    } finally {
      setPrintersLoading(false)
    }
  }

  // Fetch the installed Windows printers the first time USB connection is chosen.
  useEffect(() => {
    if (
      receiptForm.printerConnection === 'usb' &&
      printers === null &&
      !printersLoading &&
      !printersError
    ) {
      void loadPrinters()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receiptForm.printerConnection, printers, printersLoading, printersError])

  async function handleReceiptSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return

    const nextErrors: ReceiptErrors = {}
    const host = receiptForm.printerHost.trim()
    if (host.length > 120) nextErrors.printerHost = s.printers.errHost
    const port = parseIntInRange(receiptForm.printerPort, 1, 65535)
    if (port === null) nextErrors.printerPort = s.printers.errPort
    const name = receiptForm.printerName.trim()
    if (name.length > 200) nextErrors.printerName = s.printers.errName
    const codepage = parseIntInRange(receiptForm.printerCodepage, 0, 255)
    if (codepage === null) nextErrors.printerCodepage = s.printers.errCodepage
    const cols = parseIntInRange(receiptForm.printerCols, 32, 64)
    if (cols === null) nextErrors.printerCols = s.printers.errCols
    const copies = parseIntInRange(receiptForm.printCopies, 1, 5)
    if (copies === null) nextErrors.printCopies = s.printers.errCopies

    if (Object.keys(nextErrors).length > 0) {
      setReceiptErrors(nextErrors)
      const first = Object.values(nextErrors).find((message) => Boolean(message))
      if (first) toast.error(first)
      return
    }
    if (port === null || codepage === null || cols === null || copies === null) return

    setReceiptErrors({})
    setSaving(true)
    try {
      await saveSettings({
        printer_enabled: receiptForm.printerEnabled ? '1' : '0',
        printer_connection: receiptForm.printerConnection,
        printer_host: host,
        printer_port: String(port),
        printer_name: name,
        printer_encoding: receiptForm.printerEncoding,
        printer_codepage: String(codepage),
        printer_cols: String(cols),
        auto_print_receipt: receiptForm.autoPrintReceipt ? '1' : '0',
        auto_open_drawer: receiptForm.autoOpenDrawer ? '1' : '0',
        print_copies: String(copies),
        receipt_show_qr: receiptForm.receiptShowQr ? '1' : '0',
      })
      await refreshSettings()
      toast.success(s.printers.saved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.printers.errGeneric))
    } finally {
      setSaving(false)
    }
  }

  /* ---------------- Test actions ---------------- */
  const [actionBusy, setActionBusy] = useState<'test' | 'drawer' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  function printerErrorMessage(error: unknown): string {
    if (error instanceof ApiRequestError) {
      if (error.code === 'PRINTER_NOT_CONFIGURED') return s.printers.errNotConfigured
      if (error.code === 'PRINTER_ERROR') {
        const details = error.details as { message?: unknown } | null | undefined
        const detail =
          details && typeof details.message === 'string' && details.message.trim()
            ? details.message.trim()
            : null
        return detail ? `${s.printers.errPrinter} (${detail})` : s.printers.errPrinter
      }
      if (error.code === 'NETWORK_ERROR') return s.common.errNetwork
    }
    return s.printers.errTestGeneric
  }

  async function handleTestReceipt() {
    if (actionBusy) return
    setActionBusy('test')
    setActionError(null)
    try {
      await printApi.test()
      toast.success(s.printers.testSuccess)
    } catch (error) {
      const message = printerErrorMessage(error)
      setActionError(message)
      toast.error(message)
    } finally {
      setActionBusy(null)
    }
  }

  async function handleOpenDrawer() {
    if (actionBusy) return
    setActionBusy('drawer')
    setActionError(null)
    try {
      await printApi.openDrawer()
      toast.success(s.printers.drawerSuccess)
    } catch (error) {
      const message = printerErrorMessage(error)
      setActionError(message)
      toast.error(message)
    } finally {
      setActionBusy(null)
    }
  }

  /* ---------------- Label printer form ---------------- */
  const [labelForm, setLabelForm] = useState<LabelForm>(() => labelFormFromSettings(settings))
  const [labelErrors, setLabelErrors] = useState<LabelErrors>({})
  const [labelSaving, setLabelSaving] = useState(false)

  const labelSignature = [
    settings.labelWidthMm,
    settings.labelHeightMm,
    settings.labelShowCost,
  ].join('|')
  useEffect(() => {
    setLabelForm(labelFormFromSettings(settings))
    setLabelErrors({})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [labelSignature])

  function setLabelField<K extends LabelField>(field: K, value: LabelForm[K]) {
    setLabelForm((prev) => ({ ...prev, [field]: value }))
    setLabelErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  async function handleLabelSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (labelSaving) return

    const nextErrors: LabelErrors = {}
    const width = parseIntInRange(labelForm.labelWidthMm, 20, 120)
    if (width === null) nextErrors.labelWidthMm = s.printers.errWidth
    const height = parseIntInRange(labelForm.labelHeightMm, 15, 120)
    if (height === null) nextErrors.labelHeightMm = s.printers.errHeight

    if (Object.keys(nextErrors).length > 0) {
      setLabelErrors(nextErrors)
      const first = Object.values(nextErrors).find((message) => Boolean(message))
      if (first) toast.error(first)
      return
    }
    if (width === null || height === null) return

    setLabelErrors({})
    setLabelSaving(true)
    try {
      await saveSettings({
        label_width_mm: String(width),
        label_height_mm: String(height),
        label_show_cost: labelForm.labelShowCost ? '1' : '0',
      })
      await refreshSettings()
      toast.success(s.printers.labelsSaved)
    } catch (error) {
      toast.error(settingsErrorMessage(error, s, s.printers.labelsErrGeneric))
    } finally {
      setLabelSaving(false)
    }
  }

  const isNetwork = receiptForm.printerConnection === 'network'

  return (
    <div className="space-y-4">
      {/* Receipt printer */}
      <Card className="p-5 sm:p-6">
        <CardHeader
          title={s.printers.receiptTitle}
          subtitle={s.printers.receiptSubtitle}
          icon={<Printer className="size-5" />}
        />
        <form
          onSubmit={(event) => void handleReceiptSubmit(event)}
          noValidate
          className="mt-5 space-y-5"
        >
          <ToggleRow
            label={s.printers.enabledLabel}
            hint={s.printers.enabledHint}
            checked={receiptForm.printerEnabled}
            onChange={(next) => setReceiptField('printerEnabled', next)}
            disabled={saving}
          />

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              label={s.printers.connectionLabel}
              htmlFor="printer-connection"
              className="sm:col-span-2"
            >
              <Segmented<PrinterConnection>
                value={receiptForm.printerConnection}
                onChange={(value) => setReceiptField('printerConnection', value)}
                options={[
                  { value: 'network', label: s.printers.connectionNetwork },
                  { value: 'usb', label: s.printers.connectionUsb },
                ]}
              />
            </Field>

            {isNetwork ? (
              <>
                <Field
                  label={s.printers.hostLabel}
                  hint={s.printers.hostHint}
                  htmlFor="printer-host"
                  error={receiptErrors.printerHost}
                >
                  <Input
                    id="printer-host"
                    dir="ltr"
                    className="text-start font-mono text-[12.5px]"
                    autoComplete="off"
                    maxLength={120}
                    value={receiptForm.printerHost}
                    onChange={(event) => setReceiptField('printerHost', event.target.value)}
                    invalid={Boolean(receiptErrors.printerHost)}
                    placeholder={s.printers.hostPlaceholder}
                  />
                </Field>
                <Field
                  label={s.printers.portLabel}
                  hint={s.printers.portHint}
                  htmlFor="printer-port"
                  error={receiptErrors.printerPort}
                >
                  <Input
                    id="printer-port"
                    inputMode="numeric"
                    dir="ltr"
                    className="num text-start"
                    autoComplete="off"
                    value={receiptForm.printerPort}
                    onChange={(event) => setReceiptField('printerPort', event.target.value)}
                    invalid={Boolean(receiptErrors.printerPort)}
                  />
                </Field>
              </>
            ) : (
              <Field
                label={s.printers.nameLabel}
                hint={
                  printersError
                    ? s.printers.listError
                    : printers && printers.length > 0
                      ? fill(s.printers.nameListLoaded, { count: printers.length })
                      : s.printers.nameHint
                }
                htmlFor="printer-name"
                error={receiptErrors.printerName}
                className="sm:col-span-2"
              >
                <Input
                  id="printer-name"
                  list="bh-printer-names"
                  autoComplete="off"
                  maxLength={200}
                  value={receiptForm.printerName}
                  onChange={(event) => setReceiptField('printerName', event.target.value)}
                  invalid={Boolean(receiptErrors.printerName)}
                  placeholder={s.printers.namePlaceholder}
                />
                <datalist id="bh-printer-names">
                  {(printers ?? []).map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
                <div className="pt-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon={<RefreshCw className="size-3.5" />}
                    loading={printersLoading}
                    onClick={() => void loadPrinters()}
                  >
                    {s.printers.refreshPrinters}
                  </Button>
                </div>
              </Field>
            )}

            <Field label={s.printers.encodingLabel} hint={s.printers.encodingHint}>
              <Segmented<PrinterEncoding>
                value={receiptForm.printerEncoding}
                onChange={(value) => setReceiptField('printerEncoding', value)}
                options={[
                  { value: 'cp1256', label: s.printers.encodingCp1256 },
                  { value: 'utf8', label: s.printers.encodingUtf8 },
                ]}
              />
            </Field>
            <Field
              label={s.printers.codepageLabel}
              hint={s.printers.codepageHint}
              htmlFor="printer-codepage"
              error={receiptErrors.printerCodepage}
            >
              <Input
                id="printer-codepage"
                inputMode="numeric"
                className="num"
                autoComplete="off"
                value={receiptForm.printerCodepage}
                onChange={(event) => setReceiptField('printerCodepage', event.target.value)}
                invalid={Boolean(receiptErrors.printerCodepage)}
              />
            </Field>
            <Field
              label={s.printers.colsLabel}
              hint={s.printers.colsHint}
              htmlFor="printer-cols"
              error={receiptErrors.printerCols}
            >
              <Input
                id="printer-cols"
                inputMode="numeric"
                className="num"
                autoComplete="off"
                value={receiptForm.printerCols}
                onChange={(event) => setReceiptField('printerCols', event.target.value)}
                invalid={Boolean(receiptErrors.printerCols)}
              />
            </Field>
            <Field
              label={s.printers.copiesLabel}
              hint={s.printers.copiesHint}
              htmlFor="printer-copies"
              error={receiptErrors.printCopies}
            >
              <Input
                id="printer-copies"
                inputMode="numeric"
                className="num"
                autoComplete="off"
                value={receiptForm.printCopies}
                onChange={(event) => setReceiptField('printCopies', event.target.value)}
                invalid={Boolean(receiptErrors.printCopies)}
              />
            </Field>
          </div>

          <div className="space-y-3">
            <ToggleRow
              label={s.printers.autoPrintLabel}
              hint={s.printers.autoPrintHint}
              checked={receiptForm.autoPrintReceipt}
              onChange={(next) => setReceiptField('autoPrintReceipt', next)}
              disabled={saving}
            />
            <ToggleRow
              label={s.printers.autoDrawerLabel}
              hint={s.printers.autoDrawerHint}
              checked={receiptForm.autoOpenDrawer}
              onChange={(next) => setReceiptField('autoOpenDrawer', next)}
              disabled={saving}
            />
            <ToggleRow
              label={s.printers.showQrLabel}
              hint={s.printers.showQrHint}
              checked={receiptForm.receiptShowQr}
              onChange={(next) => setReceiptField('receiptShowQr', next)}
              disabled={saving}
            />
          </div>

          <div className="flex justify-end border-t border-line pt-4">
            <Button type="submit" loading={saving}>
              {s.printers.save}
            </Button>
          </div>
        </form>
      </Card>

      {/* Test actions */}
      <Card className="p-5 sm:p-6">
        <CardHeader
          title={s.printers.testTitle}
          subtitle={s.printers.testSubtitle}
          icon={<Play className="size-5" />}
        />
        <div className="mt-4 flex flex-wrap gap-2">
          <Button
            variant="secondary"
            icon={<Printer className="size-4" />}
            loading={actionBusy === 'test'}
            disabled={actionBusy !== null}
            onClick={() => void handleTestReceipt()}
          >
            {s.printers.testReceipt}
          </Button>
          <Button
            variant="secondary"
            icon={<Wallet className="size-4" />}
            loading={actionBusy === 'drawer'}
            disabled={actionBusy !== null}
            onClick={() => void handleOpenDrawer()}
          >
            {s.printers.openDrawer}
          </Button>
        </div>
        {actionError ? (
          <p
            role="alert"
            className="mt-4 rounded-xl bg-danger-soft px-3 py-2 text-[12.5px] leading-5 text-danger ring-1 ring-inset ring-danger/20"
          >
            {actionError}
          </p>
        ) : null}
      </Card>

      {/* Label printer */}
      <Card className="p-5 sm:p-6">
        <CardHeader
          title={s.printers.labelsTitle}
          subtitle={s.printers.labelsSubtitle}
          icon={<Tag className="size-5" />}
        />
        <form
          onSubmit={(event) => void handleLabelSubmit(event)}
          noValidate
          className="mt-5 space-y-5"
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              label={s.printers.labelWidthLabel}
              hint={s.printers.labelWidthHint}
              htmlFor="label-width-mm"
              error={labelErrors.labelWidthMm}
            >
              <Input
                id="label-width-mm"
                inputMode="numeric"
                className="num"
                autoComplete="off"
                value={labelForm.labelWidthMm}
                onChange={(event) => setLabelField('labelWidthMm', event.target.value)}
                invalid={Boolean(labelErrors.labelWidthMm)}
                trailing={<span className="text-[12px] text-muted">mm</span>}
              />
            </Field>
            <Field
              label={s.printers.labelHeightLabel}
              hint={s.printers.labelHeightHint}
              htmlFor="label-height-mm"
              error={labelErrors.labelHeightMm}
            >
              <Input
                id="label-height-mm"
                inputMode="numeric"
                className="num"
                autoComplete="off"
                value={labelForm.labelHeightMm}
                onChange={(event) => setLabelField('labelHeightMm', event.target.value)}
                invalid={Boolean(labelErrors.labelHeightMm)}
                trailing={<span className="text-[12px] text-muted">mm</span>}
              />
            </Field>
          </div>
          <ToggleRow
            label={s.printers.labelShowCostLabel}
            hint={s.printers.labelShowCostHint}
            checked={labelForm.labelShowCost}
            onChange={(next) => setLabelField('labelShowCost', next)}
            disabled={labelSaving}
          />
          <div className="flex justify-end border-t border-line pt-4">
            <Button type="submit" loading={labelSaving}>
              {s.printers.labelsSave}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  )
}
