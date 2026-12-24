/**
 * Shared settings toggle row: a label + hint on one side and a kit `Switch`
 * on the other, styled like the inline switch row in `TaxTab`.
 */
import { Switch } from '../kit'

export function ToggleRow({
  label,
  hint,
  checked,
  onChange,
  disabled,
  id,
}: {
  label: string
  hint?: string
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  id?: string
}) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-card border border-line bg-surface-2/60 px-4 py-4">
      <div className="min-w-0">
        <p className="text-sm font-medium text-ink">{label}</p>
        {hint ? <p className="mt-1 text-xs text-muted">{hint}</p> : null}
      </div>
      <Switch
        id={id}
        checked={checked}
        onChange={onChange}
        disabled={disabled}
        label={label}
      />
    </div>
  )
}
