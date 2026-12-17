import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import api from "@/lib/api";
import type { ApiRequest } from "@/hooks/useRequests";

export function useCommentRequest(
  userId: string | undefined,
  selectedId: string | undefined,
  open: (request: ApiRequest) => void,
  creating = false,
) {
  const [params, setParams] = useSearchParams();

  useEffect(() => {
    const ids = params.getAll("comment_request");
    if (!userId || !ids.length) return;

    const consume = () => {
      const next = new URLSearchParams(params);
      next.delete("comment_request");
      setParams(next, { replace: true });
    };

    const id = ids[0];
    if (ids.length !== 1 || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
      consume();
      toast.error("Некорректная ссылка на заявку.");
      return;
    }

    // Не сбрасываем ввод в открытой карточке или форме создания.
    if (id === selectedId) return consume();
    if (creating || selectedId) return;

    // Выбранный город и фильтры списка не ограничивают переход из уведомления.
    let cancelled = false;
    api<ApiRequest>(`/api/requests/${encodeURIComponent(id)}`, { auth: true })
      .then((request) => {
        if (cancelled) return;
        consume();
        if (request?.id === id) open(request);
        else toast.error("Заявка недоступна.");
      }, () => {
        if (cancelled) return;
        consume();
        toast.error("Не удалось открыть заявку. Проверьте подключение и права доступа.");
      });

    return () => { cancelled = true; };
  }, [params, setParams, userId, selectedId, creating, open]);
}
