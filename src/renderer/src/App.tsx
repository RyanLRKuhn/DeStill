import React, { useState, useEffect } from 'react'
import { AppProvider, useApp } from './context/AppContext'
import { Toolbar } from './components/Toolbar'
import { Column } from './components/Column'
import { AddColumnInput } from './components/AddColumnInput'
import { CompletedDrawer } from './components/CompletedDrawer'
import { QuickCaptureModal } from './components/QuickCaptureModal'
import { AgentLogPanel } from './components/AgentLogPanel'
import { ColumnSessionView } from './components/ColumnSessionView'
import { AgentLogProvider } from './context/AgentLogContext'
import { SettingsPage } from './components/SettingsModal'
import './styles.css'

function Board() {
  const { state } = useApp()
  const [showQuickCapture, setShowQuickCapture] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [sessionColumnId, setSessionColumnId] = useState<string | null>(null)

  useEffect(() => {
    return window.store.onQuickCapture(() => setShowQuickCapture(true))
  }, [])

  if (!state.loaded) {
    return <div className="loading">Loading...</div>
  }

  if (showSettings) {
    return <SettingsPage onClose={() => setShowSettings(false)} />
  }

  const sessionColumn = state.columns.find((c) => c.id === sessionColumnId)
  if (sessionColumn) {
    return (
      <div className="app">
        <Toolbar onOpenSettings={() => setShowSettings(true)} />
        <div className="main">
          <ColumnSessionView column={sessionColumn} onClose={() => setSessionColumnId(null)} />
        </div>
        {showQuickCapture && <QuickCaptureModal onClose={() => setShowQuickCapture(false)} />}
      </div>
    )
  }

  return (
    <div className="app">
      <Toolbar onOpenSettings={() => setShowSettings(true)} />
      <div className="main">
        {state.showCompleted ? (
          <CompletedDrawer />
        ) : (
          <div className="board">
            {state.columns.map((col) => (
              <Column key={col.id} column={col} onOpenSession={setSessionColumnId} />
            ))}
            <AddColumnInput />
          </div>
        )}
      </div>
      {showQuickCapture && <QuickCaptureModal onClose={() => setShowQuickCapture(false)} />}
      <AgentLogPanel />
    </div>
  )
}

export default function App() {
  return (
    <AppProvider>
      <AgentLogProvider>
        <Board />
      </AgentLogProvider>
    </AppProvider>
  )
}
