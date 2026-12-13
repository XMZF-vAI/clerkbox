import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import RemoteEntry from './RemoteEntry'
import i18n, { detectSystemLanguage } from '../i18n'
import '../index.css'
import './remote.css'

document.documentElement.classList.add('webui-mode')
i18n.on('languageChanged', (language) => { document.documentElement.lang = language })
void i18n.changeLanguage(detectSystemLanguage()).finally(() => {
  createRoot(document.getElementById('root')!).render(<StrictMode><RemoteEntry /></StrictMode>)
})
