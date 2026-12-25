import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { useLocale, useT } from "../../locale.ts";
import { failMessage } from "../../fail-message.ts";
import { WORKSPACE_FILES_PAGE, type WorkspaceFilesResponse } from "@shared/files";

/**
 * 取数在途时又来了触发，落定后补取一轮：在途那次可能在最后几次写盘之前就走过目录了。
 * 「再显示」是加大条数重走一遍，不是翻页：两次之间可能有新文件排到最前。
 */
export interface WorkspaceFilesState {
  data: WorkspaceFilesResponse | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
  showMore: () => void;
}

export function useWorkspaceFiles(workspaceId: string | null, enabled: boolean): WorkspaceFilesState {
  const t = useT();
  const locale = useLocale();
  const [data, setData] = useState<WorkspaceFilesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(WORKSPACE_FILES_PAGE);
  const inFlightRef = useRef(false);
  const rerunRef = useRef(false);
  const generationRef = useRef(0);
  const paramsRef = useRef({ enabled, workspaceId, limit, t, locale });
  paramsRef.current = { enabled, workspaceId, limit, t, locale };

  useEffect(() => {
    generationRef.current += 1;
    setData(null);
    setError(null);
    setLimit(WORKSPACE_FILES_PAGE);
  }, [workspaceId]);

  const load = useCallback((): void => {
    if (inFlightRef.current) {
      rerunRef.current = true;
      return;
    }
    inFlightRef.current = true;
    void (async () => {
      try {
        do {
          rerunRef.current = false;
          const params = paramsRef.current;
          if (!params.enabled || params.workspaceId === null) break;
          const generation = generationRef.current;
          setLoading(true);
          try {
            const res = await api.files.workspaceFiles({ workspaceId: params.workspaceId, limit: params.limit });
            if (generationRef.current !== generation) continue;
            setData(res);
            setError(null);
          } catch (cause) {
            if (generationRef.current === generation) setError(failMessage(cause, params.t, params.locale));
          }
        } while (rerunRef.current);
      } finally {
        rerunRef.current = false;
        inFlightRef.current = false;
        setLoading(false);
      }
    })();
  }, []);

  useEffect(() => {
    if (enabled && workspaceId !== null) load();
  }, [enabled, workspaceId, limit, load]);

  useEffect(() => {
    if (!enabled) return undefined;
    return api.agent.onEvent((event) => {
      if (event.type === "phase" && event.phase === "idle") load();
    });
  }, [enabled, load]);

  const showMore = useCallback(() => setLimit((value) => value + WORKSPACE_FILES_PAGE), []);

  return { data, loading, error, refresh: load, showMore };
}
