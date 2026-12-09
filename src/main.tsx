import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'

function App() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas text-ink">
      <div className="rounded border border-border bg-card p-8 text-center">
        <h1 className="text-xl font-semibold">Barhomnz برهومنز</h1>
        <p className="mt-2 text-sm text-slate-500">Scaffold ready.</p>
      </div>
    </main>
  )
}

const container = document.getElementById('root')
if (!container) {
  throw new Error('Root element #root not found')
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
