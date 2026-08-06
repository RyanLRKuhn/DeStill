import React from 'react'
import { useApp } from '../context/AppContext'
import { TaskCard } from './TaskCard'

export function CompletedDrawer() {
  const { state } = useApp()
  const completed = state.tasks.filter((t) => t.completed)

  if (completed.length === 0) {
    return (
      <div className="completed-drawer">
        <p className="completed-empty">No completed tasks yet.</p>
      </div>
    )
  }

  const byColumn = state.columns
    .map((col) => ({
      column: col,
      tasks: completed.filter((t) => t.columnId === col.id)
    }))
    .filter((g) => g.tasks.length > 0)

  const orphaned = completed.filter((t) => !state.columns.find((c) => c.id === t.columnId))
  const orphanGroups = new Map<string, typeof orphaned>()
  for (const t of orphaned) {
    const name = t.archivedColumnName ?? 'Other'
    orphanGroups.set(name, [...(orphanGroups.get(name) ?? []), t])
  }

  return (
    <div className="completed-drawer">
      <div className="completed-scroll">
        {byColumn.map(({ column, tasks }) => (
          <div key={column.id} className="completed-group">
            <h3 className="completed-group-name">{column.name}</h3>
            {tasks.map((task) => (
              <TaskCard key={task.id} task={task} />
            ))}
          </div>
        ))}
        {Array.from(orphanGroups.entries()).map(([name, tasks]) => (
          <div key={name} className="completed-group">
            <h3 className="completed-group-name">{name} <span className="completed-group-archived">(archived)</span></h3>
            {tasks.map((task) => (
              <TaskCard key={task.id} task={task} />
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}
