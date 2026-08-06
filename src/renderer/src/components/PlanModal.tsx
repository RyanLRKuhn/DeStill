import React, { useEffect, useState } from 'react'
import { Task } from '../types'

interface Props {
  task: Task
  onClose: () => void
}

export function PlanModal({ task, onClose }: Props) {
  const [loading, setLoading] = useState(true)
  const [plan, setPlan] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  const isLinear = Boolean(task.ticket?.includes('linear.app'))

  async function runPlan() {
    setLoading(true)
    setError(null)
    setSaved(false)
    const result = await window.agent.plan({ taskId: task.id })
    if (result.success && result.plan) {
      setPlan(result.plan)
    } else {
      setError(result.error ?? 'Plan run failed')
    }
    setLoading(false)
  }

  useEffect(() => {
    runPlan()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function handleSave() {
    if (!task.ticket) return
    setSaving(true)
    setError(null)
    const result = await window.linear.updateDescription({ ticketUrl: task.ticket, breakdown: plan })
    setSaving(false)
    if (result.success) {
      setSaved(true)
    } else {
      setError(result.error ?? 'Failed to update Linear')
    }
  }

  function handleBackdropClick(e: React.MouseEvent) {
    if (e.target === e.currentTarget) onClose()
  }

  return (
    <div className="modal-backdrop" onClick={handleBackdropClick}>
      <div className="modal modal-wide">
        <div className="modal-header">
          <h2>Plan breakdown — <span>{task.title}</span></h2>
          <button className="modal-close" onClick={onClose}>✕</button>
        </div>
        {loading ? (
          <div className="plan-loading">Planning… a read-only agent is exploring the repo. This can take a few minutes.</div>
        ) : (
          <>
            <textarea
              className="plan-textarea"
              value={plan}
              onChange={(e) => { setPlan(e.target.value); setSaved(false) }}
              rows={18}
              spellCheck={false}
            />
            {error && <p className="plan-error">{error}</p>}
            {saved && <p className="plan-saved">Saved to the Linear ticket description.</p>}
            <div className="modal-actions">
              <button type="button" className="btn-secondary" onClick={runPlan} disabled={saving}>
                Regenerate
              </button>
              <button type="button" className="btn-secondary" onClick={onClose}>
                Close
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={handleSave}
                disabled={!isLinear || saving || !plan.trim()}
                title={isLinear ? 'Write breakdown into the Linear issue description' : 'Only Linear tickets are supported'}
              >
                {saving ? 'Saving…' : 'Save to Linear'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
