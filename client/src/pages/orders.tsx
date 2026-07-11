import { useState, useMemo } from 'react'
import { useQuery, useMutation } from '@tanstack/react-query'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ShoppingCart, Package, DollarSign, Calendar, User, MapPin, RefreshCw, Search, X } from 'lucide-react'
import { apiRequest, queryClient } from '@/lib/queryClient'
import { useToast } from '@/hooks/use-toast'

interface OrderItem {
  productId: string
  productName?: string
  price: string | number
  quantity: number
  total: string | number
}

interface Order {
  id: string
  orderNumber?: string
  telegramUserId: string
  customerName?: string
  items: string
  totalAmount: number
  status: string
  shippingAddress?: string
  contactInfo?: string
  createdAt: string
}

const ALL_STATUSES = ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'completed', 'cancelled']
const STATUS_FILTER_OPTIONS = ['all', ...ALL_STATUSES]

function statusColor(status: string) {
  switch (status.toLowerCase()) {
    case 'pending':    return 'bg-yellow-100 text-yellow-800 border-yellow-200'
    case 'confirmed':  return 'bg-blue-100 text-blue-800 border-blue-200'
    case 'processing': return 'bg-purple-100 text-purple-800 border-purple-200'
    case 'shipped':    return 'bg-indigo-100 text-indigo-800 border-indigo-200'
    case 'delivered':  return 'bg-green-100 text-green-800 border-green-200'
    case 'completed':  return 'bg-green-100 text-green-800 border-green-200'
    case 'cancelled':  return 'bg-red-100 text-red-800 border-red-200'
    default:           return 'bg-gray-100 text-gray-800 border-gray-200'
  }
}

function parseItems(raw: string): OrderItem[] {
  try { return JSON.parse(raw) } catch { return [] }
}

function formatPrice(val: string | number | undefined) {
  const n = Number(val ?? 0)
  return isNaN(n) ? '—' : `$${n.toFixed(2)}`
}

export default function Orders() {
  const { toast } = useToast()
  const [updatingId, setUpdatingId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')

  const { data: orders = [], isLoading, isError, error, refetch } = useQuery<Order[]>({
    queryKey: ['/api/orders'],
    refetchInterval: 15000,
  })

  const updateStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      apiRequest(`/api/orders/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
        headers: { 'Content-Type': 'application/json' },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/orders'] })
      toast({ title: 'Order status updated' })
      setUpdatingId(null)
    },
    onError: () => {
      toast({ title: 'Failed to update status', variant: 'destructive' })
      setUpdatingId(null)
    },
  })

  const filteredOrders = useMemo(() => {
    const q = search.trim().toLowerCase()
    return orders.filter(o => {
      const matchesSearch = !q ||
        (o.orderNumber || '').toLowerCase().includes(q) ||
        (o.customerName || '').toLowerCase().includes(q) ||
        o.telegramUserId.toLowerCase().includes(q) ||
        (o.shippingAddress || '').toLowerCase().includes(q)
      const matchesStatus = statusFilter === 'all' || o.status === statusFilter
      return matchesSearch && matchesStatus
    })
  }, [orders, search, statusFilter])

  const pending    = orders.filter(o => o.status === 'pending').length
  const processing = orders.filter(o => ['confirmed', 'processing'].includes(o.status)).length
  const completed  = orders.filter(o => ['shipped', 'delivered', 'completed'].includes(o.status)).length
  const revenue    = orders.reduce((s, o) => s + Number(o.totalAmount ?? 0), 0)

  return (
    <div className="space-y-4 md:space-y-6 p-4 md:p-6">

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-4">
        <div>
          <h1 className="text-2xl md:text-3xl font-bold">Order Management</h1>
          <p className="text-sm md:text-base text-gray-600 mt-1">View and manage customer orders from Telegram bot</p>
        </div>
        <div className="flex items-center gap-3">
          <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isLoading}>
            <RefreshCw className={`w-4 h-4 mr-2 ${isLoading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
          <div className="text-center sm:text-right">
            <div className="text-2xl font-bold text-blue-600">{orders.length}</div>
            <div className="text-sm text-gray-600">Total Orders</div>
          </div>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-gray-600">Pending</p>
                <p className="text-2xl font-bold text-yellow-600">{pending}</p>
              </div>
              <Package className="w-8 h-8 text-yellow-500" />
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-gray-600">Processing</p>
                <p className="text-2xl font-bold text-purple-600">{processing}</p>
              </div>
              <ShoppingCart className="w-8 h-8 text-purple-500" />
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-gray-600">Completed</p>
                <p className="text-2xl font-bold text-green-600">{completed}</p>
              </div>
              <Package className="w-8 h-8 text-green-500" />
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm text-gray-600">Total Revenue</p>
                <p className="text-2xl font-bold text-blue-600">{formatPrice(revenue)}</p>
              </div>
              <DollarSign className="w-8 h-8 text-blue-500" />
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Search + Filter bar */}
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <Input
            placeholder="Search by order #, customer name, or Telegram ID…"
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="pl-9 pr-9"
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-full sm:w-44">
            <SelectValue placeholder="Filter by status" />
          </SelectTrigger>
          <SelectContent>
            {STATUS_FILTER_OPTIONS.map(s => (
              <SelectItem key={s} value={s} className="capitalize">
                {s === 'all' ? 'All statuses' : s}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Results count when searching */}
      {(search || statusFilter !== 'all') && !isLoading && (
        <p className="text-sm text-gray-500">
          Showing {filteredOrders.length} of {orders.length} orders
          {search && <> matching "<span className="font-medium">{search}</span>"</>}
          {statusFilter !== 'all' && <> with status <span className="font-medium capitalize">{statusFilter}</span></>}
        </p>
      )}

      {/* Order list */}
      <div className="space-y-4">
        {isError && (
          <Card className="border-red-200">
            <CardContent className="p-4 text-red-600 text-sm">
              ⚠️ Failed to load orders: {String((error as any)?.message || 'Unknown error')}
              <Button variant="outline" size="sm" className="ml-3" onClick={() => refetch()}>Retry</Button>
            </CardContent>
          </Card>
        )}
        {isLoading ? (
          <Card><CardContent className="text-center py-10 text-gray-500">Loading orders…</CardContent></Card>
        ) : filteredOrders.length === 0 ? (
          <Card>
            <CardContent className="text-center py-10">
              <ShoppingCart className="w-12 h-12 text-gray-400 mx-auto mb-4" />
              {orders.length === 0 ? (
                <>
                  <h3 className="text-lg font-medium text-gray-900 mb-2">No orders yet</h3>
                  <p className="text-gray-600">Orders from your Telegram bot will appear here.</p>
                </>
              ) : (
                <>
                  <h3 className="text-lg font-medium text-gray-900 mb-2">No orders match your search</h3>
                  <Button variant="outline" size="sm" onClick={() => { setSearch(''); setStatusFilter('all') }}>
                    Clear filters
                  </Button>
                </>
              )}
            </CardContent>
          </Card>
        ) : (
          filteredOrders.map((order) => {
            const items = parseItems(order.items)
            const isUpdating = updatingId === order.id
            return (
              <Card key={order.id}>
                <CardHeader className="pb-3">
                  <div className="flex flex-col sm:flex-row sm:justify-between sm:items-start gap-2">
                    <div className="flex-1 min-w-0">
                      <CardTitle className="text-base md:text-lg">
                        Order {order.orderNumber ? `#${order.orderNumber}` : `#${order.id.slice(0, 8)}`}
                      </CardTitle>
                      <div className="flex items-center text-xs md:text-sm text-gray-500 mt-1 gap-3">
                        <span className="flex items-center gap-1">
                          <Calendar className="w-4 h-4 flex-shrink-0" />
                          {new Date(order.createdAt).toLocaleDateString()} at {new Date(order.createdAt).toLocaleTimeString()}
                        </span>
                        <span className="text-gray-400">Telegram: {order.telegramUserId}</span>
                      </div>
                    </div>
                    <div className="flex sm:flex-col items-center sm:items-end gap-2">
                      <Badge className={statusColor(order.status)}>{order.status}</Badge>
                      <div className="text-lg font-bold text-green-600">{formatPrice(order.totalAmount)}</div>
                    </div>
                  </div>
                </CardHeader>
                <CardContent>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <div className="flex items-center text-sm text-gray-600 gap-1">
                        <User className="w-4 h-4 flex-shrink-0" />
                        {order.customerName || `User ${order.telegramUserId}`}
                      </div>
                      {order.shippingAddress && order.shippingAddress !== 'TBD' && (
                        <div className="flex items-start text-sm text-gray-600 gap-1">
                          <MapPin className="w-4 h-4 flex-shrink-0 mt-0.5" />
                          <span className="break-words whitespace-pre-line">{order.shippingAddress}</span>
                        </div>
                      )}
                      <div className="pt-2">
                        <p className="text-xs text-gray-500 mb-1">Update status:</p>
                        <div className="flex items-center gap-2">
                          <Select
                            value={order.status}
                            onValueChange={(val) => {
                              setUpdatingId(order.id)
                              updateStatus.mutate({ id: order.id, status: val })
                            }}
                            disabled={isUpdating}
                          >
                            <SelectTrigger className="w-36 h-8 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {ALL_STATUSES.map(s => (
                                <SelectItem key={s} value={s} className="text-xs capitalize">{s}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {isUpdating && <RefreshCw className="w-4 h-4 animate-spin text-gray-400" />}
                        </div>
                      </div>
                    </div>
                    <div>
                      <h4 className="font-medium text-sm text-gray-700 mb-2">Order Items:</h4>
                      {items.length > 0 ? (
                        <div className="space-y-1">
                          {items.map((item: OrderItem, idx: number) => (
                            <div key={idx} className="text-sm text-gray-600">
                              • {item.productName || `Product ${(item.productId || '').slice(0, 8)}`}
                              {' '}× {item.quantity} = {formatPrice(item.total ?? (Number(item.price) * item.quantity))}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="text-sm text-gray-500">No item details</p>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            )
          })
        )}
      </div>
    </div>
  )
}
