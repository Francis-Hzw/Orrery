import { useId, useRef } from "react"
import type { ReactNode } from "react"

export interface TabOption<T extends string> { id: T; label: string; icon?: ReactNode }

/** Automatic activation with roving focus; the selected panel stays mounted. */
export function Tabs<T extends string>({ label, options, value, onChange, children, orientation = "horizontal" }: {
  label: string
  options: TabOption<T>[]
  value: T
  onChange: (value: T) => void
  children: (id: T) => ReactNode
  orientation?: "horizontal" | "vertical"
}) {
  const id = useId()
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  return (
    <div className={"tab-layout tab-layout-" + orientation}>
      <div className="panel-tabs" role="tablist" aria-label={label} aria-orientation={orientation}>
        {options.map((option, index) => (
          <button key={option.id} ref={(node) => { buttons.current[index] = node }} type="button" role="tab"
            id={id + "-tab-" + option.id} aria-controls={id + "-panel-" + option.id}
            aria-selected={value === option.id} tabIndex={value === option.id ? 0 : -1}
            onClick={() => onChange(option.id)}
            onKeyDown={(event) => {
              let next: number
              if (event.key === (orientation === "vertical" ? "ArrowDown" : "ArrowRight")) next = (index + 1) % options.length
              else if (event.key === (orientation === "vertical" ? "ArrowUp" : "ArrowLeft")) next = (index + options.length - 1) % options.length
              else if (event.key === "Home") next = 0
              else if (event.key === "End") next = options.length - 1
              else return
              event.preventDefault()
              const option = options[next]
              if (option) { onChange(option.id); buttons.current[next]?.focus() }
            }}>
            {option.icon}{option.label}
          </button>
        ))}
      </div>
      {options.map((option) => (
        <div key={option.id} className="tab-panel" role="tabpanel" id={id + "-panel-" + option.id}
          aria-labelledby={id + "-tab-" + option.id} hidden={value !== option.id} tabIndex={0}>
          {children(option.id)}
        </div>
      ))}
    </div>
  )
}
