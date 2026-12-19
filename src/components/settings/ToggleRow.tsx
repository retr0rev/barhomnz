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
    <div className="flex items-center justify-between gap-4 rounded-2xl border border-line bg-surface-2/60 px-4 py-3.5">
      <div className="min-w-0">
        <p className="text-[13px] font-medium text-ink">{label}</p>
        {hint ? <p className="mt-0.5 text-[11.5px] leading-5 text-muted">{hint}</p> : null}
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
