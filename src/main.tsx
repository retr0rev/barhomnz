import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ExitGuard } from './components/ExitGuard'
import { UpdateNotice } from './components/UpdateNotice'
import { I18nProvider } from './i18n'
import './index.css'

const container = document.getElementById('root')
if (!container) {
  throw new Error('Root element #root not found')
}

createRoot(container).render(
  <StrictMode>
    <I18nProvider>
      {/* Mounted beside the shell so an open shift blocks a window close
          even while the sign-in screen is showing. */}
      <App />
      <ExitGuard />
      <UpdateNotice />
    </I18nProvider>
  </StrictMode>,
)
