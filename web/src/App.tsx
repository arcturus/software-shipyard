import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  NavLink,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { UNAUTHORIZED_EVENT, api, clearToken, getToken, setToken } from "./api";
import { ErrorNote, Loading, PageHeader } from "./components/ui";
import { checkActivity, notificationPermission, notifyQueue, requestNotificationPermission } from "./lib/notify";
import { useAsync } from "./lib/useAsync";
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

  const onSignOut = () => {
    clearToken();
    setAuthorised(false);
  };
  const notFound = (
    <div className="empty">
      <h2>Page not found</h2>
      <p>
        <NavLink to="/">Go to the projects</NavLink>
      </p>
    </div>
  );

  return (
    <Routes>
      {/* Yard level: what spans every project. */}
      <Route element={<Shell sidebar={<YardSidebar onSignOut={onSignOut} />} />}>
        <Route path="/" element={<ProjectsPage />} />
        <Route path="/projects" element={<Navigate to="/" replace />} />
        <Route path="/projects/new" element={<ProjectNewPage />} />
        <Route path="/activity" element={<OldPathRedirect page="activity" />} />
        <Route path="/guides" element={<GuidesPage />} />
        <Route path="/guides/items/:itemId" element={<GuideItemPage />} />
        {/* Paths from before the app was split by project. */}
        <Route path="/queue" element={<OldPathRedirect page="queue" />} />
        <Route path="/queue/:projectId/:itemId" element={<OldPathRedirect page="queue" />} />
        <Route path="/work" element={<OldPathRedirect page="work" />} />
        <Route path="/jobs/:jobId" element={<OldJobRedirect />} />
        <Route path="*" element={notFound} />
      </Route>
      {/* Project level: everything here is one project's. */}
      <Route path="/projects/:projectId" element={<Shell sidebar={<ProjectSidebar onSignOut={onSignOut} />} />}>
        <Route index element={<ProjectPage />} />
        <Route path="edit" element={<ProjectEditPage />} />
        <Route path="queue" element={<QueuePage />} />
        <Route path="queue/:itemId" element={<QueuePage />} />
        <Route path="work" element={<WorkPage />} />
        <Route path="work/new" element={<WorkNewPage />} />
        <Route path="work/:workItemId" element={<WorkItemPage />} />
        <Route path="memory" element={<MemoryPage />} />
        <Route path="memory/:kind/:entryId" element={<MemoryEntryPage />} />
        <Route path="activity" element={<ActivityPage />} />
        <Route path="jobs/:jobId" element={<JobPage />} />
        <Route path="*" element={notFound} />
      </Route>
    </Routes>
  );
}

function Shell({ sidebar }: { sidebar: ReactNode }) {
  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to the content
      </a>
      {sidebar}
      <main className="main" id="main" tabIndex={-1}>
        <Outlet />
      </main>
    </div>
  );
}

/**
 * Sends an old cross-project path to its project's page: `/queue?project=x`, `/queue/x/item`,
 * `/work?project=x` and `/activity?project=x`. Without a project, `/activity` is the yard's
 * activity and the others go to the projects home.
 */
function OldPathRedirect({ page }: { page: "queue" | "work" | "activity" }) {
  const { projectId: pathProject, itemId } = useParams();
  const [search] = useSearchParams();
  const projectId = pathProject ?? search.get("project");
  if (!projectId) return page === "activity" ? <ActivityPage /> : <Navigate to="/" replace />;
  const rest = new URLSearchParams(search);
  rest.delete("project");
  const text = rest.toString();
  return <Navigate to={`/projects/${projectId}/${page}${itemId ? `/${itemId}` : ""}${text ? `?${text}` : ""}`} replace />;
}

/** `/jobs/:jobId` from before the split: the job's project is read from the job. */
function OldJobRedirect() {
  const { jobId = "" } = useParams();
  const job = useAsync(() => api.getJob(jobId), [jobId]);
  if (job.data) return <Navigate to={`/projects/${job.data.job.projectId}/jobs/${jobId}`} replace />;
  return (
    <div className="page narrow">
      {job.error ? (
        <>
          <PageHeader title="Job" />
          <ErrorNote error={job.error} onRetry={() => void job.reload()} />
        </>
      ) : (
        <Loading what="Finding the job" />
      )}
    </div>
  );
}

/** Notifications watch every project, whichever sidebar is shown. */
function checkNotifications() {
  api
    .listQueue({ status: "pending" })
    .then(notifyQueue)
    .catch(() => undefined);
  checkActivity();
}

/** Refreshes on navigation, when a decision is made, and once a minute. */
function useSidebarRefresh(sidebarRefresh: () => void) {
  const location = useLocation();
  const refresh = useCallback(() => {
    sidebarRefresh();
    checkNotifications();
  }, [sidebarRefresh]);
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
}

function CountBadge({ value, label, quiet }: { value: number | undefined; label: string; quiet?: boolean }) {
  return value !== undefined && value > 0 ? (
    <span className={quiet ? "count quiet" : "count"} aria-label={`${value} ${label}`}>
      {value}
    </span>
  ) : null;
}

function SidebarFrame({ label, onSignOut, children }: { label: string; onSignOut: () => void; children: ReactNode }) {
  const [permission, setPermission] = useState(notificationPermission);
  return (
    <nav className="sidebar" aria-label={label}>
      <div className="brand">
        <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="currentColor" />
          <path className="brand-mark-cut" d="M5 14h14l-2.4 4.5H7.4zM11 5.5v7H6.5zM12.5 7.5l4.5 5h-4.5z" />
        </svg>
        Shipyard
      </div>
      {children}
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

function YardSidebar({ onSignOut }: { onSignOut: () => void }) {
  const [guides, setGuides] = useState<number | undefined>(undefined);

  const refresh = useCallback(() => {
    // Guide items are the yard's, not a project's: they wait on the Guides page.
    api
      .listGuideItems({ status: "pending" })
      .then((items) => setGuides(items.length))
      .catch(() => undefined);
  }, []);
  useSidebarRefresh(refresh);

  return (
    <SidebarFrame label="Main" onSignOut={onSignOut}>
      <ul>
        <li>
          <NavLink to="/" end>
            Projects
          </NavLink>
        </li>
        <li>
          <NavLink to="/guides">
            Guides
            <CountBadge value={guides} label="waiting" />
          </NavLink>
        </li>
        <li>
          <NavLink to="/activity">Activity</NavLink>
        </li>
      </ul>
    </SidebarFrame>
  );
}

function ProjectSidebar({ onSignOut }: { onSignOut: () => void }) {
  const { projectId = "" } = useParams();
  const [name, setName] = useState<string | undefined>(undefined);
  const [pending, setPending] = useState<number | undefined>(undefined);
  const [work, setWork] = useState<number | undefined>(undefined);

  // Counts are this project's alone.
  const refresh = useCallback(() => {
    api
      .listQueue({ status: "pending", projectId })
      .then((items) => setPending(items.filter((i) => i.projectId === projectId).length))
      .catch(() => undefined);
    api
      .getProject(projectId)
      .then((detail) => {
        setName(detail.project.name);
        setWork(detail.counts.work);
      })
      .catch(() => undefined);
  }, [projectId]);
  useEffect(() => {
    setName(undefined);
    setPending(undefined);
    setWork(undefined);
  }, [projectId]);
  useSidebarRefresh(refresh);

  const base = `/projects/${projectId}`;
  return (
    <SidebarFrame label="Project" onSignOut={onSignOut}>
      <p className="sidebar-back">
        <NavLink to="/" end>
          ← All projects
        </NavLink>
      </p>
      <h2 className="sidebar-project">{name ?? projectId}</h2>
      <ul>
        <li>
          <NavLink to={base} end>
            Overview
          </NavLink>
        </li>
        <li>
          <NavLink to={`${base}/queue`}>
            Review queue
            <CountBadge value={pending} label="pending" />
          </NavLink>
        </li>
        <li>
          <NavLink to={`${base}/work`}>
            Work
            <CountBadge value={work} label="open" quiet />
          </NavLink>
        </li>
        <li>
          <NavLink to={`${base}/memory`}>Memory</NavLink>
        </li>
        <li>
          <NavLink to={`${base}/activity`}>Activity</NavLink>
        </li>
      </ul>
    </SidebarFrame>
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
