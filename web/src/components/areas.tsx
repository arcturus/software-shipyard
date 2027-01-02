import { Box, Button, Checkbox, Fieldset, Group, Modal, Select, Table, Textarea, TextInput, VisuallyHidden } from "@mantine/core";
import { useState, type FormEvent } from "react";
import type { AreaChange, AreaPreview, CodeArea, Policy, Project, Tier } from "../../../src/core/types";
import { api } from "../api";
import { ErrorNote, Note, TIER_TONE, Tag } from "./ui";

const TIERS: Tier[] = [0, 1, 2, 3];
const TIER_LABEL: Record<Tier, string> = {
  0: "0 (observe only)",
  1: "1 (merges once the review passes)",
  2: "2 (a human decides)",
  3: "3 (only the owner decides)",
};

type Mode = { kind: "create" } | { kind: "edit" | "split" | "delete"; area: CodeArea };

const ACTION_LABEL: Record<Mode["kind"], string> = { create: "New code area", edit: "Edit", split: "Split", delete: "Delete" };

/** One path or glob per line; empty lines are dropped. */
function parsePaths(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * The "Code areas" tab of Edit project: the areas with their tiers and paths, and forms to create,
 * edit, split and delete one, in a dialog over the page. Each change is previewed first; when any file's tier would change,
 * Save waits for the confirm tick. Saves on its own, not with the page's form.
 */
export function CodeAreasSection({ project, policy, onChanged }: { project: Project; policy: Policy; onChanged: () => void }) {
  const [areas, setAreas] = useState(policy.codeAreas);
  const [mode, setMode] = useState<Mode | undefined>(undefined);
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [pathsText, setPathsText] = useState("");
  const [tier, setTier] = useState<Tier>(3);
  const [moved, setMoved] = useState<string[]>([]);
  const [preview, setPreview] = useState<{ key: string; result: AreaPreview } | undefined>(undefined);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [message, setMessage] = useState<string | undefined>(undefined);

  const nameOf = (areaId: string | null) => (areaId === null ? "No area" : (areas.find((area) => area.id === areaId)?.name ?? areaId));

  function open(next: Mode | undefined) {
    setMode(next);
    const area = next && next.kind !== "create" ? next.area : undefined;
    setId("");
    setName(next?.kind === "edit" ? area!.name : "");
    setDescription(next?.kind === "edit" ? area!.description : "");
    setPathsText(next?.kind === "edit" ? area!.paths.join("\n") : "");
    setTier(next?.kind === "split" || next?.kind === "edit" ? area!.tierInEffect : 3);
    setMoved([]);
    setPreview(undefined);
    setConfirm(false);
    setError(undefined);
    setMessage(undefined);
  }

  const paths = parsePaths(pathsText);
  const change: AreaChange | undefined = !mode
    ? undefined
    : mode.kind === "create"
      ? id && name.trim() && paths.length > 0
        ? { action: "create", id, name: name.trim(), description, paths, tier }
        : undefined
      : mode.kind === "edit"
        ? name.trim() && paths.length > 0
          ? { action: "edit", id: mode.area.id, name: name.trim(), description, paths }
          : undefined
        : mode.kind === "split"
          ? id && name.trim() && moved.length > 0
            ? {
                action: "split",
                fromAreaId: mode.area.id,
                id,
                name: name.trim(),
                description,
                paths: moved,
                // Sent only when changed: an unchanged tier records no tier item.
                ...(tier !== mode.area.tierInEffect ? { tier } : {}),
              }
            : undefined
          : { action: "delete", id: mode.area.id };
  // An edit's tier is saved apart, through setAreaTier, so it is not in the change: the key carries it.
  const tierEdit = mode?.kind === "edit" && tier !== mode.area.tierInEffect ? { from: mode.area.tierInEffect, to: tier } : undefined;
  const key = JSON.stringify([change ?? null, tierEdit ?? null]);
  const current = preview?.key === key ? preview.result : undefined;
  // Without a checkout the files cannot be listed, so any change may move a tier: confirm it too.
  // The preview does not count a tier-only edit, so the tier change needs the tick on its own.
  const needsTick = !!current && (current.tierChanges > 0 || !!current.reason || !!tierEdit);
  const canSave = !!change && !!current && (!needsTick || confirm) && !busy;

  async function runPreview() {
    if (!change) return;
    setBusy(true);
    setError(undefined);
    setConfirm(false);
    try {
      setPreview({ key, result: await api.previewAreaChange(project.id, change) });
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!change || !canSave) return;
    setBusy(true);
    setError(undefined);
    try {
      const saved =
        change.action === "create"
          ? await api.createArea(project.id, { id: change.id, name: change.name, description: change.description, paths: change.paths, tier: change.tier ?? 0 })
          : change.action === "edit"
            ? await api.editArea(project.id, change.id, { name: change.name, description: change.description, paths: change.paths })
            : change.action === "split"
              ? await api.splitArea(project.id, change.fromAreaId, { id: change.id, name: change.name, description: change.description, paths: change.paths, tier: change.tier })
              : await api.deleteArea(project.id, change.id);
      // Show the saved edit even if the tier call below fails: the two calls are not atomic.
      setAreas(saved.codeAreas);
      // Recorded as a tier item the owner proposed and accepted, as on the Agents tab.
      if (tierEdit) setAreas((await api.setAreaTier(project.id, change.id, { to: tierEdit.to })).codeAreas);
      open(undefined);
      setMessage("Saved. The change is in the activity log.");
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="form" aria-label="Code areas">
      <Fieldset legend="Code areas" className="code-areas">
        <p className="field-hint">
          Each code area lists paths or globs of the repository and has a tier: who accepts a change there after the
          agent review. A file in no area is governed as tier 3. When several areas match a file, the most specific
          pattern wins; the same path listed in two areas is refused. An area's id never changes: specs and memory
          refer to it. Agents can only propose these changes; they wait for you in the review queue.
        </p>
        <div className="table-wrap">
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Area</Table.Th>
                <Table.Th className="area-tier">Tier</Table.Th>
                <Table.Th>Paths</Table.Th>
                <Table.Th>
                  <VisuallyHidden>Actions</VisuallyHidden>
                </Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {areas.map((area) => (
                <Table.Tr key={area.id}>
                  <Table.Td>
                    <strong>{area.name}</strong> <code>{area.id}</code>
                    {area.description ? <div className="muted">{area.description}</div> : null}
                  </Table.Td>
                  <Table.Td className="area-tier">
                    <Tag tone={TIER_TONE[area.tierInEffect]}>Tier {area.tierInEffect}</Tag>
                  </Table.Td>
                  <Table.Td>
                    <ul className="plain-list mono area-paths">
                      {area.paths.map((entry) => (
                        <li key={entry}>{entry}</li>
                      ))}
                    </ul>
                  </Table.Td>
                  <Table.Td>
                    <Group gap="xs" wrap="nowrap">
                      {(["edit", "split", "delete"] as const).map((kind) => (
                        <Button
                          key={kind}
                          size="xs"
                          variant="default"
                          aria-label={`${ACTION_LABEL[kind]} ${area.name}`}
                          disabled={kind === "split" && area.paths.length < 2}
                          onClick={() => open({ kind, area })}
                        >
                          {ACTION_LABEL[kind]}
                        </Button>
                      ))}
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
              <Table.Tr>
                <Table.Td>
                  <strong>No area</strong>
                  <div className="muted">Files no area lists.</div>
                </Table.Td>
                <Table.Td className="area-tier">
                  <Tag tone={TIER_TONE[3]}>Tier 3</Tag>
                </Table.Td>
                <Table.Td colSpan={2}>
                  <span className="muted">Governed as tier 3: only the owner decides.</span>
                </Table.Td>
              </Table.Tr>
            </Table.Tbody>
          </Table>
        </div>
        <div className="form-actions">
          <Button variant="default" onClick={() => open({ kind: "create" })}>
            New code area
          </Button>
        </div>
        {message ? <Note tone="ok">{message}</Note> : null}
      </Fieldset>

      <Modal
        opened={!!mode}
        onClose={() => open(undefined)}
        title={!mode ? undefined : mode.kind === "create" ? "New code area" : `${ACTION_LABEL[mode.kind]} ${mode.area.name}`}
        size="lg"
      >
        {mode ? (
          <form onSubmit={(event) => void save(event)} noValidate>
            {mode.kind === "delete" ? (
              <p>
                Its paths fall to no area, so its files are governed as tier 3 until another area lists them.
              </p>
            ) : null}
            {mode.kind === "split" ? (
              <>
                <p className="field-hint">
                  The ticked paths move to a new area, which starts at the tier chosen below: by default tier{" "}
                  {mode.area.tierInEffect}, the tier of {mode.area.name}, which keeps its own tier. At least one path stays.
                </p>
                {mode.area.paths.map((entry) => (
                  <Checkbox
                    key={entry}
                    label={<code>{entry}</code>}
                    checked={moved.includes(entry)}
                    onChange={(e) => setMoved(e.currentTarget.checked ? [...moved, entry] : moved.filter((other) => other !== entry))}
                    mb="xs"
                  />
                ))}
              </>
            ) : null}
            {mode.kind === "create" || mode.kind === "split" ? (
              <TextInput
                label="Id"
                description="Lowercase letters, digits and dashes. It cannot be changed later."
                classNames={{ input: "mono" }}
                value={id}
                onChange={(e) => setId(e.target.value.trim())}
              />
            ) : null}
            {mode.kind === "edit" ? (
              <TextInput label="Id" description="An area's id cannot be changed." classNames={{ input: "mono" }} value={mode.area.id} readOnly disabled />
            ) : null}
            {mode.kind !== "delete" ? (
              <>
                <TextInput label="Name" value={name} onChange={(e) => setName(e.target.value)} />
                <Textarea label="Description" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
              </>
            ) : null}
            {mode.kind === "create" || mode.kind === "edit" ? (
              <Textarea
                label="Paths"
                description="One path or glob per line, relative to the repository root."
                rows={Math.max(3, paths.length + 1)}
                spellCheck={false}
                classNames={{ input: "mono" }}
                value={pathsText}
                onChange={(e) => setPathsText(e.target.value)}
              />
            ) : null}
            {mode.kind === "create" || mode.kind === "split" || mode.kind === "edit" ? (
              <Select
                label="Tier"
                description={mode.kind === "edit" ? "The tier in effect for this area." : "The tier the area starts at."}
                value={String(tier)}
                onChange={(value) => setTier(Number(value) as Tier)}
                data={TIERS.map((t) => ({ value: String(t), label: TIER_LABEL[t] }))}
                allowDeselect={false}
              />
            ) : null}

            {current ? <PreviewTable preview={current} nameOf={nameOf} /> : null}
            {needsTick ? (
              <Note tone="warn" role="alert">
                <p>
                  <strong>
                    {tierEdit ? `Every file in this area moves from tier ${tierEdit.from} to tier ${tierEdit.to}. ` : null}
                    {current!.reason
                      ? "Without a checkout the files cannot be listed, so this change may move files to another tier."
                      : current!.looser > 0
                        ? `${current!.looser} file${current!.looser === 1 ? "" : "s"} would be governed by a lower tier: agents get more freedom there.`
                        : current!.tierChanges > 0
                          ? `${current!.tierChanges} file${current!.tierChanges === 1 ? "" : "s"} would change tier.`
                          : null}
                  </strong>
                </p>
                <p>The new tiers take effect as soon as you save, for the next builds.</p>
                <Checkbox
                  checked={confirm}
                  onChange={(e) => setConfirm(e.currentTarget.checked)}
                  label={<>I understand, and I want these tiers to take effect for {project.name}.</>}
                  my="sm"
                />
              </Note>
            ) : null}
            {error ? <ErrorNote error={error} /> : null}
            <div className="form-actions">
              <Button variant="default" disabled={!change || busy} onClick={() => void runPreview()}>
                Preview
              </Button>
              <Button type="submit" disabled={!canSave}>
                {busy ? "Saving…" : "Save"}
              </Button>
              <Button variant="subtle" onClick={() => open(undefined)}>
                Cancel
              </Button>
            </div>
            {!current && change ? <p className="field-hint">Preview the change to see which files it moves before saving.</p> : null}
          </form>
        ) : null}
      </Modal>
    </section>
  );
}

function PreviewTable({ preview, nameOf }: { preview: AreaPreview; nameOf: (areaId: string | null) => string }) {
  if (preview.reason) return <Note tone="info">{preview.reason}</Note>;
  if (preview.total === 0) return <Note tone="info">No file changes area or tier.</Note>;
  return (
    <Box mt="md" role="region" aria-label="Preview">
      <p>
        <strong>
          {preview.total} file{preview.total === 1 ? "" : "s"} change area or tier; {preview.tierChanges} change tier
          {preview.looser > 0 ? `, ${preview.looser} to a lower tier` : ""}.
        </strong>
        {preview.files.length < preview.total ? ` The first ${preview.files.length} are listed.` : ""}
      </p>
      <div className="table-wrap">
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>File</Table.Th>
              <Table.Th>From</Table.Th>
              <Table.Th>To</Table.Th>
              <Table.Th>Tier</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {preview.files.map((file) => (
              <Table.Tr key={file.path}>
                <Table.Td className="mono">{file.path}</Table.Td>
                <Table.Td>
                  {nameOf(file.from.areaId)} (tier {file.from.tier})
                </Table.Td>
                <Table.Td>
                  {nameOf(file.to.areaId)} (tier {file.to.tier})
                </Table.Td>
                <Table.Td>
                  {file.direction === "looser" ? (
                    <Tag tone="warn">Looser</Tag>
                  ) : file.direction === "tighter" ? (
                    <Tag tone="accent">Tighter</Tag>
                  ) : (
                    <span className="muted">Same</span>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </div>
    </Box>
  );
}
