import type { CSSProperties, ReactNode } from 'react'

/** The app's dark cards and labels (Home.tsx, Dashboard.tsx), for the Finanças screens. */

export const card: CSSProperties = { background: '#13131c', border: '1px solid #1e1e2a', borderRadius: 12, padding: '16px 20px' }

export const label: CSSProperties = { fontSize: 10, fontWeight: 700, letterSpacing: 1.2, textTransform: 'uppercase', color: '#3a3a4a' }

export const input: CSSProperties = {
  background: '#1a1a26', border: '1px solid #333', borderRadius: 6, color: '#ccc', padding: '6px 10px', fontSize: 13, boxSizing: 'border-box',
}

export const th: CSSProperties = { padding: '8px 12px', textAlign: 'left', color: '#555', fontWeight: 500, fontSize: 11, whiteSpace: 'nowrap' }
export const td: CSSProperties = { padding: '8px 12px', color: '#ccc', fontSize: 13, verticalAlign: 'top' }
export const tdNum: CSSProperties = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }
export const thNum: CSSProperties = { ...th, textAlign: 'right' }

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 12 }}>
      <div style={label}>{children}</div>
      {right}
    </div>
  )
}

export function Banner({ color, children, style }: { color: string; children: ReactNode; style?: CSSProperties }) {
  return (
    <div style={{ background: color + '14', border: `1px solid ${color}44`, color, borderRadius: 8, fontSize: 12, padding: '9px 14px', marginBottom: 12, lineHeight: 1.5, ...style }}>
      {children}
    </div>
  )
}

export function Button({ children, onClick, disabled, tone = 'plain', title, style }: {
  children: ReactNode; onClick?: () => void; disabled?: boolean; tone?: 'plain' | 'green' | 'red'; title?: string; style?: CSSProperties
}) {
  const c = tone === 'green' ? '#22c55e' : tone === 'red' ? '#ef4444' : null
  return (
    <button onClick={onClick} disabled={disabled} title={title} style={{
      background: c ? c + '22' : '#1e1e2a', border: `1px solid ${c ? c + '55' : '#333'}`, color: c ?? '#ccc',
      borderRadius: 6, padding: '5px 12px', fontSize: 12, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1, whiteSpace: 'nowrap',
      ...style,
    }}>
      {children}
    </button>
  )
}

/** The app's segmented picker (Home's period buttons). */
export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { id: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div style={{ display: 'inline-flex', gap: 3, background: '#0e0e16', border: '1px solid #1e1e2a', borderRadius: 9, padding: 3 }}>
      {options.map(o => (
        <button key={o.id} onClick={() => onChange(o.id)} style={{
          padding: '4px 11px', borderRadius: 6, fontSize: 11, fontWeight: 600,
          background: value === o.id ? '#22c55e' : 'transparent', color: value === o.id ? '#000' : '#555',
          border: 'none', cursor: 'pointer', whiteSpace: 'nowrap',
        }}>{o.label}</button>
      ))}
    </div>
  )
}

export function Tag({ color, children, title }: { color: string; children: ReactNode; title?: string }) {
  return (
    <span title={title} style={{ fontSize: 10, fontWeight: 600, color, background: color + '22', padding: '1px 6px', borderRadius: 4, whiteSpace: 'nowrap' }}>
      {children}
    </span>
  )
}

export function Chevron({ open }: { open: boolean }) {
  return <span style={{ display: 'inline-block', width: 12, color: '#555', fontSize: 10, transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s' }}>▶</span>
}

export function Loading({ text }: { text: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 30, justifyContent: 'center' }}>
      <div className="spin" style={{ width: 20, height: 20 }} />
      <span style={{ color: '#555', fontSize: 13 }}>{text}</span>
    </div>
  )
}
