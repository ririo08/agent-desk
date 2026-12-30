import {
  DEFAULT_AGENT_DESK_MEMORY,
  type AgentDeskMemoryAction,
  type AgentDeskMemoryRecord,
  type AgentDeskMemorySettings,
} from "@t3tools/contracts/agentDeskMemory";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, T } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsSection, SettingsRow } from "./settingsLayout";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function AgentDeskMemorySection({
  environmentId,
  settings: saved,
  projectId,
  canEditSettings,
  canManage,
}: {
  environmentId: EnvironmentId;
  settings: AgentDeskMemorySettings | undefined;
  projectId: string | undefined;
  canEditSettings: boolean;
  canManage: boolean;
}) {
  const gt = useGT();
  const allowed = useAtomValue(serverEnvironment.agentDeskMemory.permissionAtom(environmentId));
  const canOperate = canManage && allowed;
  const settings = saved ?? DEFAULT_AGENT_DESK_MEMORY;
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const manage = useAtomCommand(serverEnvironment.agentDeskMemory, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<"untested" | "ready" | "error">("untested");
  const [records, setRecords] = useState<readonly AgentDeskMemoryRecord[] | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<number | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  const scope =
    projectId === undefined ? { kind: "global" as const } : { kind: "project" as const, projectId };
  const save = async (patch: Partial<AgentDeskMemorySettings>) => {
    setBusy(true);
    try {
      const result = await update({
        environmentId,
        input: { patch: { agentDeskMemory: { ...settings, ...patch } } },
      });
      if (result._tag !== "Success") setStatus("error");
    } finally {
      setBusy(false);
    }
  };
  const run = async (input: AgentDeskMemoryAction) => {
    setBusy(true);
    try {
      const result = await manage({ environmentId, input });
      if (result._tag !== "Success") {
        setStatus("error");
        return false;
      }
      setRecords(
        result.value.records.filter(
          (row) => projectId === undefined || row.projectId === projectId,
        ),
      );
      setStatus("ready");
      return true;
    } finally {
      setBusy(false);
    }
  };
  const disabled = !canEditSettings || busy;
  return (
    <SettingsSection
      id="agent-desk-memory"
      title={gt`Memory`}
      description={gt`Shared memory for local agents. CPersona stores notes in a local SQLite database on this environment. Off by default.`}
    >
      <SettingsRow
        title={gt`Enable memory`}
        description={gt`Recall notes in new and existing conversations. Disabling memory preserves saved notes.`}
        control={
          <Switch
            aria-label={gt`Enable memory`}
            checked={settings.enabled}
            disabled={disabled}
            onCheckedChange={(enabled) => void save({ enabled })}
          />
        }
      />
      <SettingsRow
        title={gt`Automatic recall`}
        control={
          <Switch
            aria-label={gt`Automatic recall`}
            checked={settings.autoRecall}
            disabled={disabled || !settings.enabled}
            onCheckedChange={(autoRecall) => void save({ autoRecall })}
          />
        }
      />
      <SettingsRow
        title={gt`Automatic storage`}
        description={gt`Save explicit durable statements such as “Remember: …” and “Decision: …” after successful turns. Never save the entire conversation.`}
        control={
          <Switch
            aria-label={gt`Automatic storage`}
            checked={settings.autoStore}
            disabled={disabled || !settings.enabled}
            onCheckedChange={(autoStore) => void save({ autoStore })}
          />
        }
      />
      <SettingsRow
        title={gt`Share global notes across projects`}
        control={
          <Switch
            aria-label={gt`Share global notes across projects`}
            checked={settings.shareGlobal}
            disabled={disabled || !settings.enabled}
            onCheckedChange={(shareGlobal) => void save({ shareGlobal })}
          />
        }
      />
      <SettingsRow
        title={gt`Local embeddings (BGE-M3)`}
        description={gt`Optional: use a CEmbedding server already running on 127.0.0.1:8401. Otherwise search using local text only.`}
        control={
          <Switch
            aria-label={gt`Local embeddings`}
            checked={settings.embedding === "local"}
            disabled={disabled}
            onCheckedChange={(checked) => void save({ embedding: checked ? "local" : "none" })}
          />
        }
      />
      <SettingsRow
        title={gt`CPersona setup`}
        description={gt`Requires uvx on the server PATH. Setup downloads the pinned CPersona version; ordinary recall works offline.`}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!canOperate || busy}
            onClick={() => void run({ action: "setup" })}
          >
            <T>Install / test</T>
          </Button>
        }
      />
      <SettingsRow
        title={gt`Manage memories`}
        description={
          status === "error"
            ? gt`Memory unavailable. Check uvx and local embedding setup.`
            : status === "ready"
              ? gt`Local memory is available.`
              : gt`Not checked yet.`
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!canOperate || busy}
            onClick={() =>
              void run({ action: "list", ...(projectId === undefined ? {} : { scope }) })
            }
          >
            <T>Load notes</T>
          </Button>
        }
      />
      {records !== null && canOperate && (
        <div className="space-y-3 p-3">
          <label className="block text-xs font-medium" htmlFor="memory-note">
            {editing !== null
              ? gt`Edit note`
              : projectId === undefined
                ? gt`New global note (shared across projects)`
                : gt`New project note`}
          </label>
          <textarea
            id="memory-note"
            className="min-h-20 w-full rounded-md border bg-background p-2 text-sm"
            value={draft}
            maxLength={4000}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={busy || !draft.trim()}
              onClick={() =>
                void (async () => {
                  const ok = await run(
                    editing === null
                      ? { action: "add", scope, content: draft.trim() }
                      : { action: "edit", id: editing, content: draft.trim() },
                  );
                  if (ok) {
                    setDraft("");
                    setEditing(null);
                  }
                })()
              }
            >
              <T>Save note</T>
            </Button>
            {editing !== null && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setDraft("");
                  setEditing(null);
                }}
              >
                <T>Cancel</T>
              </Button>
            )}
          </div>
          {records.length === 0 && (
            <p className="text-xs text-muted-foreground">
              <T>No saved notes.</T>
            </p>
          )}
          {records.map((row) => (
            <div key={row.id} className="space-y-2 rounded-md border p-2">
              <p className="break-words text-xs text-muted-foreground">
                {row.channel === "global" ? gt`Global` : `${row.projectId} · ${row.channel}`}
              </p>
              <p className="whitespace-pre-wrap break-words text-sm">{row.content}</p>
              <div className="flex gap-2">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || row.locked}
                  onClick={() => {
                    setEditing(row.id);
                    setDraft(row.content);
                  }}
                >
                  <T>Edit</T>
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || row.locked}
                  onClick={() => setDeleting(row.id)}
                >
                  <T>Delete</T>
                </Button>
                {deleting === row.id && (
                  <>
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={busy}
                      onClick={() =>
                        void run({ action: "delete", id: row.id }).then(() => setDeleting(null))
                      }
                    >
                      <T>Confirm delete</T>
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setDeleting(null)}>
                      <T>Cancel</T>
                    </Button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </SettingsSection>
  );
}
