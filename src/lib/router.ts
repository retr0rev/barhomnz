import { useEffect, useState } from 'react'

export const ROUTES = [
  'dashboard',
  'pos',
  'customers',
  'products',
  'inventory',
  'purchases',
  'sales',
  'reports',
  'accounting',
  'shifts',
  'expenses',
  'settings',
  'stocktakes',
  'promotions',
  'display',
] as const

export type Route = (typeof ROUTES)[number]

export interface RouteState {
  route: Route
  params: Record<string, string>
}

function parseHash(): RouteState {
  const raw = window.location.hash.replace(/^#\/?/, '')
  const [pathPart, queryPart = ''] = raw.split('?')
  const route = (ROUTES as readonly string[]).includes(pathPart)
    ? (pathPart as Route)
    : 'dashboard'
  const params: Record<string, string> = {}
  new URLSearchParams(queryPart).forEach((v, k) => {
    params[k] = v
  })
  return { route, params }
}

export function navigate(
  route: Route,
  params?: Record<string, string | number | undefined | null>,
) {
  const q = new URLSearchParams()
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
    }
  }
  const qs = q.toString()
  const hash = `#/${route}${qs ? `?${qs}` : ''}`
  if (window.location.hash === hash) {
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  } else {
    window.location.hash = hash
  }
}

export function useRoute(): RouteState {
  const [state, setState] = useState<RouteState>(parseHash)
  useEffect(() => {
    const onChange = () => setState(parseHash())
    window.addEventListener('hashchange', onChange)
    if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
      window.history.replaceState(null, '', '#/dashboard')
      setState(parseHash())
    }
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  return state
}
