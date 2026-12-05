import '@fontsource/inter/latin-400.css'
import '@fontsource/inter/latin-500.css'
import '@fontsource/inter/latin-600.css'
import '@fontsource/inter/latin-700.css'
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { ThemeProvider } from './ui/theme-provider'
import './styles.css'
import './tokens.generated.css'
import './design-system.css'
import './operational-workspaces.css'
import './management-workspaces.css'
import './final-polish.css'
import './zip-import.css'
import './central-autonomy.css'
import './ui/primitives.css'
import './ui/operations.css'
import './ui/automation.css'
import './ui/management.css'
import './ui/complementary.css'
import './ui/groups-intelligence.css'
import './ui/campaigns.css'
import './ui/themes.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </React.StrictMode>,
)
