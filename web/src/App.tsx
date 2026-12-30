import {
  AppShell,
  Badge,
  Burger,
  Button,
  Center,
  Group,
  NavLink,
  Paper,
  PasswordInput,
  Stack,
  Switch,
  Text,
  Title,
  useComputedColorScheme,
  useMantineColorScheme,
} from "@mantine/core";
import { useDisclosure, useMediaQuery } from "@mantine/hooks";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  Link,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useMatch,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { UNAUTHORIZED_EVENT, api, clearToken, getToken, setToken } from "./api";
import { ProjectChat } from "./components/chat";
import { SetupBanner } from "./components/setup";
import { Empty, ErrorNote, Loading, PageHeader } from "./components/ui";
import { isJobActive } from "./lib/model";
import { checkActivity, notificationPermission, notifyQueue, requestNotificationPermission } from "./lib/notify";
import { useAsync } from "./lib/useAsync";
import { ActivityPage } from "./pages/ActivityPage";
import { GuideItemPage } from "./pages/GuideItemPage";
import { GuidesPage } from "./pages/GuidesPage";
import { JobPage } from "./pages/JobPage";
import { JobsPage } from "./pages/JobsPage";
import { MemoryEntryPage } from "./pages/MemoryEntryPage";
import { MemoryPage } from "./pages/MemoryPage";
import { ProjectNewPage } from "./pages/ProjectNewPage";
import { ProjectPage } from "./pages/ProjectPage";
import { ProjectsPage } from "./pages/ProjectsPage";
import { ProjectEditPage } from "./pages/ProjectEditPage";
import { QueuePage } from "./pages/QueuePage";
import { ShipyardSettingsPage } from "./pages/ShipyardSettingsPage";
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
    <div className="page">
      <Empty title="Page not found">
        <p>
          <Link to="/">Go to the projects</Link>
        </p>
      </Empty>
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
        <Route path="/settings" element={<ShipyardSettingsPage />} />
        <Route path="/setup" element={<Navigate to="/settings?tab=setup" replace />} />
        {/* Paths from before the app was split by project. */}
        <Route path="/queue" element={<OldPathRedirect page="queue" />} />
        <Route path="/queue/:projectId/:itemId" element={<OldPathRedirect page="queue" />} />
        <Route path="/work" element={<OldPathRedirect page="work" />} />
        <Route path="/jobs/:jobId" element={<OldJobRedirect />} />
        <Route path="*" element={notFound} />
      </Route>
      {/* Project level: everything here is one project's. */}
      <Route path="/projects/:projectId" element={<Shell sidebar={<ProjectSidebar onSignOut={onSignOut} />} aside={<ProjectChatMount />} />}>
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
        <Route path="jobs" element={<JobsPage />} />
        <Route path="jobs/:jobId" element={<JobPage />} />
        <Route path="*" element={notFound} />
      </Route>
    </Routes>
  );
}

/** The project's chat, mounted with the project layout so it outlives the project's pages; a new one per project. */
function ProjectChatMount() {
  const { projectId = "" } = useParams();
  return <ProjectChat key={projectId} projectId={projectId} />;
}

function Shell({ sidebar, aside }: { sidebar: ReactNode; aside?: ReactNode }) {
  const [opened, { toggle, close }] = useDisclosure(false);
  // Below the sidebar's breakpoint it folds away behind a menu button, and closes when a link is followed.
  const narrow = useMediaQuery("(max-width: 48em)") ?? false;
  const { pathname } = useLocation();
  useEffect(close, [pathname, close]);
  return (
    <AppShell
      header={{ height: 52, collapsed: !narrow }}
      navbar={{ width: 240, breakpoint: "sm", collapsed: { mobile: !opened } }}
      padding={0}
    >
      <a className="skip-link" href="#main">
        Skip to the content
      </a>
      <AppShell.Header px="md" hiddenFrom="sm">
        <Group h="100%" gap="sm">
          <Burger opened={opened} onClick={toggle} size="sm" aria-label={opened ? "Close the menu" : "Open the menu"} />
          <Brand />
        </Group>
      </AppShell.Header>
      {sidebar}
      <AppShell.Main className="main" id="main" tabIndex={-1}>
        <SetupBanner />
        <Outlet />
      </AppShell.Main>
      {aside}
    </AppShell>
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
    <Badge component="span" variant={quiet ? "light" : "filled"} color={quiet ? "neutral" : "accent"} radius="xl" aria-label={`${value} ${label}`}>
      {value}
    </Badge>
  ) : null;
}

function Brand() {
  return (
    <Group gap={10} className="brand" wrap="nowrap">
      <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
        <rect width="24" height="24" rx="6" fill="currentColor" />
        <path className="brand-mark-cut" d="M5 14h14l-2.4 4.5H7.4zM11 5.5v7H6.5zM12.5 7.5l4.5 5h-4.5z" />
      </svg>
      Shipyard
    </Group>
  );
}

/** A sidebar link, marked current while its page (or a page under it, unless `end`) is open. */
function SideLink({
  to,
  end,
  label,
  left,
  right,
}: {
  to: string;
  end?: boolean;
  label: ReactNode;
  left?: ReactNode;
  right?: ReactNode;
}) {
  const active = useMatch({ path: to, end: !!end }) !== null;
  return (
    <NavLink
      component={Link}
      to={to}
      label={label}
      active={active}
      aria-current={active ? "page" : undefined}
      leftSection={left}
      rightSection={right}
      variant="light"
    />
  );
}

function GearIcon() {
  return (
    <svg className="side-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10.3 3.6a1.7 1.7 0 0 1 3.4 0 1.7 1.7 0 0 0 2.6 1.1 1.7 1.7 0 0 1 2.4 2.4 1.7 1.7 0 0 0 1.1 2.6 1.7 1.7 0 0 1 0 3.4 1.7 1.7 0 0 0-1.1 2.6 1.7 1.7 0 0 1-2.4 2.4 1.7 1.7 0 0 0-2.6 1.1 1.7 1.7 0 0 1-3.4 0 1.7 1.7 0 0 0-2.6-1.1 1.7 1.7 0 0 1-2.4-2.4 1.7 1.7 0 0 0-1.1-2.6 1.7 1.7 0 0 1 0-3.4 1.7 1.7 0 0 0 1.1-2.6 1.7 1.7 0 0 1 2.4-2.4 1.7 1.7 0 0 0 2.6-1.1z" />
      <circle cx="12" cy="12" r="3" fill="none" />
    </svg>
  );
}

/** Flips light and dark. Until it is used the app follows the OS; after, the choice is kept in this browser. */
function ColorSchemeSwitch() {
  const { setColorScheme } = useMantineColorScheme();
  const scheme = useComputedColorScheme("light");
  return (
    <Switch
      size="sm"
      label="Dark theme"
      checked={scheme === "dark"}
      onChange={(e) => setColorScheme(e.currentTarget.checked ? "dark" : "light")}
    />
  );
}

function SidebarFrame({ label, onSignOut, children }: { label: string; onSignOut: () => void; children: ReactNode }) {
  const [permission, setPermission] = useState(notificationPermission);
  return (
    <AppShell.Navbar p="sm" component="nav" aria-label={label} className="sidebar">
      <AppShell.Section visibleFrom="sm" pb="md" px={6}>
        <Brand />
      </AppShell.Section>
      <AppShell.Section grow>{children}</AppShell.Section>
      <AppShell.Section className="sidebar-foot">
        <SideLink to="/settings" label="Settings" left={<GearIcon />} />
        <Stack mt="xs" gap={6} align="flex-start">
          <ColorSchemeSwitch />
          {permission === "default" ? (
            <Button
              variant="subtle"
              size="compact-sm"
              onClick={() => void requestNotificationPermission().then(setPermission)}
            >
              Turn on notifications
            </Button>
          ) : null}
          <Text size="sm" c="dimmed">
            Signed in as owner
          </Text>
          <Button variant="subtle" size="compact-sm" onClick={onSignOut}>
            Forget token
          </Button>
        </Stack>
      </AppShell.Section>
    </AppShell.Navbar>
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
      <SideLink to="/" end label="Projects" />
      <SideLink to="/guides" label="Guides" right={<CountBadge value={guides} label="waiting" />} />
      <SideLink to="/activity" label="Activity" />
    </SidebarFrame>
  );
}

function ProjectSidebar({ onSignOut }: { onSignOut: () => void }) {
  const { projectId = "" } = useParams();
  const [name, setName] = useState<string | undefined>(undefined);
  const [pending, setPending] = useState<number | undefined>(undefined);
  const [work, setWork] = useState<number | undefined>(undefined);
  const [running, setRunning] = useState<number | undefined>(undefined);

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
    api
      .listJobs(projectId)
      .then((jobs) => setRunning(jobs.filter((j) => isJobActive(j.status)).length))
      .catch(() => undefined);
  }, [projectId]);
  useEffect(() => {
    setName(undefined);
    setPending(undefined);
    setWork(undefined);
    setRunning(undefined);
  }, [projectId]);
  useSidebarRefresh(refresh);

  const base = `/projects/${projectId}`;
  return (
    <SidebarFrame label="Project" onSignOut={onSignOut}>
      <NavLink component={Link} to="/" label="All projects" leftSection="←" className="sidebar-back" />
      <Title order={2} size="h5" className="sidebar-project">
        {name ?? projectId}
      </Title>
      <SideLink to={base} end label="Overview" />
      <SideLink to={`${base}/queue`} label="Review queue" right={<CountBadge value={pending} label="pending" />} />
      <SideLink to={`${base}/work`} label="Work" right={<CountBadge value={work} label="open" quiet />} />
      <SideLink to={`${base}/jobs`} label="Jobs" right={<CountBadge value={running} label="queued or running" quiet />} />
      <SideLink to={`${base}/memory`} label="Memory" />
      <SideLink to={`${base}/activity`} label="Activity" />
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
    <Center className="gate" mih="100vh" p="md">
      <Paper component="form" onSubmit={submit} withBorder radius="lg" p="xl" w="100%" maw={420}>
        <Stack gap="sm">
          <Title order={1} size="h2">
            Shipyard
          </Title>
          <Text>
            {hadToken
              ? "The stored owner token was not accepted. Enter the current one to continue."
              : "Enter the owner token to continue."}
          </Text>
          <Text size="sm" c="dimmed">
            The server prints a link containing the token when it starts. You can open that link, or paste the token
            here. It is kept in this browser only.
          </Text>
          <PasswordInput
            label="Owner token"
            value={value}
            onChange={(e) => setValue(e.currentTarget.value)}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            error={error}
          />
          <Button type="submit" disabled={busy || !value.trim()}>
            {busy ? "Checking…" : "Continue"}
          </Button>
        </Stack>
      </Paper>
    </Center>
  );
}
