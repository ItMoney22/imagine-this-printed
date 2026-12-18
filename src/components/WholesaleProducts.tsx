import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, PackageSearch, Search } from 'lucide-react'
import ProtectedImage from './ProtectedImage'
import { supabase } from '../lib/supabase'
import { applyStorefrontVisibility } from '../lib/product-visibility'
import { mapProductRow, STOREFRONT_PRODUCT_COLUMNS } from '../lib/storefront-row'
import { PRODUCT_IMAGE_FALLBACK, showProductImageFallback } from '../lib/product-image-fallback'
import { getGalleryImages, isBlankProduct, STOREFRONT_CATEGORIES } from '../lib/product-kind'
import { wholesaleCardPrice } from '../lib/wholesale-price'
import { BUNDLE_DEAL } from '../../backend/shared/promos'
import type { Product } from '../types'
import '../pages/catalog.css'

// Wholesale portal > Products: what the shop really sells, at this buyer's own tier.
// `discountRate` is the server's answer (GET /api/wholesale/account), the same number
// checkout charges from. Ordering is the normal product page and cart (task 7bb63cbd).

const PAGE = 24
const READ_LIMIT = 1000 // the most rows one read gives back

type Sort = 'newest' | 'price-low' | 'price-high' | 'name'

const CATEGORIES = [...STOREFRONT_CATEGORIES, { id: 'blanks', label: 'Blank Tees' }]
const inCategory = (product: Product, id: string) =>
  id === 'all' || (id === 'blanks' ? isBlankProduct(product) : product.category === id)

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`

async function loadPublishedProducts(): Promise<Product[]> {
  const rows: any[] = []
  for (;;) {
    const { data, error } = await applyStorefrontVisibility(supabase.from('products').select(STOREFRONT_PRODUCT_COLUMNS))
      .order('created_at', { ascending: false })
      .order('id')
      .range(rows.length, rows.length + READ_LIMIT - 1)
    if (error) throw error
    rows.push(...data)
    if (data.length < READ_LIMIT) return rows.map(mapProductRow)
  }
}

export default function WholesaleProducts({ tier, discountRate }: { tier: string; discountRate: number }) {
  const [products, setProducts] = useState<Product[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [category, setCategory] = useState('all')
  const [sort, setSort] = useState<Sort>('newest')
  const [search, setSearch] = useState('')
  const [shown, setShown] = useState(PAGE)

  const load = useCallback(async () => {
    setFailed(false)
    setProducts(null)
    try {
      setProducts(await loadPublishedProducts())
    } catch (error) {
      console.error('Wholesale products did not load:', error)
      setFailed(true)
    }
  }, [])
  useEffect(() => { load() }, [load])

  const tierName = tier.charAt(0).toUpperCase() + tier.slice(1)
  const percent = Math.round(discountRate * 100)

  if (failed) {
    return (
      <div role="alert" className="rounded-2xl border border-border bg-card p-6 flex flex-col sm:flex-row sm:items-center gap-4">
        <p className="flex-1 text-text">The products did not load. Please try again.</p>
        <button type="button" onClick={load} className="btn-primary w-full sm:w-auto shrink-0">Try again</button>
      </div>
    )
  }

  const words = search.trim().toLowerCase()
  const matches = (products ?? [])
    .filter(p => inCategory(p, category) && (!words || `${p.name} ${p.description}`.toLowerCase().includes(words)))
    .map(product => ({ product, price: wholesaleCardPrice(product, discountRate) }))
  if (sort === 'name') matches.sort((a, b) => a.product.name.localeCompare(b.product.name))
  if (sort === 'price-low') matches.sort((a, b) => a.price.cents - b.price.cents)
  if (sort === 'price-high') matches.sort((a, b) => b.price.cents - a.price.cents)

  const pills = [{ id: 'all', label: 'All' }, ...CATEGORIES]
    .map(c => ({ ...c, count: (products ?? []).filter(p => inCategory(p, c.id)).length }))
    .filter(c => c.id === 'all' || c.count > 0)
  const change = (apply: () => void) => { apply(); setShown(PAGE) }
  const grid = 'grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 sm:gap-5'

  return (
    <div>
      <div className="mb-5">
        <h2 className="text-lg font-semibold text-text">{tierName} prices, {percent}% off</h2>
        <p className="text-sm text-muted leading-relaxed mt-1 max-w-3xl">
          Open a product to pick its size and add it to your cart. The product page and the cart show the regular
          price. Your {percent}% comes off at checkout when you pay by card. Blank tees, creators' own shirts and
          the {BUNDLE_DEAL.label} deal keep their regular price.
        </p>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center gap-3 mb-4">
        <div className="relative flex-1 sm:max-w-md">
          <Search className="w-4 h-4 text-muted absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={e => change(() => setSearch(e.target.value))}
            placeholder="Search products"
            aria-label="Search products"
            className="w-full h-11 pl-10 pr-4 rounded-full border border-border bg-card text-base sm:text-sm text-text placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </div>
        <div className="flex items-center justify-between gap-3 sm:ml-auto">
          <p className="text-sm text-muted" role="status">
            {products ? <><span className="font-semibold text-text">{matches.length}</span> {matches.length === 1 ? 'product' : 'products'}</> : 'Loading products'}
          </p>
          <select
            value={sort}
            onChange={e => change(() => setSort(e.target.value as Sort))}
            aria-label="Sort"
            className="h-11 px-3 rounded-full border border-border bg-card text-base sm:text-sm text-text focus:outline-none focus:ring-2 focus:ring-primary"
          >
            <option value="newest">Newest</option>
            <option value="price-low">Price: low to high</option>
            <option value="price-high">Price: high to low</option>
            <option value="name">Name: A to Z</option>
          </select>
        </div>
      </div>

      {products && (
        <div className="flex gap-2 overflow-x-auto catalog-pills -mx-4 px-4 sm:mx-0 sm:px-0 sm:flex-wrap mb-5" role="group" aria-label="Category">
          {pills.map(c => {
            const on = category === c.id
            return (
              <button
                key={c.id}
                type="button"
                aria-pressed={on}
                onClick={() => change(() => setCategory(c.id))}
                className={`shrink-0 h-11 px-4 rounded-full border text-sm font-semibold whitespace-nowrap transition-colors ${
                  on ? 'bg-primary border-primary text-white' : 'bg-card border-border text-text hover:border-primary'
                }`}
              >
                {c.label}
                <span className={`ml-1.5 text-xs font-medium ${on ? 'text-white/80' : 'text-muted'}`}>{c.count}</span>
              </button>
            )
          })}
        </div>
      )}

      {!products ? (
        <div className={grid} aria-busy="true">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="bg-card rounded-xl border border-border overflow-hidden animate-pulse">
              <div className="aspect-square bg-border-subtle" />
              <div className="p-4 space-y-2">
                <div className="h-4 bg-border-subtle rounded w-3/4" />
                <div className="h-4 bg-border-subtle rounded w-1/3" />
              </div>
            </div>
          ))}
        </div>
      ) : matches.length === 0 ? (
        <div className="bg-card rounded-2xl border border-border p-8 sm:p-12 text-center">
          <PackageSearch className="w-12 h-12 mx-auto mb-4 text-muted" strokeWidth={1.5} aria-hidden="true" />
          <p className="text-text font-medium mb-5">{words ? `Nothing matches "${search.trim()}".` : 'Nothing to show right now.'}</p>
          <button type="button" onClick={() => change(() => { setSearch(''); setCategory('all') })} className="btn-primary !py-3">
            Show everything
          </button>
        </div>
      ) : (
        <>
          <ul className={grid}>
            {matches.slice(0, shown).map(({ product, price }) => {
              const tiered = price.cents < price.regularCents
              return (
                <li key={product.id}>
                  <Link
                    to={`/product/${product.id}`}
                    className="group flex flex-col h-full bg-card rounded-xl border border-border overflow-hidden transition-all duration-300 hover:border-primary hover:-translate-y-1 hover:shadow-soft-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    <span className="block aspect-square overflow-hidden bg-border-subtle">
                      <ProtectedImage
                        src={getGalleryImages(product)[0] ?? PRODUCT_IMAGE_FALLBACK}
                        alt={product.name}
                        className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
                        onError={showProductImageFallback}
                      />
                    </span>
                    <span className="flex flex-col flex-1 p-3 sm:p-4">
                      <span className="font-semibold text-sm sm:text-base text-text leading-snug line-clamp-2 group-hover:text-primary transition-colors">
                        {product.name}
                      </span>
                      <span className="flex flex-wrap items-baseline gap-x-2 mt-2">
                        <span className="text-xl font-bold text-primary">
                          {price.from && <span className="text-xs font-medium text-muted mr-1">from</span>}
                          {dollars(price.cents)}
                        </span>
                        {tiered && <span className="text-sm text-muted line-through">{dollars(price.regularCents)}</span>}
                      </span>
                      <span className="text-xs text-muted mt-0.5">{tiered ? `Your ${tierName} price` : 'Regular price'}</span>
                      {price.bundle && (
                        <span className="text-xs font-semibold text-text mt-1">{BUNDLE_DEAL.label}</span>
                      )}
                      <span className="mt-auto pt-3 inline-flex items-center gap-1.5 text-sm font-semibold text-primary">
                        View product <ArrowRight className="w-4 h-4 transition-transform group-hover:translate-x-1" aria-hidden="true" />
                      </span>
                    </span>
                  </Link>
                </li>
              )
            })}
          </ul>
          {matches.length > shown && (
            <div className="mt-8 text-center">
              <button type="button" onClick={() => setShown(n => n + PAGE)} className="btn-secondary !py-3">
                Show {Math.min(PAGE, matches.length - shown)} more
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
