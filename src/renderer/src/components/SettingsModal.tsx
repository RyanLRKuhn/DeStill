import React, { useState, useEffect } from 'react'
import { nanoid } from 'nanoid'
import { MODEL_OPTIONS, Repo } from '../types'

interface Props {
  onClose: () => void
}

export function SettingsPage({ onClose }: Props) {
  const [jiraToken, setJiraToken] = useState('')
  const [jiraEmail, setJiraEmail] = useState('')
  const [jiraBaseUrl, setJiraBaseUrl] = useState('')
  const [githubToken, setGithubToken] = useState('')
  const [githubUsername, setGithubUsername] = useState('')
  const [githubTestStatus, setGithubTestStatus] = useState<'idle' | 'testing' | 'ok' | 'error'>('idle')
  const [githubTestError, setGithubTestError] = useState<string | null>(null)
  const [githubDebugRepos, setGithubDebugRepos] = useState('companycam/companycam-mobile, companycam/company-cam-API')
  const [githubDebugOutput, setGithubDebugOutput] = useState<string | null>(null)
  const [githubDebugging, setGithubDebugging] = useState(false)
  const [repos, setRepos] = useState<Repo[]>([])
  const [newRepoName, setNewRepoName] = useState('')
  const [newRepoPath, setNewRepoPath] = useState('')
  const [defaultModel, setDefaultModel] = useState('')
  const [apiToken, setApiToken] = useState('')
  const [saved, setSaved] = useState(false)

  const [availableProjects, setAvailableProjects] = useState<{ key: string; name: string }[]>([])
  const [jiraProjectKey, setJiraProjectKey] = useState('')
  const [availableStatuses, setAvailableStatuses] = useState<string[]>([])
  const [jiraStatusFilters, setJiraStatusFilters] = useState<string[]>([])
  const [jiraEnabled, setJiraEnabled] = useState(false)
  const [fetchingProjects, setFetchingProjects] = useState(false)
  const [fetchingStatuses, setFetchingStatuses] = useState(false)
  const [fetchError, setFetchError] = useState<string | null>(null)

  const [linearApiKey, setLinearApiKey] = useState('')
  const [linearEnabled, setLinearEnabled] = useState(false)
  const [linearStatusFilters, setLinearStatusFilters] = useState<string[]>([])
  const [availableLinearStates, setAvailableLinearStates] = useState<string[]>([])
  const [fetchingLinearStates, setFetchingLinearStates] = useState(false)
  const [linearFetchError, setLinearFetchError] = useState<string | null>(null)

  useEffect(() => {
    window.settings.get().then((s) => {
      const token = s.jiraToken ?? ''
      const email = s.jiraEmail ?? ''
      const baseUrl = s.jiraBaseUrl ?? ''
      setJiraToken(token)
      setJiraEmail(email)
      setJiraBaseUrl(baseUrl)
      setJiraStatusFilters(s.jiraStatusFilters ?? [])
      setJiraEnabled(s.jiraEnabled ?? false)
      setJiraProjectKey(s.jiraProjectKey ?? '')
      setRepos(s.repos ?? [])
      setDefaultModel(s.defaultModel ?? '')
      setApiToken(s.apiToken ?? '')
      setGithubToken(s.githubToken ?? '')
      setGithubUsername(s.githubUsername ?? '')

      const linearKey = s.linearApiKey ?? ''
      setLinearApiKey(linearKey)
      setLinearEnabled(s.linearEnabled ?? false)
      setLinearStatusFilters(s.linearStatusFilters ?? [])
      if (linearKey.trim()) {
        setFetchingLinearStates(true)
        window.linear.fetchStates({ apiKey: linearKey.trim() }).then((result) => {
          setFetchingLinearStates(false)
          if (result.error) {
            setLinearFetchError(result.error)
          } else {
            setAvailableLinearStates(result.states ?? [])
          }
        })
      }

      console.log('[settings] loaded Jira settings:', { token: !!token, email, baseUrl })
      if (token.trim() && email.trim() && baseUrl.trim()) {
        setFetchingProjects(true)
        window.jira.fetchProjects({ baseUrl: baseUrl.trim(), email: email.trim(), token: token.trim() }).then((result) => {
          setFetchingProjects(false)
          console.log('[jira] fetchProjects result:', result)
          if (result.error) {
            console.error('[jira] fetchProjects error:', result.error)
            setFetchError(result.error)
          } else {
            console.log('[jira] fetchProjects projects:', result.projects)
            const projects = result.projects ?? []
            setAvailableProjects(projects)
            const savedKey = s.jiraProjectKey ?? ''
            if (savedKey && projects.some((p) => p.key === savedKey)) {
              fetchStatusesForProject(baseUrl.trim(), email.trim(), token.trim(), savedKey)
            }
          }
        })
      }
    })
  }, [])

  function fetchStatusesForProject(baseUrl: string, email: string, token: string, projectKey: string) {
    setFetchingStatuses(true)
    setAvailableStatuses([])
    setFetchError(null)
    window.jira.fetchStatuses({ baseUrl, email, token, projectKey }).then((result) => {
      setFetchingStatuses(false)
      console.log('[jira] fetchStatuses result:', result)
      if (result.error) {
        console.error('[jira] fetchStatuses error:', result.error)
        setFetchError(result.error)
      } else {
        console.log('[jira] fetchStatuses statuses:', result.statuses)
        setAvailableStatuses(result.statuses ?? [])
      }
    })
  }

  function handleProjectChange(key: string) {
    setJiraProjectKey(key)
    setJiraStatusFilters([])
    setAvailableStatuses([])
    if (key) {
      fetchStatusesForProject(jiraBaseUrl.trim(), jiraEmail.trim(), jiraToken.trim(), key)
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    await window.settings.set({
      jiraToken: jiraToken.trim() || undefined,
      jiraEmail: jiraEmail.trim() || undefined,
      jiraBaseUrl: jiraBaseUrl.trim() || undefined,
      jiraStatusFilters,
      jiraEnabled,
      jiraProjectKey: jiraProjectKey || undefined,
      repos,
      defaultModel: defaultModel || undefined,
      apiToken: apiToken.trim() || undefined,
      githubToken: githubToken.trim() || undefined,
      githubUsername: githubUsername.trim() || undefined,
      linearApiKey: linearApiKey.trim() || undefined,
      linearEnabled,
      linearStatusFilters,
    })
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  async function handleDebugGithub() {
    if (!githubToken.trim() || !githubUsername.trim()) return
    setGithubDebugging(true)
    setGithubDebugOutput(null)
    const repoList = githubDebugRepos.split(',').map((r) => r.trim()).filter(Boolean)
    const result = await window.github.debug({ token: githubToken.trim(), username: githubUsername.trim(), repos: repoList })
    setGithubDebugOutput(result.lines.join('\n'))
    setGithubDebugging(false)
  }

  async function handleTestGithub() {
    if (!githubToken.trim() || !githubUsername.trim()) return
    setGithubTestStatus('testing')
    setGithubTestError(null)
    const result = await window.github.test({ token: githubToken.trim(), username: githubUsername.trim() })
    if (result.ok) {
      setGithubTestStatus('ok')
    } else {
      setGithubTestStatus('error')
      setGithubTestError(result.error ?? 'Unknown error')
    }
  }

  function toggleStatus(name: string) {
    setJiraStatusFilters((prev) =>
      prev.includes(name) ? prev.filter((s) => s !== name) : [...prev, name]
    )
  }

  function handleAddRepo() {
    if (!newRepoPath.trim()) return
    const repo: Repo = {
      id: nanoid(),
      name: newRepoName.trim() || newRepoPath.trim(),
      path: newRepoPath.trim()
    }
    setRepos((prev) => [...prev, repo])
    setNewRepoName('')
    setNewRepoPath('')
  }

  function handleRemoveRepo(id: string) {
    setRepos((prev) => prev.filter((r) => r.id !== id))
  }

  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <button className="settings-back-btn" onClick={onClose}>← Back</button>
        <h2>Settings</h2>
      </div>
      <div className="settings-page-content">
        <form className="settings-page-form" onSubmit={handleSubmit}>
          <div className="form-group">
            <label htmlFor="jira-token">Jira API Token</label>
            <input
              id="jira-token"
              type="password"
              value={jiraToken}
              onChange={(e) => setJiraToken(e.target.value)}
              placeholder="Paste your Atlassian API token"
              autoComplete="off"
            />
          </div>

          <div className="form-group">
            <label htmlFor="jira-email">Jira Email</label>
            <input
              id="jira-email"
              type="email"
              value={jiraEmail}
              onChange={(e) => setJiraEmail(e.target.value)}
              placeholder="you@company.com"
              autoComplete="off"
            />
          </div>

          <div className="form-group">
            <label htmlFor="jira-base-url">Jira Base URL</label>
            <input
              id="jira-base-url"
              type="url"
              value={jiraBaseUrl}
              onChange={(e) => setJiraBaseUrl(e.target.value)}
              placeholder="https://your-company.atlassian.net"
              autoComplete="off"
            />
          </div>

          <div className="settings-section">
            <h3>Agents</h3>
            <div className="form-group">
              <label htmlFor="default-model">Default model</label>
              <select id="default-model" value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)}>
                <option value="">Opus (built-in default)</option>
                {MODEL_OPTIONS.filter((m) => m.value !== 'opus').map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
                {defaultModel && !MODEL_OPTIONS.some((m) => m.value === defaultModel) && (
                  <option value={defaultModel}>{defaultModel}</option>
                )}
              </select>
              <p className="form-hint">Used for agent and plan runs unless a task sets its own model.</p>
            </div>
            <div className="form-group">
              <label htmlFor="api-token">Local API token</label>
              <div className="api-token-row">
                <input
                  id="api-token"
                  type="password"
                  value={apiToken}
                  onChange={(e) => setApiToken(e.target.value)}
                  placeholder="Not required"
                  autoComplete="off"
                />
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setApiToken(crypto.randomUUID().replace(/-/g, ''))}
                >
                  Generate
                </button>
              </div>
              <p className="form-hint">
                When set, requests to the local API on 127.0.0.1:7842 must send <code>Authorization: Bearer &lt;token&gt;</code>.
              </p>
            </div>
          </div>

          <div className="settings-section">
            <h3>GitHub</h3>
            <div className="form-group">
              <label htmlFor="github-token">GitHub Personal Access Token</label>
              <input
                id="github-token"
                type="password"
                value={githubToken}
                onChange={(e) => setGithubToken(e.target.value)}
                placeholder="ghp_..."
                autoComplete="off"
              />
            </div>
            <div className="form-group">
              <label htmlFor="github-username">GitHub Username</label>
              <input
                id="github-username"
                type="text"
                value={githubUsername}
                onChange={(e) => { setGithubUsername(e.target.value); setGithubTestStatus('idle') }}
                placeholder="your-github-username"
                autoComplete="off"
              />
            </div>
            <button
              type="button"
              className="btn-secondary"
              onClick={handleTestGithub}
              disabled={githubTestStatus === 'testing' || !githubToken.trim() || !githubUsername.trim()}
            >
              {githubTestStatus === 'testing' ? 'Testing…' : githubTestStatus === 'ok' ? 'Connected ✓' : 'Test connection'}
            </button>
            {githubTestStatus === 'error' && (
              <p className="settings-error">{githubTestError}</p>
            )}
            <div className="form-group" style={{ marginTop: '12px' }}>
              <label htmlFor="github-debug-repos">Debug: repos to check access (comma-separated, org/repo)</label>
              <input
                id="github-debug-repos"
                type="text"
                value={githubDebugRepos}
                onChange={(e) => setGithubDebugRepos(e.target.value)}
                placeholder="org/repo-one, org/repo-two"
              />
            </div>
            <button
              type="button"
              className="btn-secondary"
              onClick={handleDebugGithub}
              disabled={githubDebugging || !githubToken.trim() || !githubUsername.trim()}
            >
              {githubDebugging ? 'Running…' : 'Debug sync'}
            </button>
            {githubDebugOutput && (
              <pre style={{ marginTop: '8px', fontSize: '11px', background: '#1a1a2e', padding: '8px', borderRadius: '4px', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                {githubDebugOutput}
              </pre>
            )}
          </div>

          <div className="form-group">
            <label>Repositories</label>
            {repos.length > 0 && (
              <div className="repo-list">
                {repos.map((repo) => (
                  <div key={repo.id} className="repo-list-item">
                    <div className="repo-list-item-info">
                      <span className="repo-list-item-name">{repo.name}</span>
                      <span className="repo-list-item-path">{repo.path}</span>
                    </div>
                    <button
                      type="button"
                      className="btn-danger repo-remove-btn"
                      onClick={() => handleRemoveRepo(repo.id)}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="repo-add-form">
              <input
                type="text"
                value={newRepoName}
                onChange={(e) => setNewRepoName(e.target.value)}
                placeholder="Name (optional)"
              />
              <input
                type="text"
                value={newRepoPath}
                onChange={(e) => setNewRepoPath(e.target.value)}
                placeholder="/absolute/path/to/repo"
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddRepo() } }}
              />
              <button
                type="button"
                className="btn-secondary"
                onClick={handleAddRepo}
                disabled={!newRepoPath.trim()}
              >
                Add
              </button>
            </div>
          </div>

          <div className="settings-section">
            <h3>Jira Automation</h3>
            <label className="toggle-label">
              <input
                type="checkbox"
                checked={jiraEnabled}
                onChange={(e) => setJiraEnabled(e.target.checked)}
              />
              Enable Jira automation
            </label>
            <p className="settings-section-description">
              Select which Jira statuses should automatically create tasks.
            </p>
            {fetchError && <p className="settings-error">{fetchError}</p>}
            <div className="form-group">
              <label htmlFor="jira-project">Project</label>
              {fetchingProjects ? (
                <p className="settings-hint">Fetching projects…</p>
              ) : (
                <select
                  id="jira-project"
                  value={jiraProjectKey}
                  onChange={(e) => handleProjectChange(e.target.value)}
                  disabled={availableProjects.length === 0}
                >
                  <option value="">— select a project —</option>
                  {availableProjects.map((p) => (
                    <option key={p.key} value={p.key}>{p.name} ({p.key})</option>
                  ))}
                </select>
              )}
            </div>
            {fetchingStatuses && <p className="settings-hint">Fetching statuses…</p>}
            {!fetchingStatuses && jiraProjectKey && availableStatuses.length > 0 && (
              <div className="status-checklist">
                {availableStatuses.map((name) => (
                  <label key={name} className="status-checkbox">
                    <input
                      type="checkbox"
                      checked={jiraStatusFilters.includes(name)}
                      onChange={() => toggleStatus(name)}
                    />
                    {name}
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="settings-section">
            <h3>Linear Automation</h3>
            <div className="form-group">
              <label htmlFor="linear-api-key">Linear API Key</label>
              <input
                id="linear-api-key"
                type="password"
                value={linearApiKey}
                onChange={(e) => setLinearApiKey(e.target.value)}
                placeholder="lin_api_..."
                autoComplete="off"
              />
            </div>
            <label className="toggle-label">
              <input
                type="checkbox"
                checked={linearEnabled}
                onChange={(e) => setLinearEnabled(e.target.checked)}
              />
              Enable Linear automation
            </label>
            <p className="settings-section-description">
              Select which Linear states should automatically create tasks.
            </p>
            {linearFetchError && <p className="settings-error">{linearFetchError}</p>}
            {fetchingLinearStates && <p className="settings-hint">Fetching states…</p>}
            {!fetchingLinearStates && availableLinearStates.length > 0 && (
              <div className="status-checklist">
                {availableLinearStates.map((name) => (
                  <label key={name} className="status-checkbox">
                    <input
                      type="checkbox"
                      checked={linearStatusFilters.includes(name)}
                      onChange={() => setLinearStatusFilters((prev) =>
                        prev.includes(name) ? prev.filter((s) => s !== name) : [...prev, name]
                      )}
                    />
                    {name}
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="modal-actions">
            <button type="submit" className="btn-primary">
              {saved ? 'Saved ✓' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
