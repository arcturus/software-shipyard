import { useCallback, useEffect, useState, type FormEvent } from "react";
import { NavLink, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { UNAUTHORIZED_EVENT, api, clearToken, getToken, setToken } from "./api";
import { checkActivity, notificationPermission, notifyQueue, requestNotificationPermission } from "./lib/notify";
import { ActivityPage } from "./pages/ActivityPage";
import { GuideItemPage } from "./pages/GuideItemPage";
import { GuidesPage } from "./pages/GuidesPage";
import { JobPage } from "./pages/JobPage";
import { MemoryEntryPage } from "./pages/MemoryEntryPage";
import { MemoryPage } from "./pages/MemoryPage";
import { ProjectNewPage } from "./pages/ProjectNewPage";
import { ProjectPage } from "./pages/ProjectPage";
import { ProjectsPage } from "./pages/ProjectsPage";
import { ProjectEditPage } from "./pages/ProjectEditPage";
import { QueuePage } from "./pages/QueuePage";
import { WorkItemPage } from "./pages/WorkItemPage";
import { WorkNewPage } from "./pages/WorkNewPage";
import { WorkPage } from "./pages/WorkPage";

export const PENDING_CHANGED_EVENT = "shipyard:pending-changed";

export function App() {
  const [authorised, setAuthorised] = useState(() => getToken() !== null);

  useEffect(() => {
    const onUnauthorised = () => setAuthorised(false);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorised);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorised);
  }, []);

  if (!authorised) return <TokenGate onReady={() => setAuthorised(true)} />;

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to the content
      </a>
      <Sidebar
        onSignOut={() => {
          clearToken();
          setAuthorised(false);
        }}
      />
      <main className="main" id="main" tabIndex={-1}>
        <Routes>
          <Route path="/" element={<Navigate to="/queue" replace />} />
          <Route path="/queue" element={<QueuePage />} />
          <Route path="/queue/:projectId/:itemId" element={<QueuePage />} />
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/new" element={<ProjectNewPage />} />
          <Route path="/projects/:projectId" element={<ProjectPage />} />
          <Route path="/projects/:projectId/edit" element={<ProjectEditPage />} />
          <Route path="/work" element={<WorkPage />} />
          <Route path="/projects/:projectId/work/new" element={<WorkNewPage />} />
          <Route path="/projects/:projectId/work/:workItemId" element={<WorkItemPage />} />
          <Route path="/projects/:projectId/memory" element={<MemoryPage />} />
          <Route path="/projects/:projectId/memory/:kind/:entryId" element={<MemoryEntryPage />} />
          <Route path="/jobs/:jobId" element={<JobPage />} />
          <Route path="/activity" element={<ActivityPage />} />
          <Route path="/guides" element={<GuidesPage />} />
          <Route path="/guides/items/:itemId" element={<GuideItemPage />} />
          <Route
            path="*"
            element={
              <div className="empty">
                <h2>Page not found</h2>
                <p>
                  <NavLink to="/queue">Go to the review queue</NavLink>
                </p>
              </div>
            }
          />
        </Routes>
      </main>
    </div>
  );
}

function Sidebar({ onSignOut }: { onSignOut: () => void }) {
  const [pending, setPending] = useState<number | undefined>(undefined);
  const [work, setWork] = useState<number | undefined>(undefined);
  const [guides, setGuides] = useState<number | undefined>(undefined);
  const [permission, setPermission] = useState(notificationPermission);
  const location = useLocation();

  const refresh = useCallback(() => {
    api
      .listQueue({ status: "pending" })
      .then((items) => {
        setPending(items.length);
        notifyQueue(items);
      })
      .catch(() => undefined);
    checkActivity();
    // Guide items are the yard's, not a project's: they wait on the Guides page.
    api
      .listGuideItems({ status: "pending" })
      .then((items) => setGuides(items.length))
      .catch(() => undefined);
    // Open work items across projects, from the counts the project list carries.
    api
      .listProjectsWithCounts()
      .then((list) => {
        const known = list.filter((p) => p.counts?.work !== undefined);
        setWork(known.length > 0 ? known.reduce((sum, p) => sum + (p.counts?.work ?? 0), 0) : undefined);
      })
      .catch(() => undefined);
  }, []);

  // Refresh on navigation, when a decision is made, and once a minute.
  useEffect(() => {
    refresh();
  }, [refresh, location.pathname]);
  useEffect(() => {
    window.addEventListener(PENDING_CHANGED_EVENT, refresh);
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      window.removeEventListener(PENDING_CHANGED_EVENT, refresh);
      window.clearInterval(timer);
    };
  }, [refresh]);

  return (
    <nav className="sidebar" aria-label="Main">
      <div className="brand">
        <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="currentColor" />
          <path className="brand-mark-cut" d="M5 14h14l-2.4 4.5H7.4zM11 5.5v7H6.5zM12.5 7.5l4.5 5h-4.5z" />
        </svg>
        Shipyard
      </div>
      <ul>
        <li>
          <NavLink to="/queue">
            Review queue
            {pending !== undefined && pending > 0 ? (
              <span className="count" aria-label={`${pending} pending`}>
                {pending}
              </span>
            ) : null}
          </NavLink>
        </li>
        <li>
          <NavLink to="/work">
            Work
            {work !== undefined && work > 0 ? (
              <span className="count quiet" aria-label={`${work} open`}>
                {work}
              </span>
            ) : null}
          </NavLink>
        </li>
        <li>
          <NavLink to="/projects">Projects</NavLink>
        </li>
        <li>
          <NavLink to="/guides">
            Guides
            {guides !== undefined && guides > 0 ? (
              <span className="count" aria-label={`${guides} waiting`}>
                {guides}
              </span>
            ) : null}
          </NavLink>
        </li>
        <li>
          <NavLink to="/activity">Activity</NavLink>
        </li>
      </ul>
      <div className="sidebar-foot">
        {permission === "default" ? (
          <button
            type="button"
            className="link-button"
            onClick={() => void requestNotificationPermission().then(setPermission)}
          >
            Turn on notifications
          </button>
        ) : null}
        <span className="muted">Signed in as owner</span>
        <button type="button" className="link-button" onClick={onSignOut}>
          Forget token
        </button>
      </div>
    </nav>
  );
}

function TokenGate({ onReady }: { onReady: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const hadToken = getToken() !== null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!value.trim()) return;
    setBusy(true);
    setError(undefined);
    setToken(value);
    try {
      await api.me();
      onReady();
    } catch (e) {
      clearToken();
      setError(e instanceof Error ? e.message : "That token was not accepted.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gate">
      <form className="gate-card" onSubmit={submit}>
        <h1>Shipyard</h1>
        <p>
          {hadToken
            ? "The stored owner token was not accepted. Enter the current one to continue."
            : "Enter the owner token to continue."}
        </p>
        <p className="muted">
          The server prints a link containing the token when it starts. You can open that link, or paste the
          token here. It is kept in this browser only.
        </p>
        <label className="field">
          <span className="field-label">Owner token</span>
          <input
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            autoFocus
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        {error ? (
          <p className="field-error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" className="button primary" disabled={busy || !value.trim()}>
          {busy ? "Checking…" : "Continue"}
        </button>
      </form>
    </div>
  );
}
