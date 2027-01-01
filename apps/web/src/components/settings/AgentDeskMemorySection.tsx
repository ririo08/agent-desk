import {
  DEFAULT_AGENT_DESK_MEMORY,
  type AgentDeskMemoryAction,
  type AgentDeskEmbeddingStatus,
  type AgentDeskMemoryRecord,
  type AgentDeskMemorySettings,
} from "@t3tools/contracts/agentDeskMemory";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, T } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef, useState } from "react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Switch } from "../ui/switch";
import { SettingsSection, SettingsRow } from "./settingsLayout";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function AgentDeskMemorySection({
  environmentId,
  settings: saved,
  projectId,
  canEditSettings,
  canEditProjectMemory,
  canManage,
}: {
  environmentId: EnvironmentId;
  settings: AgentDeskMemorySettings | undefined;
  projectId: string | undefined;
  canEditSettings: boolean;
  canEditProjectMemory: boolean;
  canManage: boolean;
}) {
  const gt = useGT();
  const allowed = useAtomValue(serverEnvironment.agentDeskMemory.permissionAtom(environmentId));
  const canOperate = canManage && allowed;
  const settings = saved ?? DEFAULT_AGENT_DESK_MEMORY;
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const manage = useAtomCommand(serverEnvironment.agentDeskMemory, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [activeAction, setActiveAction] = useState<AgentDeskMemoryAction["action"] | null>(null);
  const runEpoch = useRef(0);
  const [status, setStatus] = useState<"untested" | "ready" | "error" | "degraded">("untested");
  const [embeddingState, setEmbeddingState] = useState<AgentDeskEmbeddingStatus | null>(null);
  const [extractionStatus, setExtractionStatus] = useState<"untested" | "ready" | "unavailable">(
    "untested",
  );
  const environmentSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const generators = environmentSettings?.textGenerators ?? {};
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const agents = (providersByEnvironment.get(environmentId) ?? []).filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      provider.status !== "error" &&
      provider.auth.status !== "unauthenticated" &&
      isProviderAvailable(provider) &&
      isProviderTextGenerationCapable(provider) &&
      provider.models.some((model) => model.supportsTextGeneration !== false),
  );
  const [extractorId, setExtractorId] = useState<string>(
    saved?.extractor == null
      ? ""
      : ("kind" in saved.extractor ? "agent:" : "api:") + saved.extractor.instanceId,
  );
  const [extractorModel, setExtractorModel] = useState(saved?.extractor?.model ?? "");
  const candidateGenerator = extractorId.startsWith("api:")
    ? generators[ProviderInstanceId.make(extractorId.slice(4))]
    : undefined;
  const candidateAgent = extractorId.startsWith("agent:")
    ? agents.find((agent) => agent.instanceId === extractorId.slice(6))
    : undefined;
  const agentModels =
    candidateAgent?.models.filter((model) => model.supportsTextGeneration !== false) ?? [];
  const selectedAgentModel = agentModels.find((model) => model.slug === extractorModel);
  const enabledGenerators = Object.entries(generators).filter(([, config]) => config.enabled);
  const selectedProviderLabel = candidateAgent
    ? (candidateAgent.displayName ?? candidateAgent.driver)
    : candidateGenerator?.enabled
      ? (candidateGenerator.label ?? candidateGenerator.baseUrl)
      : null;
  const [confirmDownload, setConfirmDownload] = useState(false);
  const [search, setSearch] = useState("");
  const [indexRepair, setIndexRepair] = useState<{ repaired: number; remaining: number } | null>(
    null,
  );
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
    } catch {
      setStatus("error");
    }
    setBusy(false);
  };
  const run = async (input: AgentDeskMemoryAction) => {
    const epoch = ++runEpoch.current;
    setBusy(true);
    setActiveAction(input.action);
    if (input.action === "rebuild") setIndexRepair(null);
    const finish = () => {
      if (epoch === runEpoch.current) {
        setActiveAction(null);
        setBusy(false);
      }
    };
    try {
      const result = await manage({ environmentId, input });
      if (epoch !== runEpoch.current) return false;
      if (result._tag !== "Success") {
        setStatus("error");
        finish();
        return false;
      }
      if (!["status", "embeddingSetup", "embeddingStart", "embeddingStop"].includes(input.action)) {
        setRecords(
          result.value.records.filter(
            (row) => projectId === undefined || row.projectId === projectId,
          ),
        );
      }
      if (result.value.embedding !== undefined) setEmbeddingState(result.value.embedding);
      if (result.value.indexRepair !== undefined) setIndexRepair(result.value.indexRepair);
      if (result.value.extractionStatus !== undefined)
        setExtractionStatus(result.value.extractionStatus);
      if (result.value.memoryStatus !== undefined) {
        setStatus(
          result.value.memoryStatus === "unavailable" ? "error" : result.value.memoryStatus,
        );
      } else setStatus("ready");
      finish();
      return true;
    } catch {
      if (epoch === runEpoch.current) setStatus("error");
      finish();
      return false;
    }
  };
  // Status polling does not start an engine or replace loaded notes. Keep Stop usable during setup.
  const pollEmbedding =
    activeAction === "embeddingSetup" ||
    activeAction === "embeddingStart" ||
    activeAction === "rebuild";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the mounted settings panel in sync with the running server-side operation via polling; abort requests and clear the timer on unmount.
  useEffect(() => {
    if (!canOperate) return;
    const controller = new AbortController();
    const refresh = async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.agentDeskMemory,
        { environmentId, input: { action: "status" } },
        { reportFailure: false, signal: controller.signal },
      );
      if (!controller.signal.aborted && result._tag === "Success") {
        if (result.value.embedding !== undefined) setEmbeddingState(result.value.embedding);
        if (result.value.extractionStatus !== undefined)
          setExtractionStatus(result.value.extractionStatus);
        if (result.value.memoryStatus !== undefined)
          setStatus(
            result.value.memoryStatus === "unavailable" ? "error" : result.value.memoryStatus,
          );
      }
    };
    const timer = pollEmbedding ? setInterval(() => void refresh(), 1500) : undefined;
    void refresh();
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [environmentId, pollEmbedding, canOperate]);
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
        description={gt`Save explicit durable statements and, when configured below, concise extracted notes after successful turns. Full conversations are not stored.`}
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
      {projectId !== undefined && (
        <SettingsRow
          title={gt`Pause memory for this project`}
          description={gt`Prevent both recall and automatic storage in the selected project without deleting notes.`}
          control={
            <Switch
              aria-label={gt`Pause memory for this project`}
              checked={settings.excludedProjects?.includes(projectId) === true}
              disabled={!canEditProjectMemory || busy}
              onCheckedChange={(paused) =>
                void save({
                  excludedProjects: paused
                    ? [...new Set([...(settings.excludedProjects ?? []), projectId])]
                    : (settings.excludedProjects ?? []).filter((id) => id !== projectId),
                })
              }
            />
          }
        />
      )}
      <SettingsRow
        title={gt`AI-assisted note extraction`}
        description={gt`Optional. Uses the selected coding agent or text generator for one additional request after a completed turn. Only bounded messages are sent, and normal provider usage limits or costs apply. No automatic provider fallback.`}
        control={
          <span className="text-xs text-muted-foreground">
            {settings.extractor
              ? extractionStatus === "unavailable"
                ? gt`Model unavailable`
                : extractionStatus === "ready"
                  ? gt`Extraction ready`
                  : gt`Configured`
              : gt`Off`}
          </span>
        }
      />
      {projectId === undefined && (
        <div className="space-y-2 px-3 pb-3">
          <label
            className="block text-xs font-medium"
            htmlFor="memory-extractor"
          >{gt`Extraction provider`}</label>
          <Select
            value={selectedProviderLabel === null ? null : extractorId}
            disabled={disabled || !settings.autoStore}
            onValueChange={(value) => {
              const id = value ?? "";
              setExtractorId(id);
              const selection = environmentSettings?.textGenerationModelSelection;
              const agent = agents.find((candidate) => id === "agent:" + candidate.instanceId);
              const models =
                agent?.models.filter((model) => model.supportsTextGeneration !== false) ?? [];
              setExtractorModel(
                agent
                  ? (models.find((model) => model.isDefault)?.slug ?? models[0]?.slug ?? "")
                  : selection && id === "api:" + selection.instanceId
                    ? selection.model
                    : "",
              );
            }}
          >
            <SelectTrigger
              id="memory-extractor"
              aria-label={gt`Extraction provider`}
              className="min-w-0"
            >
              <SelectValue>{selectedProviderLabel ?? gt`Choose a model provider`}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              <SelectItem value="">{gt`Choose a model provider`}</SelectItem>
              {agents.length > 0 && (
                <SelectGroup>
                  <SelectGroupLabel>{gt`Coding agents`}</SelectGroupLabel>
                  {agents.map((agent) => (
                    <SelectItem key={agent.instanceId} value={"agent:" + agent.instanceId}>
                      {agent.displayName ?? agent.driver}
                    </SelectItem>
                  ))}
                </SelectGroup>
              )}
              {enabledGenerators.length > 0 && (
                <SelectGroup>
                  <SelectGroupLabel>{gt`Text generators`}</SelectGroupLabel>
                  {enabledGenerators.map(([id, config]) => (
                    <SelectItem key={id} value={"api:" + id}>
                      {config.label ?? config.baseUrl}
                    </SelectItem>
                  ))}
                </SelectGroup>
              )}
            </SelectPopup>
          </Select>
          <label
            className="block text-xs font-medium"
            htmlFor="memory-extractor-model"
          >{gt`Model ID`}</label>
          {candidateAgent ? (
            <Select
              value={selectedAgentModel?.slug ?? null}
              disabled={disabled || !settings.autoStore}
              onValueChange={(value) => setExtractorModel(value ?? "")}
            >
              <SelectTrigger
                id="memory-extractor-model"
                aria-label={gt`Model ID`}
                className="min-w-0"
              >
                <SelectValue>{selectedAgentModel?.name ?? gt`Choose a model`}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                <SelectItem value="">{gt`Choose a model`}</SelectItem>
                {agentModels.map((model) => (
                  <SelectItem key={model.slug} value={model.slug}>
                    {model.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <Input
              id="memory-extractor-model"
              value={extractorModel}
              maxLength={256}
              disabled={disabled || !settings.autoStore}
              onChange={(event) => setExtractorModel(event.target.value)}
            />
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={
                disabled ||
                !settings.autoStore ||
                (!candidateGenerator?.enabled && !selectedAgentModel) ||
                !extractorModel.trim()
              }
              onClick={() => {
                if (candidateAgent && selectedAgentModel) {
                  void save({
                    extractor: {
                      kind: "agent",
                      instanceId: candidateAgent.instanceId,
                      driver: candidateAgent.driver,
                      model: selectedAgentModel.slug,
                    },
                  });
                } else if (candidateGenerator?.enabled) {
                  void save({
                    extractor: {
                      instanceId: ProviderInstanceId.make(extractorId.slice(4)),
                      model: extractorModel.trim(),
                      baseUrl: candidateGenerator.baseUrl,
                    },
                  });
                }
              }}
            >
              <T>Apply extraction model</T>
            </Button>
            {settings.extractor && (
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled}
                onClick={() => void save({ extractor: null })}
              >
                <T>Disable extraction model</T>
              </Button>
            )}
          </div>
          {agents.length === 0 && enabledGenerators.length === 0 && (
            <p className="text-xs text-muted-foreground">
              <T>
                Enable a coding agent or text generator in Settings → Providers first. Explicit
                notes still work without one.
              </T>
            </p>
          )}
        </div>
      )}
      <SettingsRow
        title={gt`Local embeddings (BGE-M3)`}
        description={gt`Optional semantic recall using managed CEmbedding on the CPU. The process runs in the background and stops when memory is disabled. Text search continues if embeddings are unavailable.`}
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
        title={gt`Embedding service`}
        description={
          embeddingState?.phase === "ready"
            ? gt`Running (BGE-M3, CPU)`
            : embeddingState?.phase === "installing"
              ? gt`Installing model`
              : embeddingState?.phase === "starting"
                ? gt`Starting embedding service`
                : embeddingState?.phase === "stopping"
                  ? gt`Stopping embedding service`
                  : embeddingState?.phase === "installed"
                    ? gt`Installed, stopped`
                    : embeddingState?.phase === "error"
                      ? gt`Embedding unavailable; text recall remains available.`
                      : gt`Model not checked or not installed.`
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!canOperate || busy}
            onClick={() => void run({ action: "status" })}
          >
            <T>Refresh status</T>
          </Button>
        }
      />
      {projectId === undefined && (
        <div className="flex flex-wrap items-center gap-2 px-3 pb-3">
          <Button
            size="sm"
            variant="outline"
            disabled={
              !canOperate || disabled || !settings.enabled || settings.embedding !== "local"
            }
            onClick={() => setConfirmDownload(true)}
          >
            <T>Install / repair model</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={
              !canOperate ||
              disabled ||
              !settings.enabled ||
              settings.embedding !== "local" ||
              embeddingState?.installed !== true
            }
            onClick={() => void run({ action: "embeddingStart" })}
          >
            <T>Start</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={
              !canOperate ||
              !canEditSettings ||
              settings.embedding !== "local" ||
              activeAction === "embeddingStop"
            }
            onClick={() =>
              void (async () => {
                ++runEpoch.current;
                await save({ embedding: "none" });
                await run({ action: "embeddingStop" });
              })()
            }
          >
            <T>Stop</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!canOperate || busy || embeddingState?.phase !== "ready"}
            onClick={() => void run({ action: "rebuild" })}
          >
            <T>Fill missing embeddings</T>
          </Button>
          {indexRepair && (
            <p className="w-full text-xs text-muted-foreground" role="status">
              <T>Repaired embeddings</T>: {indexRepair.repaired} ·{" "}
              <T>Remaining missing embeddings</T>: {indexRepair.remaining}
            </p>
          )}
          {embeddingState?.detail && (
            <p className="w-full text-xs text-muted-foreground" role="status">
              {embeddingState.detail}
            </p>
          )}
          {confirmDownload && (
            <div className="w-full space-y-2 rounded-md border p-2">
              <p className="text-sm">
                <T>
                  Download the pinned CPU BGE-M3 model (about 591 MB plus runtime packages). Nothing
                  is downloaded automatically on ordinary turns.
                </T>
              </p>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  setConfirmDownload(false);
                  void run({ action: "embeddingSetup" });
                }}
              >
                <T>Download and install</T>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmDownload(false)}>
                <T>Cancel</T>
              </Button>
            </div>
          )}
        </div>
      )}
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
              : status === "degraded"
                ? gt`Text recall is available; semantic recall is degraded.`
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
          <Textarea
            id="memory-note"
            rows={3}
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
          <p className="text-xs text-muted-foreground">
            <T>Showing up to 100 recent notes.</T>
          </p>
          <Input
            type="search"
            aria-label={gt`Search saved notes`}
            placeholder={gt`Search saved notes`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {records.length === 0 && (
            <p className="text-xs text-muted-foreground">
              <T>No saved notes.</T>
            </p>
          )}
          {records
            .filter(
              (row) =>
                !search.trim() ||
                (row.content + " " + row.projectId + " " + row.channel)
                  .toLowerCase()
                  .includes(search.toLowerCase().trim()),
            )
            .map((row) => (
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
