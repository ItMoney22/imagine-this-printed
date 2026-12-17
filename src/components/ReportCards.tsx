import React from 'react'
import type { LucideIcon } from 'lucide-react'

// The pieces Founder Earnings and Kiosk Analytics share. A read that fails shows ReadFailed and no number at all.

export const formatCents = (cents: number): string =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100)

export const shortDate = (iso: string): string =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

export const SELECT = 'form-select min-h-11 min-w-0 rounded-md border border-border bg-card px-3 text-sm text-text'

export const ReportPage: React.FC<{ title: string; about: string; children: React.ReactNode }> = ({ title, about, children }) => (
  <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
    <div className="mb-6">
      <h1 className="text-3xl font-bold text-text">{title}</h1>
      <p className="text-muted">{about}</p>
    </div>
    {children}
  </div>
)

export const Card: React.FC<{ title?: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="bg-card rounded-lg shadow p-6">
    {title && <h2 className="text-lg font-medium text-text mb-4">{title}</h2>}
    {children}
  </section>
)

export const Figure: React.FC<{ label: string; value: string; note?: string; icon: LucideIcon }> = ({ label, value, note, icon: Icon }) => (
  <Card>
    <div className="flex items-start">
      <Icon className="w-8 h-8 shrink-0 text-primary" aria-hidden="true" />
      <div className="ml-4">
        <p className="text-sm font-medium text-muted">{label}</p>
        <p className="text-2xl font-semibold text-text tabular-nums">{value}</p>
        {note && <p className="text-sm text-muted">{note}</p>}
      </div>
    </div>
  </Card>
)

export const EmptyCard: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <div className="bg-card rounded-lg shadow px-6 py-10 text-center">
    <h2 className="text-xl font-medium text-text mb-2">{title}</h2>
    {children}
  </div>
)

export const Reading: React.FC<{ what: string }> = ({ what }) => (
  <Card>
    <p className="text-muted mb-3">{what}</p>
    <div role="progressbar" aria-label={what} className="h-2 overflow-hidden rounded-full bg-border">
      <div className="h-full w-full rounded-full bg-primary animate-subtle-pulse" />
    </div>
  </Card>
)

export const ReadFailed: React.FC<{ message: string; onRetry: () => void }> = ({ message, onRetry }) => (
  <div role="alert" className="bg-card rounded-lg shadow p-6">
    <p className="text-text mb-4">{message}</p>
    <button onClick={onRetry} className="btn-secondary">Try again</button>
  </div>
)
