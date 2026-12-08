/* Typed handles on the theme's plain-JSX components, for the TypeScript files (the JSX files stay untouched). */
import type { ComponentType, CSSProperties, ReactNode } from 'react'
import IconJsx from './Icon'
import {
  Avatar as AvatarJsx,
  Card as CardJsx,
  CardHead as CardHeadJsx,
  Checkbox as CheckboxJsx,
  Chip as ChipJsx,
  CountUp as CountUpJsx,
  Drawer as DrawerJsx,
  Empty as EmptyJsx,
  Menu as MenuJsx,
  Modal as ModalJsx,
  PageHead as PageHeadJsx,
  SearchInput as SearchInputJsx,
  Segmented as SegmentedJsx,
  Select as SelectJsx,
  Toggle as ToggleJsx,
} from './ui'
import { BrandMark as BrandMarkJsx } from '../layout/Sidebar'

export const Icon = IconJsx as unknown as ComponentType<{ name: string; size?: number; stroke?: number; className?: string; style?: CSSProperties; title?: string }>
export const BrandMark = BrandMarkJsx as unknown as ComponentType<{ size?: number; bare?: boolean }>
export const Empty = EmptyJsx as unknown as ComponentType<{ icon?: string; title: ReactNode; body?: ReactNode; action?: ReactNode }>
export const Card = CardJsx as unknown as ComponentType<{ as?: string; d?: number; className?: string; style?: CSSProperties; children?: ReactNode; 'aria-label'?: string }>
export const CardHead = CardHeadJsx as unknown as ComponentType<{ title: ReactNode; sub?: ReactNode; children?: ReactNode; i?: number }>
export const Chip = ChipJsx as unknown as ComponentType<{ tone?: string; dot?: boolean; className?: string; children?: ReactNode }>
export const Drawer = DrawerJsx as unknown as ComponentType<{ open: boolean; onClose: () => void; title: string; width?: number; head?: ReactNode; children?: ReactNode; footer?: ReactNode }>
export const Modal = ModalJsx as unknown as ComponentType<{ open: boolean; onClose: () => void; title: ReactNode; sub?: ReactNode; icon?: string; width?: number; children?: ReactNode; footer?: ReactNode; className?: string }>

export interface Option<V extends string = string> {
  value: V
  label: ReactNode
  icon?: string
  count?: number
}
export type MenuEntry = 'divider' | { label: string; icon?: string; tone?: string; run: () => void }
export const SearchInput = SearchInputJsx as unknown as ComponentType<{ value: string; onChange: (v: string) => void; placeholder?: string; className?: string; autoFocus?: boolean }>
export const Select = SelectJsx as unknown as <V extends string>(p: { value: V; options: Option<V>[]; onChange: (v: V) => void; icon?: string; label: string; className?: string; align?: 'start' | 'end'; block?: boolean }) => ReactNode
export const Segmented = SegmentedJsx as unknown as <V extends string>(p: { items: Option<V>[]; value: V; onChange: (v: V) => void; size?: 'sm' | 'md'; className?: string; label: string }) => ReactNode
export const Checkbox = CheckboxJsx as unknown as ComponentType<{ checked: boolean; mixed?: boolean; onChange: (on: boolean) => void; label: string }>
export const Menu = MenuJsx as unknown as ComponentType<{ items: MenuEntry[]; icon?: string; label?: string; align?: 'start' | 'end'; className?: string; size?: number }>
export const PageHead = PageHeadJsx as unknown as ComponentType<{ title: ReactNode; sub?: ReactNode; eyebrow?: ReactNode; children?: ReactNode }>
export const Avatar = AvatarJsx as unknown as ComponentType<{ name?: string; hue?: number; size?: number; className?: string; style?: CSSProperties }>
export const CountUp = CountUpJsx as unknown as ComponentType<{ value: number; format?: (n: number) => string; delay?: number; className?: string }>
export const Toggle = ToggleJsx as unknown as ComponentType<{ on: boolean; onChange: (on: boolean) => void; label: string; size?: 'sm' | 'md' }>
