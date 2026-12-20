import React, { useState, useEffect, useMemo } from 'react'
import { useParams, useNavigate, useLocation, Link } from 'react-router-dom'
import { useAuth } from '../context/SupabaseAuthContext'
import { supabase } from '../lib/supabase'
import api from '../lib/api'
import { PRODUCT_IMAGE_FALLBACK, showProductImageFallback } from '../lib/product-image-fallback'
import { ProfileHeader } from '../components/profile/ProfileHeader'
import { ProfileEditPanel } from '../components/profile/ProfileEditPanel'
import { DesignGrid } from '../components/profile/DesignGrid'

interface ProfileData {
  id: string
  username: string
  display_name: string
  avatar_url: string | null
  cover_image_url: string | null
  bio: string | null
  location: string | null
  website: string | null
  role: string
  created_at: string
  // The one store for profile links (task 0e0a201e); social_tiktok is the
  // older column, read only as a fallback.
  social_links: Record<string, string | undefined> | null
  social_tiktok: string | null
  show_designs: boolean
  show_reviews: boolean
  show_activity: boolean
  allow_messages: boolean
  is_public: boolean
}

interface Design {
  id: string
  name: string
  images: string[]
  status: string
  view_count: number
  created_at: string
  product_assets?: { url: string; kind: string; is_primary: boolean }[]
  type?: 'product' | 'imagination_sheet'
  preview_url?: string
  print_type?: string
}

interface Order {
  id: string
  order_number?: string
  total: number
  status: string
  payment_status?: string
  created_at: string
  order_items: { product_name: string; quantity: number; price?: number; image_url?: string; variations?: { size?: string; color?: string } }[]
}

interface Review {
  id: string
  rating: number
  title?: string
  comment: string
  created_at: string
  product_name?: string
  product_id?: string
  product_image?: string
  reviewer_name?: string
  type: 'written' | 'received' | 'pending'
}

interface ProfileStats {
  designCount: number
  salesCount: number
  totalRoyalties: number
  itcBalance: number
  points: number
}

type TabType = 'overview' | 'designs' | 'orders' | 'reviews'

const UserProfilePage = () => {
  const { username } = useParams<{ username: string }>()
  const location = useLocation()
  const navigate = useNavigate()
  const { user } = useAuth()

  const isAccountRoute = location.pathname.startsWith('/account/profile')

  const [profile, setProfile] = useState<ProfileData | null>(null)
  const [designs, setDesigns] = useState<Design[]>([])
  const [orders, setOrders] = useState<Order[]>([])
  const [reviews, setReviews] = useState<Review[]>([])
  const [stats, setStats] = useState<ProfileStats>({ designCount: 0, salesCount: 0, totalRoyalties: 0, itcBalance: 0, points: 0 })
  const [isLoading, setIsLoading] = useState(true)
  const [activeTab, setActiveTab] = useState<TabType>('overview')
  const [isOwnProfile, setIsOwnProfile] = useState(false)
  const [showEditPanel, setShowEditPanel] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (username || isAccountRoute) {
      loadProfile()
    }
  }, [username, isAccountRoute, user])

  const loadProfile = async () => {
    setIsLoading(true)
    setError(null)

    try {
      let userId: string | undefined

      if (isAccountRoute) {
        if (!user) {
          navigate('/login')
          return
        }
        userId = user.id
      } else {
        if (!username) {
          throw new Error('Username required')
        }
        const { data: userProfile } = await supabase
          .from('public_profiles')
          .select('id')
          .eq('username', username)
          .single()

        if (!userProfile) {
          throw new Error('Profile not found')
        }
        userId = userProfile.id
      }

      // Load profile. Own account view reads the full table (all fields, own
      // row via RLS); a public/other profile reads the safe public_profiles
      // view (no email/address/tax_id — anon can't read the base table).
      const { data: profileData, error: profileError } = await supabase
        .from(isAccountRoute ? 'user_profiles' : 'public_profiles')
        .select('*')
        .eq('id', userId)
        .single()

      if (profileError) throw profileError

      setProfile(profileData)
      const isOwn = isAccountRoute || !!(user && user.id === profileData.id)
      setIsOwnProfile(isOwn)

      // userId is guaranteed to be defined at this point
      if (!userId) return

      // Load designs, stats, and additional data in parallel
      const parallelLoads: Promise<void>[] = [
        loadDesigns(userId, isOwn),
        loadStats(userId, isOwn)
      ]
      if (isOwn) {
        parallelLoads.push(loadOrders(userId), loadReviews(userId))
      }
      await Promise.all(parallelLoads)

    } catch (err: any) {
      console.error('Error loading profile:', err)
      setError(err.message || 'Failed to load profile')
      setProfile(null)
    } finally {
      setIsLoading(false)
    }
  }

  const loadDesigns = async (userId: string, isOwn?: boolean) => {
    try {
      // Load products created by user
      let productQuery = supabase
        .from('products')
        .select('id, name, images, status, view_count, created_at, product_assets(url, kind, is_primary)')
        .eq('created_by_user_id', userId)
        .order('created_at', { ascending: false })

      // Non-owners only see approved designs
      if (!isOwn) {
        productQuery = productQuery.in('status', ['approved', 'published'])
      }

      const { data: products, error: productsError } = await productQuery

      if (productsError) {
        console.error('Error loading products:', productsError)
      }

      // Load imagination sheets (gang sheets) created by user - only visible to owner.
      // The table's picture column is thumbnail_url (20251211_imagination_station.sql);
      // asking for preview_url 400'd on every load (42703), so sheets never showed (task 6ae98f5d).
      let sheets: Design[] = []
      if (isOwn) {
        const { data: sheetData, error: sheetsError } = await supabase
          .from('imagination_sheets')
          .select('id, name, thumbnail_url, print_type, status, created_at, updated_at')
          .eq('user_id', userId)
          .order('updated_at', { ascending: false })

        if (sheetsError) {
          console.error('Error loading imagination sheets:', sheetsError)
        } else if (sheetData) {
          sheets = sheetData.map(sheet => ({
            id: sheet.id,
            name: sheet.name || 'Untitled Sheet',
            images: sheet.thumbnail_url ? [sheet.thumbnail_url] : [],
            status: sheet.status || 'draft',
            view_count: 0,
            created_at: sheet.created_at,
            type: 'imagination_sheet' as const,
            preview_url: sheet.thumbnail_url || undefined,
            print_type: sheet.print_type
          }))
        }
      }

      // Map products to include type
      const productDesigns: Design[] = (products || []).map(p => ({
        ...p,
        type: 'product' as const
      }))

      // Combine and sort by date
      const allDesigns = [...productDesigns, ...sheets].sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )

      setDesigns(allDesigns)
    } catch (err) {
      console.error('Failed to load designs:', err)
      setDesigns([])
    }
  }

  const loadStats = async (userId: string, isOwn?: boolean) => {
    try {
      // Get design count
      const { count: designCount } = await supabase
        .from('products')
        .select('*', { count: 'exact', head: true })
        .eq('created_by_user_id', userId)

      // Get royalties from ITC transactions
      const { data: royalties } = await supabase
        .from('itc_transactions')
        .select('amount')
        .eq('user_id', userId)
        .eq('type', 'royalty')

      const totalRoyalties = royalties?.reduce((sum, t) => sum + (t.amount || 0), 0) || 0

      // Get ITC balance if own profile
      let itcBalance = 0
      if (isOwn && user?.wallet) {
        itcBalance = user.wallet.itcBalance || 0
      }

      setStats({
        designCount: designCount || 0,
        salesCount: 0, // Would need order_items analysis
        totalRoyalties,
        itcBalance,
        points: 0
      })
    } catch (err) {
      console.error('Failed to load stats:', err)
    }
  }

  const loadOrders = async (userId: string) => {
    try {
      // Use the API endpoint which properly parses metadata.items
      const response = await api.get('/api/orders/my')

      if (response.data?.orders) {
        // Filter to only show paid orders
        const paidOrders = response.data.orders.filter((order: any) =>
          order.payment_status === 'paid' || order.status === 'completed' || order.status === 'delivered'
        )
        setOrders(paidOrders)
      } else {
        // Fallback to direct Supabase query
        const { data, error } = await supabase
          .from('orders')
          .select('id, order_number, total, status, payment_status, created_at, metadata')
          .eq('user_id', userId)
          .in('payment_status', ['paid'])
          .order('created_at', { ascending: false })
          .limit(20)

        if (error) {
          console.error('Error loading orders:', error)
          return
        }

        // Parse metadata.items for order_items
        const ordersWithItems = (data || []).map(order => ({
          ...order,
          order_items: order.metadata?.items?.map((item: any) => ({
            product_name: item.product?.name || item.name || 'Unknown Product',
            quantity: item.quantity || 1,
            price: item.product?.price || item.price || 0,
            image_url: item.product?.images?.[0] || item.imageUrl
          })) || []
        }))

        setOrders(ordersWithItems)
      }
    } catch (err) {
      console.error('Failed to load orders:', err)
    }
  }

  const loadReviews = async (userId: string) => {
    try {
      // Get reviews written by user. The live reviews table keeps the text in
      // `content` (plus an optional `title`); asking for `comment` 400'd on every
      // load (42703), so written reviews never listed (task 6ae98f5d). The
      // product embed is fine: reviews_product_id_fkey -> products(id) exists.
      const { data: writtenReviews, error: reviewsError } = await supabase
        .from('reviews')
        .select('id, rating, title, content, created_at, product_id, product:products(id, name, images)')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(10)

      if (reviewsError) {
        console.error('Error loading written reviews:', reviewsError)
      }

      const reviewedProductIds = new Set((writtenReviews || []).map(r => r.product_id))

      const mapped: Review[] = (writtenReviews || []).map(r => ({
        id: r.id,
        rating: r.rating,
        title: r.title || undefined,
        comment: r.content || '',
        created_at: r.created_at,
        product_name: (r.product as any)?.name || 'Product',
        product_id: r.product_id,
        product_image: (r.product as any)?.images?.[0],
        type: 'written' as const
      }))

      // Get products from completed orders that haven't been reviewed yet
      try {
        const response = await api.get('/api/orders/my')
        if (response.data?.orders) {
          const completedOrders = response.data.orders.filter((order: any) =>
            order.status === 'completed' || order.status === 'delivered'
          )

          // Extract unique products from completed orders
          const pendingReviews: Review[] = []
          const seenProductIds = new Set<string>()

          for (const order of completedOrders) {
            for (const item of order.order_items || []) {
              const productId = item.product_id
              if (productId && !reviewedProductIds.has(productId) && !seenProductIds.has(productId)) {
                seenProductIds.add(productId)
                pendingReviews.push({
                  id: `pending-${productId}`,
                  rating: 0,
                  comment: '',
                  created_at: order.created_at,
                  product_name: item.product_name || 'Product',
                  product_id: productId,
                  product_image: item.image_url,
                  type: 'pending' as const
                })
              }
            }
          }

          // Put pending reviews first
          setReviews([...pendingReviews, ...mapped])
        } else {
          setReviews(mapped)
        }
      } catch (orderErr) {
        console.error('Error loading orders for reviews:', orderErr)
        setReviews(mapped)
      }
    } catch (err) {
      console.error('Failed to load reviews:', err)
    }
  }

  const handleProfileUpdated = (updatedProfile: Partial<ProfileData>) => {
    if (profile) {
      setProfile({
        ...profile,
        ...updatedProfile
      })
    }
  }

  // Map profile for header (memoized to avoid re-creating object on every render).
  // Every hook stays ABOVE the early returns below: this memo used to sit after
  // them, so the loading render ran one hook fewer than the loaded render and
  // React threw #310 (task e04ad2b2). Null while loading or on error.
  const headerProfile = useMemo(() => {
    if (!profile) return null
    return {
      id: profile.id,
      username: profile.username,
      display_name: profile.display_name || '',
      avatar_url: profile.avatar_url,
      cover_image_url: profile.cover_image_url,
      bio: profile.bio || '',
      location: profile.location || '',
      website: profile.website || '',
      role: profile.role,
      joined_date: profile.created_at,
      social_links: {
        twitter: profile.social_links?.twitter || undefined,
        instagram: profile.social_links?.instagram || undefined,
        tiktok: profile.social_links?.tiktok || profile.social_tiktok || undefined,
        linkedin: profile.social_links?.linkedin || undefined
      }
    }
  }, [profile])

  // Loading state
  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-50">
        {/* Cover skeleton */}
        <div className="h-56 md:h-80 bg-gradient-to-br from-purple-200 to-pink-200 animate-pulse" />

        {/* Card skeleton */}
        <div className="max-w-5xl mx-auto px-4 sm:px-6 -mt-20 relative z-10">
          <div className="bg-white rounded-3xl shadow-soft-xl border border-slate-100 p-6 sm:p-8">
            <div className="flex flex-col sm:flex-row gap-6">
              {/* Avatar skeleton */}
              <div className="w-32 h-32 sm:w-40 sm:h-40 rounded-full bg-slate-200 animate-pulse -mt-24 sm:-mt-28 border-4 border-white" />

              {/* Content skeleton */}
              <div className="flex-1 space-y-3 pt-2">
                <div className="h-8 w-48 bg-slate-200 rounded-lg animate-pulse" />
                <div className="h-4 w-64 bg-slate-100 rounded animate-pulse" />
                <div className="h-4 w-full max-w-md bg-slate-100 rounded animate-pulse" />
              </div>
            </div>

            {/* Stats skeleton */}
            <div className="grid grid-cols-4 gap-4 mt-6 pt-6 border-t border-slate-100">
              {[1, 2, 3, 4].map(i => (
                <div key={i} className="text-center">
                  <div className="h-8 w-16 mx-auto bg-slate-200 rounded animate-pulse" />
                  <div className="h-3 w-12 mx-auto bg-slate-100 rounded mt-2 animate-pulse" />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    )
  }

  // Error / Not found state
  if (error || !profile) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4">
        <div className="text-center max-w-md">
          <div className="w-28 h-28 mx-auto mb-8 rounded-2xl bg-gradient-to-br from-purple-50 to-pink-50 flex items-center justify-center">
            <svg className="w-14 h-14 text-purple-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
            </svg>
          </div>
          <h1 className="text-2xl font-display font-bold text-slate-900 mb-3">
            {error === 'Profile not found' ? 'Profile Not Found' : 'Something went wrong'}
          </h1>
          <p className="text-slate-500 mb-8">
            {isAccountRoute
              ? "You need to be logged in to view your profile."
              : "The profile you're looking for doesn't exist or is private."}
          </p>
          <button
            onClick={() => navigate(isAccountRoute ? '/login' : '/')}
            className="btn-primary"
          >
            {isAccountRoute ? 'Sign In' : 'Go Home'}
          </button>
        </div>
      </div>
    )
  }

  // headerProfile is guaranteed set past the early returns (profile is non-null there).
  if (!headerProfile) return null

  // Tabs configuration
  const tabs: { id: TabType; label: string; icon: React.ReactNode; hidden?: boolean }[] = [
    {
      id: 'overview',
      label: 'Overview',
      icon: <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zM14 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zM14 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z" /></svg>
    },
    {
      id: 'designs',
      label: 'Designs',
      icon: <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>,
      hidden: !profile.show_designs && !isOwnProfile
    },
    {
      id: 'orders',
      label: 'Orders',
      icon: <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 11V7a4 4 0 00-8 0v4M5 9h14l1 12H4L5 9z" /></svg>,
      hidden: !isOwnProfile
    },
    {
      id: 'reviews',
      label: 'Reviews',
      icon: <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" /></svg>,
      hidden: !profile.show_reviews && !isOwnProfile
    }
  ]

  const visibleTabs = tabs.filter(t => !t.hidden)

  // Imagination Sheets are print-sheet drafts, not products: they live in the
  // Designs tab (DesignGrid sends them to /imagination-station/<id>, their
  // editor). The cover, Featured Designs and Recent Activity show products only,
  // so no sheet is ever linked to /product/<id> (task 6ae98f5d). Plain const, not
  // a hook: it sits below the early returns.
  const productDesigns = designs.filter(d => d.type !== 'imagination_sheet')

  return (
    <div className="min-h-screen bg-slate-50 pb-16">
      {/* Profile Header */}
      <ProfileHeader
        profile={headerProfile}
        stats={stats}
        topDesigns={productDesigns.slice(0, 5)}
        isOwnProfile={isOwnProfile}
        onEditClick={() => setShowEditPanel(true)}
      />

      {/* Tab Navigation */}
      <div className="sticky top-16 z-20 bg-white/80 backdrop-blur-lg border-b border-slate-200">
        <div className="max-w-5xl mx-auto px-4 sm:px-6">
          <nav className="flex gap-1 overflow-x-auto py-1">
            {visibleTabs.map(tab => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`flex items-center gap-2 px-5 py-3 text-sm font-medium whitespace-nowrap border-b-2 transition-all ${
                  activeTab === tab.id
                    ? 'border-purple-600 text-purple-600'
                    : 'border-transparent text-slate-500 hover:text-slate-900 hover:border-slate-300'
                }`}
              >
                {tab.icon}
                {tab.label}
              </button>
            ))}
          </nav>
        </div>
      </div>

      {/* Tab Content */}
      <div className="max-w-5xl mx-auto px-4 sm:px-6 mt-8">
        {/* Overview Tab */}
        {activeTab === 'overview' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Main Content */}
            <div className="lg:col-span-2 space-y-6">
              {/* Featured Designs */}
              {productDesigns.length > 0 && (profile.show_designs || isOwnProfile) && (
                <div className="bg-white rounded-2xl shadow-soft border border-slate-100 p-6">
                  <div className="flex items-center justify-between mb-5">
                    <h3 className="text-lg font-display font-bold text-slate-900">Featured Designs</h3>
                    <button
                      onClick={() => setActiveTab('designs')}
                      className="text-sm text-purple-600 hover:text-purple-700 font-medium"
                    >
                      View all
                    </button>
                  </div>
                  <div className="grid grid-cols-3 gap-3">
                    {productDesigns.slice(0, 3).map(design => (
                      <Link
                        key={design.id}
                        to={`/product/${design.id}`}
                        className="aspect-square rounded-xl overflow-hidden bg-slate-100 group"
                      >
                        <img
                          src={design.images?.[0] || PRODUCT_IMAGE_FALLBACK}
                          alt={design.name}
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                          onError={showProductImageFallback}
                        />
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              {/* Activity Feed (own profile with show_activity enabled) */}
              {isOwnProfile && profile.show_activity && (
                <div className="bg-white rounded-2xl shadow-soft border border-slate-100 p-6">
                  <h3 className="text-lg font-display font-bold text-slate-900 mb-5">Recent Activity</h3>
                  <div className="space-y-4">
                    {productDesigns.slice(0, 3).map(design => (
                      <div key={design.id} className="flex items-center gap-4 text-sm">
                        <div className="w-10 h-10 rounded-full bg-purple-50 flex items-center justify-center flex-shrink-0">
                          <svg className="w-5 h-5 text-purple-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                          </svg>
                        </div>
                        <div className="flex-1 min-w-0">
                          <span className="text-slate-500">Created design </span>
                          <span className="text-slate-900 font-medium">{design.name || 'Untitled'}</span>
                        </div>
                        <span className="text-slate-400 text-xs flex-shrink-0">
                          {new Date(design.created_at).toLocaleDateString()}
                        </span>
                      </div>
                    ))}
                    {productDesigns.length === 0 && (
                      <p className="text-slate-400 text-center py-4">No recent activity</p>
                    )}
                  </div>
                </div>
              )}

              {/* Empty state for non-own profiles */}
              {!isOwnProfile && designs.length === 0 && (
                <div className="bg-white rounded-2xl shadow-soft border border-slate-100 p-12 text-center">
                  <p className="text-slate-400">This user hasn't created any public content yet.</p>
                </div>
              )}
            </div>

            {/* Sidebar */}
            <div className="space-y-6">
              {/* Quick Stats */}
              <div className="bg-white rounded-2xl shadow-soft border border-slate-100 p-6">
                {/* Profile Mini Card */}
                <div className="flex items-center gap-3 mb-5 pb-5 border-b border-slate-100">
                  <div className="w-12 h-12 rounded-full overflow-hidden bg-gradient-to-br from-purple-500 to-pink-500 flex-shrink-0 ring-2 ring-purple-100">
                    {profile.avatar_url ? (
                      <img
                        src={profile.avatar_url}
                        alt={profile.display_name || profile.username}
                        className="w-full h-full object-cover"
                        style={{ objectPosition: 'center 20%' }}
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center">
                        <span className="text-lg text-white font-display font-bold">
                          {(profile.display_name || profile.username)?.[0]?.toUpperCase() || '?'}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 truncate">{profile.display_name || profile.username}</p>
                    <p className="text-xs text-slate-500 truncate">@{profile.username}</p>
                  </div>
                </div>

                <h3 className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-4">Stats</h3>
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">Designs</span>
                    <span className="text-slate-900 font-semibold">{stats.designCount}</span>
                  </div>
                  {isOwnProfile && (
                    <>
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500">Total Earnings</span>
                        <span className="text-emerald-600 font-semibold">${stats.totalRoyalties.toFixed(0)}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500">ITC Balance</span>
                        <span className="text-purple-600 font-semibold">{stats.itcBalance.toLocaleString()} ITC</span>
                      </div>
                    </>
                  )}
                </div>
              </div>

              {/* Quick Links (own profile) */}
              {isOwnProfile && (
                <div className="bg-white rounded-2xl shadow-soft border border-slate-100 p-6">
                  <h3 className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-4">Quick Links</h3>
                  <div className="space-y-2">
                    <Link
                      to="/create-design"
                      className="flex items-center gap-3 px-4 py-3 rounded-xl bg-gradient-to-r from-purple-500 to-pink-500 text-white hover:shadow-lg transition-shadow"
                    >
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                      </svg>
                      <span className="font-medium">Create New Design</span>
                    </Link>
                    <Link
                      to="/wallet"
                      className="flex items-center gap-3 px-4 py-3 rounded-xl bg-slate-50 text-slate-700 hover:bg-slate-100 transition-colors"
                    >
                      <svg className="w-5 h-5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z" />
                      </svg>
                      <span className="font-medium">View Wallet</span>
                    </Link>
                    <Link
                      to="/my-designs"
                      className="flex items-center gap-3 px-4 py-3 rounded-xl bg-slate-50 text-slate-700 hover:bg-slate-100 transition-colors"
                    >
                      <svg className="w-5 h-5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                      </svg>
                      <span className="font-medium">Design Dashboard</span>
                    </Link>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Designs Tab */}
        {activeTab === 'designs' && (
          <DesignGrid
            designs={designs}
            isOwnProfile={isOwnProfile}
            showFilters={isOwnProfile}
          />
        )}

        {/* Orders Tab - Redirect to dedicated orders page */}
        {activeTab === 'orders' && isOwnProfile && (
          <div className="bg-white rounded-2xl shadow-soft border border-slate-100 p-12 text-center">
            <div className="w-20 h-20 mx-auto mb-6 rounded-2xl bg-purple-50 flex items-center justify-center">
              <svg className="w-10 h-10 text-purple-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M16 11V7a4 4 0 00-8 0v4M5 9h14l1 12H4L5 9z" />
              </svg>
            </div>
            <h3 className="text-lg font-display font-bold text-slate-900 mb-2">View Your Orders</h3>
            <p className="text-slate-500 mb-6">Track all your orders, view order history, and manage draft orders in one place.</p>
            {/* /my-orders is not a registered route in App.tsx — this 404'd.
                The MyOrders page is mounted at /account/orders. */}
            <Link
              to="/account/orders"
              className="btn-primary inline-flex items-center gap-2"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
              </svg>
              Go to My Orders
            </Link>
          </div>
        )}

        {/* Reviews Tab */}
        {activeTab === 'reviews' && (
          <div className="space-y-4">
            {reviews.length === 0 ? (
              <div className="bg-white rounded-2xl shadow-soft border border-slate-100 p-12 text-center">
                <div className="w-20 h-20 mx-auto mb-6 rounded-2xl bg-amber-50 flex items-center justify-center">
                  <svg className="w-10 h-10 text-amber-400" fill="currentColor" viewBox="0 0 20 20">
                    <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
                  </svg>
                </div>
                <h3 className="text-lg font-display font-bold text-slate-900 mb-2">No reviews yet</h3>
                <p className="text-slate-500">
                  {isOwnProfile
                    ? "Make a purchase to leave your first review!"
                    : "This user hasn't written any reviews yet."}
                </p>
              </div>
            ) : (
              reviews.map(review => (
                <div
                  key={review.id}
                  className={`bg-white rounded-2xl shadow-soft border p-5 ${
                    review.type === 'pending' ? 'border-purple-200 bg-gradient-to-r from-purple-50/50 to-white' : 'border-slate-100'
                  }`}
                >
                  <div className="flex items-start gap-4">
                    {/* Product Image */}
                    {review.product_image && (
                      <div className="flex-shrink-0 w-16 h-16 rounded-xl overflow-hidden bg-slate-100">
                        <img
                          src={review.product_image}
                          alt={review.product_name}
                          className="w-full h-full object-cover"
                          onError={(e) => {
                            (e.target as HTMLImageElement).style.display = 'none'
                          }}
                        />
                      </div>
                    )}
                    <div className="flex-1">
                      {review.type === 'pending' ? (
                        <>
                          <div className="flex items-center gap-2 mb-2">
                            <span className="px-2 py-0.5 text-xs font-semibold rounded-full bg-purple-100 text-purple-700">
                              Awaiting Review
                            </span>
                          </div>
                          <p className="text-slate-900 font-medium">{review.product_name}</p>
                          <p className="text-sm text-slate-500 mt-1">
                            Share your experience with this product
                          </p>
                          <Link
                            to={`/product/${review.product_id}#reviews`}
                            className="inline-flex items-center gap-2 mt-3 px-4 py-2 bg-purple-600 text-white text-sm font-medium rounded-lg hover:bg-purple-700 transition-colors"
                          >
                            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                            </svg>
                            Write Review
                          </Link>
                        </>
                      ) : (
                        <>
                          <div className="flex items-center gap-3 mb-2">
                            <div className="flex">
                              {[1, 2, 3, 4, 5].map(star => (
                                <svg
                                  key={star}
                                  className={`w-5 h-5 ${star <= review.rating ? 'text-amber-400' : 'text-slate-200'}`}
                                  fill="currentColor"
                                  viewBox="0 0 20 20"
                                >
                                  <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
                                </svg>
                              ))}
                            </div>
                            <span className="text-sm text-slate-500">
                              on <span className="font-medium text-slate-700">{review.product_name}</span>
                            </span>
                          </div>
                          {review.title && (
                            <p className="text-slate-900 font-semibold mb-1">{review.title}</p>
                          )}
                          <p className="text-slate-700 leading-relaxed">{review.comment}</p>
                          <p className="text-xs text-slate-400 mt-3">
                            {new Date(review.created_at).toLocaleDateString('en-US', {
                              month: 'long',
                              day: 'numeric',
                              year: 'numeric'
                            })}
                          </p>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* Edit Panel */}
      {isOwnProfile && profile && (
        <ProfileEditPanel
          isOpen={showEditPanel}
          onClose={() => setShowEditPanel(false)}
          profile={{
            id: profile.id,
            username: profile.username,
            display_name: profile.display_name,
            avatar_url: profile.avatar_url,
            cover_image_url: profile.cover_image_url,
            bio: profile.bio,
            location: profile.location,
            website: profile.website,
            social_twitter: profile.social_links?.twitter || null,
            social_instagram: profile.social_links?.instagram || null,
            social_tiktok: profile.social_links?.tiktok || profile.social_tiktok || null,
            show_designs: profile.show_designs ?? true,
            show_reviews: profile.show_reviews ?? true,
            show_activity: profile.show_activity ?? false,
            allow_messages: profile.allow_messages ?? false
          }}
          onProfileUpdated={handleProfileUpdated}
        />
      )}
    </div>
  )
}

export default UserProfilePage
