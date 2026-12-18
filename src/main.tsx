import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/alexandria/index.css'
import '@fontsource/ibm-plex-sans-arabic/400.css'
import '@fontsource/ibm-plex-sans-arabic/500.css'
import '@fontsource/ibm-plex-sans-arabic/600.css'
import '@fontsource/ibm-plex-sans-arabic/700.css'
import './index.css'
import App from './App'
import { ExitGuard } from './components/ExitGuard'
import { UpdateNotice } from './components/UpdateNotice'
import { I18nProvider } from './i18n'

// Apply the persisted theme before the first paint so there is no light flash.
try {
  if (window.localStorage.getItem('barhomnz-theme') === 'dark') {
    document.documentElement.classList.add('dark')
  } else {
    document.documentElement.classList.remove('dark')
  }
} catch {
  // localStorage can be unavailable (private mode); the app stays light.
}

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
