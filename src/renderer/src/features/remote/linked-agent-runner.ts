/**
 * 选模型卡片里一台互联电脑上的一个命令行智能体：那台电脑的 id、探测、它自己报的模型表、在用那份的版本、更新到哪一步。
 * 都经 agents-ipc 取，跟着主进程的推送走；设置页「智能体」那一栏读的是同一份。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { LinkedAgentId } from "../../../../shared/remote-agent.ts";
import { cliAgentsOf, type AgentUpdateRefusal, type AgentUpdateState, type AgentVersion } from "../../../../shared/remote-cli-agents.ts";
import type { CloudProbe } from "../../../../shared/remote-setup.ts";
import { api } from "../../api";
import { AGENT_FALLBACK_MODELS, agentModelsFrom, inUseVersionOf, updateFinished, type AgentModel } from "../settings/picker-card-model.ts";
import { agentsIpc } from "./agents-ipc.ts";
import { installedOf } from "./agents-tab.ts";
import { linkedProbeStore } from "./linked-agent.ts";
import { runningTurnsStore } from "./running-turns.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

const IDLE: AgentUpdateState = { state: "idle" };

export interface LinkedAgentRunner {
  computerId: string | null;
  /** 这一个智能体在那边的样子；null = 还没探过 */
  view: { installed: boolean; signedIn: boolean | null } | null;
  models: readonly AgentModel[];
  version: string | null;
  state: AgentUpdateState;
  refusal: AgentUpdateRefusal | null;
  busy: boolean;
  update: () => void;
  /** 卡片开着：跑完的结果算看到了；关上时说一声看过了 */
  setShown: (open: boolean) => void;
}

function viewOf(probe: Reachable | null, agent: LinkedAgentId): { view: LinkedAgentRunner["view"]; path: string | null } {
  if (probe === null) return { view: null, path: null };
  const found = cliAgentsOf(probe).find((each) => each.id === agent);
  if (found === undefined) return { view: null, path: null };
  return { view: { installed: installedOf(probe, found), signedIn: found.signedIn }, path: found.copies[0]?.path ?? null };
}

/** host null = 这里用不着（看别人的会话、副本）：什么都不问 */
export function useLinkedAgentRunner(host: string | null, agent: LinkedAgentId): LinkedAgentRunner {
  const [computerId, setComputerId] = useState<string | null>(null);
  const probe = useSyncExternalStore(linkedProbeStore.subscribe, () => (host === null ? null : linkedProbeStore.get(host)));
  const running = useSyncExternalStore(runningTurnsStore.subscribe, runningTurnsStore.get);
  const [models, setModels] = useState<readonly AgentModel[]>(AGENT_FALLBACK_MODELS);
  const [versions, setVersions] = useState<readonly AgentVersion[]>([]);
  const [state, setState] = useState<AgentUpdateState>(IDLE);
  const [refusal, setRefusal] = useState<AgentUpdateRefusal | null>(null);

  useEffect(() => {
    setComputerId(null);
    if (host === null) return;
    let live = true;
    void api.remoteSetup
      .get()
      .then((settings) => {
        if (live) setComputerId(settings.computers.find((each) => each.name === host)?.id ?? null);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [host]);

  useEffect(() => {
    setModels(AGENT_FALLBACK_MODELS);
    setVersions([]);
    setState(IDLE);
    setRefusal(null);
    if (computerId === null) return;
    let live = true;
    const askVersions = (): void => {
      void agentsIpc
        .versions({ computerId })
        .then((found) => {
          if (live) setVersions(found.versions);
        })
        .catch(() => undefined);
    };
    void agentsIpc
      .models({ computerId, agent })
      .then((found) => {
        if (live) setModels(agentModelsFrom(found.models));
      })
      .catch(() => undefined);
    askVersions();
    void agentsIpc
      .updateStates()
      .then((entries) => {
        const mine = entries.find((entry) => entry.computerId === computerId && entry.agent === agent);
        if (live && mine !== undefined) setState(mine.state);
      })
      .catch(() => undefined);
    const offModels = agentsIpc.onModels((found) => {
      if (found.computerId === computerId && found.agent === agent) setModels(agentModelsFrom(found.models));
    });
    const offVersions = agentsIpc.onVersions((found) => {
      if (found.computerId === computerId) setVersions(found.versions);
    });
    const offUpdate = agentsIpc.onUpdate((entry) => {
      if (entry.computerId !== computerId || entry.agent !== agent) return;
      setState(entry.state);
      setRefusal(null);
      if (entry.state.state === "updated") askVersions();
    });
    return () => {
      live = false;
      offModels();
      offVersions();
      offUpdate();
    };
  }, [computerId, agent]);

  const shownRef = useRef({ open: false, finished: false });
  useEffect(() => {
    if (shownRef.current.open && updateFinished(state)) shownRef.current.finished = true;
  }, [state]);
  const setShown = useCallback(
    (open: boolean) => {
      const shown = shownRef.current;
      if (open) {
        shownRef.current = { open: true, finished: updateFinished(state) };
        return;
      }
      if (shown.open && shown.finished && computerId !== null) void agentsIpc.updateSeen({ computerId, agent }).catch(() => undefined);
      shownRef.current = { open: false, finished: false };
    },
    [state, computerId, agent],
  );

  const update = useCallback(() => {
    if (computerId === null) return;
    setRefusal(null);
    void agentsIpc
      .update({ computerId, agent })
      .then((result) => {
        if (result.ok) setState(result.state);
        else setRefusal(result.reason);
      })
      .catch(() => setRefusal("unreachable"));
  }, [computerId, agent]);

  const { view, path } = viewOf(probe, agent);
  return {
    computerId,
    view,
    models,
    version: inUseVersionOf(versions, agent, path),
    state,
    refusal,
    busy: host !== null && (running.get(host) ?? 0) > 0,
    update,
    setShown,
  };
}
