import { useEffect, useState } from "react";
import type {
  BuildSettingsPayload,
  BuildSettingsValues,
  DecideInput,
  Permission,
  QueueItem,
} from "../../../src/core/types";
import { api } from "../api";
import { acceptEffect } from "../lib/model";
import { ErrorNote, KindBadge, StatusBadge, TierBadge } from "./ui";

/** Mirrors the contract's OFFICIAL_IMAGE_PREFIX. */
const OFFICIAL_IMAGE_PREFIX = "docker.io/library/";
/** How often a `verifying` item is read again while the shipyard pulls its image. */
const POLL_MS = 2000;

export function isBuildSettingsPayload(payload: QueueItem["payload"]): payload is BuildSettingsPayload {
  const p = payload as Partial<BuildSettingsPayload> | undefined;
  return !!p && typeof p.proposed === "object" && p.proposed !== null && typeof p.current === "object" && p.current !== null;
}

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

const sameValues = (a: BuildSettingsValues, b: BuildSettingsValues) =>
  a.image === b.image && a.setup.join("\n") === b.setup.join("\n") && a.checks.join("\n") === b.checks.join("\n");

function Commands({ commands }: { commands: string[] }) {
  if (commands.length === 0) return <span className="muted">None</span>;
  return (
    <ul>
      {commands.map((command, index) => (
        <li key={index}>
          <code>{command}</code>
        </li>
      ))}
    </ul>
  );
}

/**
 * A `build-settings` item: the proposed image, setup and checks beside the current ones, with the
 * evidence for each. Only the owner decides it. While the shipyard pulls an edited or unverified
 * image the item stays pending as `verifying`, and this view reads it again until that ends.
 */
export function BuildSettingsReview({
  item,
  permission,
  onDecided,
  onStale,
}: {
  item: QueueItem;
  permission: Permission;
  onDecided: (item: QueueItem) => Promise<void>;
  onStale: () => void;
}) {
  const payload = isBuildSettingsPayload(item.payload) ? item.payload : undefined;
  const [image, setImage] = useState(payload?.proposed.image ?? "");
  const [setup, setSetup] = useState((payload?.proposed.setup ?? []).join("\n"));
  const [checks, setChecks] = useState((payload?.proposed.checks ?? []).join("\n"));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<DecideInput["decision"] | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);

  const pending = item.status === "pending";
  const verification = payload?.verification;
  const verifying = pending && verification?.state === "verifying";

  useEffect(() => {
    if (!verifying) return;
    let stopped = false;
    const timer = setInterval(() => {
      void api.getQueueItem(item.projectId, item.id).then(
        ({ item: latest }) => {
          if (stopped) return;
          const state = isBuildSettingsPayload(latest.payload) ? latest.payload.verification?.state : undefined;
          if (latest.status !== "pending") {
            stopped = true;
            clearInterval(timer);
            void onDecided(latest);
          } else if (state !== "verifying") {
            stopped = true;
            clearInterval(timer);
            onStale();
          }
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // onDecided and onStale are new on every render; the poll depends only on the item.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verifying, item.projectId, item.id]);

  if (!payload) return <ErrorNote error={new Error("This build settings item has no proposal to show.")} />;

  const canDecide = pending && permission.allowed && !verifying;
  const values: BuildSettingsValues = { image: image.trim(), setup: lines(setup), checks: lines(checks) };
  const changed = !sameValues(values, payload.proposed);
  const unofficial = values.image !== "" && !values.image.startsWith(OFFICIAL_IMAGE_PREFIX);
  const imageVerified = values.image === payload.proposed.image && verification?.state === "verified";
  const imageInvalid = values.image !== "" && (!/^[^\s-]\S*$/.test(values.image) || values.image.includes("@"));

  async function decide(decision: DecideInput["decision"]) {
    if (!payload) return;
    setBusy(decision);
    setError(undefined);
    const input: DecideInput = { decision };
    if (note.trim()) input.note = note.trim();
    if (decision === "accept" && changed) input.editedPayload = { ...payload, proposed: values };
    try {
      const decided = await api.decide(item.projectId, item.id, input);
      // An image still to be pulled leaves the item pending, as `verifying`: show that and wait.
      if (decided.status === "pending") onStale();
      else await onDecided(decided);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      onStale();
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <article className="item">
      <div className="item-badges">
        <KindBadge kind={item.kind} />
        <StatusBadge status={item.status} />
        <TierBadge tier={item.tier} context="review" />
      </div>
      <h2>{item.title}</h2>
      <p className="field-hint">{acceptEffect(item.kind)}</p>

      {pending && verification?.state === "verifying" ? (
        <div className="note note-info" role="status">
          <p>
            Verifying <code>{verification.values.image}</code>: the shipyard is pulling it. This item is accepted when the pull
            succeeds; otherwise it stays here with the reason.
          </p>
        </div>
      ) : null}
      {verification?.state === "unverified" && values.image === payload.proposed.image ? (
        <div className="note note-warn" role="alert">
          <p>
            <strong>This image could not be verified.</strong> {verification.reason} It cannot be accepted as it is: Accept pulls it
            again and accepts only if that succeeds. Change the image, or clear it to accept the commands without a sandbox image.
          </p>
        </div>
      ) : null}
      {unofficial ? (
        <p className="note note-warn">
          <code>{values.image}</code> is not one of Docker&apos;s official images (outside <code>{OFFICIAL_IMAGE_PREFIX}</code>).
        </p>
      ) : null}
      {imageVerified && verification?.state === "verified" ? (
        <p className="field-hint">
          Verified: pulled as <code>{verification.digest}</code>. Accepting pins the sandbox to this digest.
        </p>
      ) : null}

      <table className="build-settings-compare">
        <thead>
          <tr>
            <th scope="col"></th>
            <th scope="col">Current</th>
            <th scope="col">Proposed</th>
            <th scope="col">Evidence</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Image</th>
            <td>{payload.current.image ? <code>{payload.current.image}</code> : <span className="muted">None</span>}</td>
            <td>
              {canDecide ? (
                <input
                  aria-label="Proposed image"
                  value={image}
                  onChange={(e) => setImage(e.target.value)}
                  placeholder="None: leave the sandbox as it is"
                  spellCheck={false}
                />
              ) : payload.proposed.image ? (
                <code>{payload.proposed.image}</code>
              ) : (
                <span className="muted">None: the sandbox stays as it is</span>
              )}
              {imageInvalid ? <span className="field-error">Not an image name the shipyard can pin.</span> : null}
            </td>
            <td>{payload.evidence.image ?? <span className="muted">None given</span>}</td>
          </tr>
          <tr>
            <th scope="row">Setup</th>
            <td>
              <Commands commands={payload.current.setup} />
            </td>
            <td>
              {canDecide ? (
                <textarea aria-label="Proposed setup commands, one per line" rows={3} value={setup} onChange={(e) => setSetup(e.target.value)} spellCheck={false} />
              ) : (
                <Commands commands={payload.proposed.setup} />
              )}
            </td>
            <td>{payload.evidence.setup ?? <span className="muted">None given</span>}</td>
          </tr>
          <tr>
            <th scope="row">Checks</th>
            <td>
              <Commands commands={payload.current.checks} />
            </td>
            <td>
              {canDecide ? (
                <textarea aria-label="Proposed check commands, one per line" rows={3} value={checks} onChange={(e) => setChecks(e.target.value)} spellCheck={false} />
              ) : (
                <Commands commands={payload.proposed.checks} />
              )}
            </td>
            <td>{payload.evidence.checks ?? <span className="muted">None given</span>}</td>
          </tr>
        </tbody>
      </table>

      {canDecide ? (
        <div className="decision">
          <label className="field-control">
            <span className="field-label">Note (optional)</span>
            <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          {error ? <ErrorNote error={error} /> : null}
          <div className="decision-buttons">
            <button type="button" className="button primary" disabled={busy !== undefined || imageInvalid} onClick={() => void decide("accept")}>
              {busy === "accept"
                ? "Accepting…"
                : values.image && !imageVerified
                  ? "Verify the image and accept"
                  : changed
                    ? "Accept with edits"
                    : "Accept"}
            </button>
            <button type="button" className="button danger" disabled={busy !== undefined} onClick={() => void decide("reject")}>
              {busy === "reject" ? "Rejecting…" : "Reject"}
            </button>
          </div>
        </div>
      ) : pending && !verifying ? (
        <p className="muted">{permission.reason}</p>
      ) : null}
      {verifying && permission.allowed ? (
        <div className="decision-buttons">
          <button type="button" className="button danger" disabled={busy !== undefined} onClick={() => void decide("reject")}>
            {busy === "reject" ? "Rejecting…" : "Reject"}
          </button>
        </div>
      ) : null}
    </article>
  );
}
