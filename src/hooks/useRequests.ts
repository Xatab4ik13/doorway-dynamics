import { useState, useEffect, useCallback, useRef } from "react";
import api from "@/lib/api";
import { toast } from "sonner";

export interface ApiRequest {
  id: string;
  number: string;
  type: "measurement" | "installation" | "reclamation";
  status: string;
  client_name: string;
  client_phone: string;
  client_address: string;
  city?: string;
  extra_name?: string;
  extra_phone?: string;
  status_comment?: string;
  work_description?: string;
  notes?: string;
  photos?: { url: string; type: string; stage: string; uploaded_at: string }[];
  interior_doors?: number;
  entrance_doors?: number;
  partitions?: number;
  entrance_panels?: number;
  baseboard_meters?: number;
  portals?: number;
  penals?: number;
  parent_request_id?: string;

  source: "site" | "partner";
  partner_id?: string;
  partner_name?: string;
  partner_phone?: string;
  measurer_id?: string;
  installer_id?: string;
  installer_2_id?: string;
  installer_3_id?: string;
  installer_4_id?: string;
  manager_id?: string;
  agreed_date?: string;
  accepted_at?: string;
  amount?: number;
  closed_at?: string;
  created_at: string;
  updated_at?: string;
  external_id?: string;
  external_system?: string;
}

export interface ApiUser {
  id: string;
  name: string;
  role: string;
  telegram_id?: string;
  phone?: string;
  active: boolean;
}

const POLL_INTERVAL = 10000; // 10 seconds
const FULL_FETCH_LIMIT = 1000;

/** actionsOnly: только действия (создать/изменить/удалить) без фоновой загрузки всего списка */
export function useRequests(extraQuery?: string, opts: { actionsOnly?: boolean; pollMs?: number; limit?: number } = {}) {
  const actionsOnly = !!opts.actionsOnly;
  const pollMs = opts.pollMs ?? POLL_INTERVAL;
  const fetchLimit = opts.limit ?? FULL_FETCH_LIMIT;
  const loadedOnceRef = useRef(false);
  const seqRef = useRef(0);
  const [requests, setRequests] = useState<ApiRequest[]>([]);
  const [loading, setLoading] = useState(!actionsOnly);
  const prevCountRef = useRef<number | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval>>();
  const sigRef = useRef("");

  const fetchRequests = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const seq = ++seqRef.current;
      const response = await api<ApiRequest[] | { data: ApiRequest[] }>(`/api/requests?page=1&limit=${fetchLimit}${extraQuery ? `&${extraQuery}` : ""}`, { auth: true });
      const data = Array.isArray(response) ? response : response.data;
      // Ответ на устаревший запрос (уже листнули дальше) не должен затирать свежие данные
      if (seq !== seqRef.current) return;
      
      // Notify about new requests
      if (prevCountRef.current !== null && data.length > prevCountRef.current) {
        const newCount = data.length - prevCountRef.current;
        toast.info(`🔔 ${newCount === 1 ? 'Новая заявка!' : `Новых заявок: ${newCount}`}`, {
          duration: 5000,
          position: "top-right",
        });
      }
      prevCountRef.current = data.length;

      // Не трогаем state, если данные не изменились — лишних перерисовок нет
      const sig = JSON.stringify(data);
      if (!silent || sigRef.current !== sig) {
        sigRef.current = sig;
        setRequests(data);
      }
    } catch (err: any) {
      if (!silent) toast.error(err.message || "Ошибка загрузки заявок");
    } finally {
      setLoading(false);
    }
  }, [extraQuery, fetchLimit]);

  useEffect(() => {
    if (actionsOnly) return;
    // Сменился запрос (например, месяц календаря): это другой набор заявок, а не «новые заявки».
    // Старые данные остаются на экране, пока не придут новые — без мигания скелетона.
    prevCountRef.current = null;
    fetchRequests(loadedOnceRef.current);
    loadedOnceRef.current = true;
    // Не опрашиваем сервер, пока вкладка скрыта; при возврате — сразу обновляем
    pollRef.current = setInterval(() => { if (!document.hidden) fetchRequests(true); }, pollMs);
    const onVisible = () => { if (!document.hidden) fetchRequests(true); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [fetchRequests, actionsOnly, pollMs]);

  const updateRequest = useCallback(async (id: string, updates: Partial<ApiRequest>) => {
    try {
      const updated = await api<ApiRequest>(`/api/requests/${id}`, {
        method: "PUT",
        body: updates,
        auth: true,
      });

      let mergedRequest: ApiRequest | null = null;
      setRequests(prev => prev.map((r) => {
        if (r.id !== id) return r;
        mergedRequest = { ...r, ...updated };
        return mergedRequest;
      }));

      return mergedRequest || updated;
    } catch (err: any) {
      toast.error(err.message || "Ошибка обновления");
      throw err;
    }
  }, []);

  const createRequest = useCallback(async (data: Partial<ApiRequest>) => {
    try {
      const created = await api<ApiRequest>("/api/requests", {
        method: "POST",
        body: data,
        auth: true,
      });
      setRequests(prev => [created, ...prev]);
      prevCountRef.current = (prevCountRef.current || 0) + 1;
      return created;
    } catch (err: any) {
      toast.error(err.message || "Ошибка создания");
      throw err;
    }
  }, []);

  const deleteRequest = useCallback(async (id: string) => {
    try {
      await api(`/api/requests/${id}`, { method: "DELETE", auth: true });
      setRequests(prev => prev.filter(r => r.id !== id));
      prevCountRef.current = (prevCountRef.current || 0) - 1;
    } catch (err: any) {
      toast.error(err.message || "Ошибка удаления");
      throw err;
    }
  }, []);

  return { requests, loading, fetchRequests, updateRequest, createRequest, deleteRequest, setRequests };
}

export function useUsers(skip = false) {
  const [users, setUsers] = useState<ApiUser[]>([]);
  const [loading, setLoading] = useState(!skip);

  useEffect(() => {
    if (skip) return;
    api<ApiUser[]>("/api/users", { auth: true })
      .then(setUsers)
      .catch(() => {}) // silently fail for roles without access
      .finally(() => setLoading(false));
  }, [skip]);

  const getUserName = useCallback((id?: string) => {
    if (!id) return undefined;
    return users.find(u => u.id === id)?.name;
  }, [users]);

  const getUser = useCallback((id?: string) => {
    if (!id) return undefined;
    return users.find(u => u.id === id);
  }, [users]);

  const getByRole = useCallback((role: string) => {
    return users.filter(u => u.role === role && u.active);
  }, [users]);

  return { users, loading, getUserName, getUser, getByRole };
}
