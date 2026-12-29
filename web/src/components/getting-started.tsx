import { Button, Checkbox } from "@mantine/core";
import { useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { JobType, Project } from "../../../src/core/types";
import { api, type ListedJob } from "../api";
import { STEP_STATE_LABEL, type GettingStartedStep, type StepState } from "../lib/getting-started";
import { AUTOMATION_DOCS_URL, LEVEL_HELP } from "../lib/automation";
import { formatUsd, isJobActive } from "../lib/model";
import { BudgetInput, ErrorNote, isBudget, Note, Tag } from "./ui";
import type { Tone } from "../theme";

/** A form that starts one paid job with a budget. Nothing starts until the owner presses its button. */
export function StartJob({
  project,
  type,
  title,
  help,
  button,
  defaultBudget,
  disabledReason,
  offerPolicyChain,
  onStarted,
}: {
  project: Project;
  type: JobType;
  title: string;
  help: string;
  button: string;
  defaultBudget: string;
  /** When set, the pass can't run yet and this explains why. */
  disabledReason?: string;
  /** The map pass: offers "Then propose tiers", ticked, with the policy pass's budget. */
  offerPolicyChain?: boolean;
  onStarted: () => void;
}) {
  const navigate = useNavigate();
  const [budget, setBudget] = useState(defaultBudget);
  const [chain, setChain] = useState(offerPolicyChain === true);
  const [policyBudget, setPolicyBudget] = useState(POLICY_PASS_DEFAULT_BUDGET);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const amount = Number(budget);
  const valid = isBudget(budget) && (!chain || isBudget(policyBudget));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid || disabledReason) return;
    setBusy(true);
    setError(undefined);
    try {
      const params = chain ? { thenPolicy: { budgetUsd: Number(policyBudget) } } : undefined;
      const job = await api.startJob(project.id, { type, budgetUsd: amount, ...(params ? { params } : {}) });
      onStarted();
      navigate(`/projects/${project.id}/jobs/${job.id}`);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  return (
    <form className="start-job" onSubmit={submit}>
      <div className="start-job-text">
        <strong>{title}</strong>
        <span className="field-hint">{help}</span>
        {disabledReason ? <span className="start-job-blocked">{disabledReason}</span> : null}
      </div>
      <BudgetInput
        value={budget}
        onChange={setBudget}
        disabled={!!disabledReason}
        title="The job stops when it reaches this amount and asks you whether to continue."
      />
      {offerPolicyChain ? (
        <div className="start-job-chain">
          <Checkbox
            label="Then propose tiers"
            checked={chain}
            onChange={(e) => setChain(e.currentTarget.checked)}
            disabled={!!disabledReason}
          />
          {chain ? (
            <BudgetInput
              label="Policy pass budget (US dollars)"
              value={policyBudget}
              onChange={setPolicyBudget}
              disabled={!!disabledReason}
            />
          ) : null}
          <span className="field-hint">{POLICY_CHAIN_HELP}</span>
        </div>
      ) : null}
      <Button type="submit" disabled={busy || !valid || !!disabledReason}>
        {busy ? "Starting…" : button}
      </Button>
      {error ? <ErrorNote error={error} /> : null}
    </form>
  );
}

/** What the map pass does, said wherever it is offered. */
export const MAP_PASS_HELP =
  "Reads the checkout and proposes the code areas and one system map entry per area, for you to review. It calls Claude and costs up to the budget.";
export const POLICY_PASS_HELP =
  "Proposes a tier for each confirmed code area, with its evidence. Each proposal waits for you; none changes the tier in effect.";
/** The policy pass's usual budget: the "Then propose tiers" field starts here. */
export const POLICY_PASS_DEFAULT_BUDGET = "5";
export const POLICY_CHAIN_HELP =
  "When the last area this map pass proposes has been decided, the policy pass starts by itself with this budget. Every tier it proposes still waits for you.";
/** The map pass's budget field starts here, on the project page and in the registration form. */
export const MAP_PASS_DEFAULT_BUDGET = "3";

/**
 * One line per map pass whose policy pass is still to start by itself, and per policy pass that
 * started by itself and still runs. Nothing when there is none.
 */
export function PolicyChainNotes({ projectId, jobs }: { projectId: string; jobs: ListedJob[] }) {
  const base = `/projects/${projectId}/jobs`;
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const lines = jobs.flatMap((job) => {
    const chain = job.chain;
    if (!chain) return [];
    const map = <Link to={`${base}/${job.id}`}>the map pass</Link>;
    if (chain.state === "pending") {
      return [
        <li key={job.id}>
          The policy pass starts by itself with a budget of {formatUsd(chain.budgetUsd)} once the last area proposed by {map} is decided.
        </li>,
      ];
    }
    if (chain.state === "due") {
      return [
        <li key={job.id}>
          The areas of {map} are decided: the policy pass starts by itself with a budget of {formatUsd(chain.budgetUsd)} when the
          project has a free slot.
        </li>,
      ];
    }
    const policyJob = chain.state === "started" && chain.policyJobId ? byId.get(chain.policyJobId) : undefined;
    if (policyJob && isJobActive(policyJob.status)) {
      return [
        <li key={job.id}>
          The policy pass has started by itself after {map}. <Link to={`${base}/${policyJob.id}`}>Follow it</Link>.
        </li>,
      ];
    }
    return [];
  });
  if (lines.length === 0) return null;
  return (
    <Note tone="info" title="Then propose tiers">
      <ul className="list">{lines}</ul>
    </Note>
  );
}

const STATE_TONE: Record<StepState, Tone> = { todo: "neutral", running: "accent", waiting: "warn", done: "ok" };

/**
 * The Getting started list: one row per step with its state and the next action. Paid steps are
 * `StartJob` forms; every other action is a link. It starts nothing by itself.
 */
export function GettingStarted({
  project,
  areaCount,
  steps,
  activeJobs,
  blockerOf,
  onStarted,
  onHide,
}: {
  project: Project;
  /** Confirmed code areas: the policy pass needs at least one. */
  areaCount: number;
  steps: GettingStartedStep[];
  activeJobs: ListedJob[];
  /** What stops a project-wide job of this type from starting now, if anything. */
  blockerOf: (type: JobType) => ListedJob | undefined;
  onStarted: () => void;
  onHide: () => Promise<void>;
}) {
  const [hiding, setHiding] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const base = `/projects/${project.id}`;
  const runningJob = (type: JobType) => activeJobs.find((job) => job.type === type);
  const follow = (type: JobType) => {
    const job = runningJob(type);
    return job ? <Link to={`${base}/jobs/${job.id}`}>Follow it</Link> : null;
  };
  const busyReason = (type: JobType, what: string) => {
    const blocker = blockerOf(type);
    if (!blocker) return undefined;
    return blocker.type === type ? `A ${what} is already running.` : "Another job is running for this project; wait for it to finish.";
  };

  const row = (step: GettingStartedStep): { title: string; body: ReactNode } => {
    const todo = step.state === "todo";
    switch (step.key) {
      case "map":
        return {
          title: "Map the project",
          body: step.nothingToMap ? (
            <p className="muted">
              Nothing to map yet: the checkout holds only files such as a README, a licence and git's own files. Run the map
              pass under <Link to={`${base}?tab=relearn`}>Relearn and jobs</Link> once there is code.
            </p>
          ) : step.state === "running" ? (
            <p className="muted">The map pass is running. {follow("relearn-map")}</p>
          ) : todo && !project.repo.path ? (
            <p className="muted">
              The map pass needs a local checkout. <Link to={`${base}/edit`}>Edit the project</Link> to add one.
            </p>
          ) : todo ? (
            <StartJob
              project={project}
              type="relearn-map"
              title="Map pass"
              help={MAP_PASS_HELP}
              button="Start the map pass"
              defaultBudget={MAP_PASS_DEFAULT_BUDGET}
              disabledReason={busyReason("relearn-map", "map pass")}
              onStarted={onStarted}
            />
          ) : (
            <p className="muted">The map pass has proposed the code areas.</p>
          ),
        };
      case "review-areas":
        return {
          title: "Review the proposed code areas",
          body:
            step.state === "waiting" ? (
              <p>
                <Link to={`${base}/queue?kind=area`}>
                  Review {step.count} proposed {step.count === 1 ? "area" : "areas"}
                </Link>{" "}
                <span className="muted">An accepted area starts at tier 0.</span>
              </p>
            ) : (
              <p className="muted">
                {todo
                  ? "The areas the map pass proposes wait for you in the review queue."
                  : areaCount === 0
                    ? "Nothing to review until there is code to map."
                    : "Code areas are confirmed."}
              </p>
            ),
        };
      case "propose-tiers":
        return {
          title: "Propose tiers",
          body:
            step.state === "running" ? (
              <p className="muted">The policy pass is running. {follow("relearn-policy")}</p>
            ) : todo ? (
              <StartJob
                project={project}
                type="relearn-policy"
                title="Policy pass"
                help={POLICY_PASS_HELP}
                button="Run policy pass"
                defaultBudget="2"
                disabledReason={
                  areaCount === 0 ? "Available once there are confirmed code areas." : busyReason("relearn-policy", "policy pass")
                }
                onStarted={onStarted}
              />
            ) : (
              <p className="muted">Tiers are proposed for the confirmed areas.</p>
            ),
        };
      case "review-tiers":
        return {
          title: "Review the proposed tiers",
          body:
            step.state === "waiting" ? (
              <p>
                <Link to={`${base}/queue?kind=tier`}>
                  Review {step.count} proposed {step.count === 1 ? "tier" : "tiers"}
                </Link>
              </p>
            ) : (
              <p className="muted">
                {todo ? (
                  <>
                    Accept the policy pass's proposals, or set the tiers by hand under{" "}
                    <Link to={`${base}/edit?tab=agents#area-tiers`}>Code area tiers</Link> in Edit project.
                  </>
                ) : (
                  "Every confirmed area has a tier you accepted or set."
                )}
              </p>
            ),
        };
      case "act":
        return {
          title: "Let agents work",
          body: (
            <p className="muted">
              {todo ? (
                <>
                  The project is observe-only, so agents never write to it.{" "}
                  <Link to={`${base}/edit?tab=agents`}>Turn on act mode</Link>, and consider{" "}
                  <Link to={`${base}/edit?tab=build#sandbox`}>the sandbox for build agents</Link>.
                </>
              ) : (
                <>
                  Act mode is on. <Link to={`${base}/edit?tab=build#sandbox`}>Sandbox for build agents</Link>.
                </>
              )}{" "}
              Builds are tested by <a href="#step-checks">the check commands in the next step</a>.
            </p>
          ),
        };
      case "checks":
        return {
          title: "Add check commands (optional)",
          body: (
            <p className="muted">
              {todo ? (
                <>
                  Check commands, such as the tests, are what test a change before it reaches you. Without them, changes
                  in tier 1 areas wait for you. <Link to={`${base}/edit?tab=build`}>Add setup and check commands</Link>, or
                  skip this if the project relies on CI only.
                </>
              ) : (
                <>
                  Check commands are set. <Link to={`${base}/edit?tab=build`}>Build and sandbox</Link>
                </>
              )}
            </p>
          ),
        };
      case "issues":
        return {
          title: "Read issues",
          body: (
            <p className="muted">
              {step.state === "running" ? (
                <>Reading GitHub issues now. {follow("intake")}</>
              ) : todo ? (
                <>
                  Press Check GitHub on the Work tab, or{" "}
                  <Link to={`${base}/edit#schedule`}>turn the schedule on in Edit project</Link>.
                </>
              ) : (
                "Issues are read, or checked on a schedule."
              )}
            </p>
          ),
        };
      case "automation":
        return {
          title: "Choose what runs by itself",
          body: step.notYet ? (
            <p className="muted">
              Not reachable yet: the automatic steps have no effect until act mode is on and every confirmed code area has a
              tier you accepted or set.
            </p>
          ) : (
            <>
              {todo ? (
                <>
                  <p className="muted">
                    Every step still waits for your click. The next level is <strong>Assisted</strong>.{" "}
                    {LEVEL_HELP.Assisted.runs} Each job it starts spends from the budget set for that switch.
                  </p>
                  <p className="muted">
                    Once a few changes have gone through, move to <strong>Hands-off for tier 1</strong>.{" "}
                    {LEVEL_HELP["Hands-off for tier 1"].runs}
                  </p>
                </>
              ) : (
                <p className="muted">Some steps run by themselves.</p>
              )}
              <p className="muted">
                Choose under <Link to={`${base}/edit?tab=agents`}>Automatic steps</Link> in Edit project.{" "}
                <a href={AUTOMATION_DOCS_URL} target="_blank" rel="noreferrer">
                  What each switch does
                </a>
              </p>
            </>
          ),
        };
    }
  };

  async function hide() {
    setHiding(true);
    setError(undefined);
    try {
      await onHide();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setHiding(false);
    }
  }

  return (
    <section className="getting-started" aria-labelledby="getting-started-title">
      <div className="section-head">
        <h2 id="getting-started-title">Getting started</h2>
        <Button variant="subtle" size="compact-sm" onClick={() => void hide()} disabled={hiding}>
          {hiding ? "Hiding…" : "Hide this list"}
        </Button>
      </div>
      <p className="section-lead">
        The steps from a new project to agents at work. Each paid step starts only when you press its button. You can
        bring the list back under Edit project.
      </p>
      {error ? <ErrorNote error={error} /> : null}
      <ol className="getting-started-steps">
        {steps.map((step) => {
          const { title, body } = row(step);
          return (
            <li key={step.key} id={`step-${step.key}`} className={`getting-started-step state-${step.state}`}>
              <div className="getting-started-head">
                <strong>{title}</strong>{" "}
                <Tag tone={step.notYet ? "neutral" : STATE_TONE[step.state]}>
                  {step.nothingToMap ? "Nothing to map" : step.notYet ? "Not yet" : STEP_STATE_LABEL[step.state]}
                </Tag>
              </div>
              {body}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/**
 * The lines that say what a missing map or missing tiers cost: with no confirmed code area, every
 * change is tier 3; with areas still at their starting tier 0, agents cannot change their files.
 */
export function MapCostNotes({ project, areaCount, startingCount }: { project: Project; areaCount: number; startingCount: number }) {
  const base = `/projects/${project.id}`;
  if (areaCount === 0) return <NoAreaNote />;
  if (startingCount === 0) return null;
  return (
    <Note tone="warn">
      {startingCount === 1 ? "1 code area is" : `${startingCount} code areas are`} still at the starting tier 0 of an
      accepted area: agents cannot change the files in {startingCount === 1 ? "it" : "them"}. Next, run the policy pass to
      propose tiers, or set them by hand under <Link to={`${base}/edit?tab=agents#area-tiers`}>Code area tiers</Link> in
      Edit project.{" "}
      <Button component={Link} to={`${base}?tab=relearn`} size="compact-sm" variant="default">
        Go to the policy pass
      </Button>
    </Note>
  );
}

/** Said on the project page, and on a change or spec, while a project has no confirmed code area. */
export function NoAreaNote({ about }: { about?: "change" | "spec" }) {
  return (
    <Note tone="info">
      {about === "spec"
        ? "This project has no confirmed code area yet, so the change built from this spec will be treated as tier 3 and wait for the owner, until the project is mapped."
        : about === "change"
          ? "This project has no confirmed code area yet, so every change, this one included, is treated as tier 3 and waits for the owner until the project is mapped."
          : "This project has no confirmed code area yet, so every change is treated as tier 3 and waits for you until the project is mapped."}
    </Note>
  );
}
