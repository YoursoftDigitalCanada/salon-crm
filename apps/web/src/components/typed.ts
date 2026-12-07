/* Typed handles on the theme's plain-JSX components, for the TypeScript files (the JSX files stay untouched). */
import type { ComponentType, CSSProperties, ReactNode } from 'react'
import IconJsx from './Icon'
import { Empty as EmptyJsx } from './ui'
import { BrandMark as BrandMarkJsx } from '../layout/Sidebar'

export const Icon = IconJsx as unknown as ComponentType<{ name: string; size?: number; stroke?: number; className?: string; style?: CSSProperties; title?: string }>
export const BrandMark = BrandMarkJsx as unknown as ComponentType<{ size?: number; bare?: boolean }>
export const Empty = EmptyJsx as unknown as ComponentType<{ icon?: string; title: ReactNode; body?: ReactNode; action?: ReactNode }>
