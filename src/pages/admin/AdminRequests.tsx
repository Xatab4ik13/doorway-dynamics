import { useEffect, useState, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import DashboardLayout from "@/components/dashboard/DashboardLayout";
import { Card, CardContent } from "@/components/ui/card";
import { statusLabels, statusColors, requestTypeLabels, getStatusLabel, type RequestStatus, type RequestType } from "@/data/mockDashboard";
import { Download, Briefcase, Plus, MapPin, Link2 } from "lucide-react";
import RequestDetailModal from "@/components/dashboard/RequestDetailModal";
import { useCommentRequest } from "@/hooks/useCommentRequest";
import RequestFilters, { type FilterState, defaultFilters } from "@/components/dashboard/RequestFilters";
import CreateRequestModal from "@/components/dashboard/CreateRequestModal";
import Pagination from "@/components/dashboard/Pagination";
import CityToggle, { type CityFilter } from "@/components/dashboard/CityToggle";
import MobileRequestCard from "@/components/dashboard/MobileRequestCard";
import { useUsers, type ApiRequest } from "@/hooks/useRequests";
import { usePaginatedRequests } from "@/hooks/usePaginatedRequests";
import { useAuth } from "@/contexts/AuthContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { exportToCSV, exportToExcel } from "@/lib/exportRequests";
import { motion } from "framer-motion";
import { toast } from "sonner";
import { useRequests } from "@/hooks/useRequests";
import api from "@/lib/api";
import { formatDate } from "@/lib/formatDate";
import type { PaginatedResponse } from "@/hooks/usePaginatedRequests";

const STATUS_DOT: Record<string, string> = {
  new: "bg-blue-500",
  pending: "bg-amber-500",
  measurer_assigned: "bg-orange-500",
  date_agreed: "bg-cyan-500",
  measurement_done: "bg-purple-500",
  installer_assigned: "bg-indigo-500",
  closed: "bg-green-500",
  cancelled: "bg-gray-400",
  client_refused: "bg-red-400",
};

const AVATAR_HUES = [210, 150, 25, 265, 340, 190, 100, 45];
const ClientAvatar = ({ name }: { name: string }) => {
  const initials = name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase()).join("");
  const hue = AVATAR_HUES[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % AVATAR_HUES.length];
  return (
    <span
      className="inline-flex items-center justify-center w-7 h-7 rounded-full text-[10px] font-semibold shrink-0"
      style={{ backgroundColor: `hsl(${hue} 60% 92%)`, color: `hsl(${hue} 55% 38%)` }}
    >
      {initials}
    </span>
  );
};

const TableSkeleton = () => (
  <div className="mt-4 space-y-2">
    {Array.from({ length: 8 }).map((_, i) => (
      <div key={i} className="skeleton-shimmer h-12 rounded-lg" style={{ opacity: 1 - i * 0.1 }} />
    ))}
  </div>
);

const EmptyState = () => (
  <div className="flex flex-col items-center py-14 text-center">
    <svg width="72" height="72" viewBox="0 0 72 72" fill="none" aria-hidden>
      <rect x="14" y="10" width="44" height="52" rx="6" className="stroke-muted-foreground/30" strokeWidth="2.5" />
      <path d="M24 24h24M24 33h24M24 42h14" className="stroke-muted-foreground/30" strokeWidth="2.5" strokeLinecap="round" />
      <circle cx="52" cy="52" r="11" className="fill-background stroke-muted-foreground/40" strokeWidth="2.5" />
      <path d="m59 59 5 5" className="stroke-muted-foreground/40" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
    <p className="mt-4 text-sm font-medium">Заявки не найдены</p>
    <p className="mt-1 text-xs text-muted-foreground">Попробуйте изменить фильтры или поисковый запрос</p>
  </div>
);

const AdminRequests = () => {
  const isMobile = useIsMobile();
  const { user } = useAuth();
  const { users, getUserName } = useUsers();
  const [searchParams] = useSearchParams();
  const quickFromUrl = searchParams.get("quick") || undefined;
  const searchFromUrl = searchParams.get("search") || "";
  const [city, setCity] = useState<CityFilter>("Москва");
  const [filters, setFilters] = useState<FilterState>({ ...defaultFilters, city: "Москва", search: searchFromUrl, sourceFilter: "all" });
  const { requests, total, page, totalPages, limit, loading, setPage, refetch } = usePaginatedRequests(filters, { quickFilter: quickFromUrl });
  const { createRequest, deleteRequest, updateRequest } = useRequests(undefined, { actionsOnly: true });
  const [selectedRequest, setSelectedRequest] = useState<ApiRequest | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  useCommentRequest(user?.id, selectedRequest?.id, setSelectedRequest, showCreate);

  useEffect(() => { document.title = "Заявки — Админ-панель"; }, []);

  const handleExport = useCallback(async (format: "csv" | "xlsx") => {
    try {
      // Build query with same filters but no pagination limit — fetch all
      const params = new URLSearchParams();
      params.set("page", "1");
      params.set("limit", "10000");
      if (filters.search) params.set("search", filters.search);
      if (filters.status !== "all") params.set("status", filters.status);
      if (filters.type !== "all") params.set("type", filters.type);
      if (filters.city && filters.city !== "all") params.set("city", filters.city);
      if (filters.measurerId !== "all") params.set("measurer_id", filters.measurerId);
      if (filters.installerId !== "all") params.set("installer_id", filters.installerId);
      if (filters.partnerId !== "all") params.set("partner_id", filters.partnerId);
      if (filters.sourceFilter && filters.sourceFilter !== "all") params.set("source_filter", filters.sourceFilter);
      if (filters.dateFrom) params.set("date_from", filters.dateFrom);
      if (filters.dateTo) params.set("date_to", filters.dateTo);
      if (filters.dateField && filters.dateField !== "created_at") params.set("date_field", filters.dateField);
      if (quickFromUrl && quickFromUrl !== "all") params.set("quick", quickFromUrl);

      toast.info("Загрузка данных для экспорта...");
      const raw = await api<PaginatedResponse | ApiRequest[]>(`/api/requests?${params.toString()}`, { auth: true });
      const allData = Array.isArray(raw) ? raw : raw.data;

      if (allData.length === 0) {
        toast.warning("Нет данных для экспорта");
        return;
      }

      if (format === "csv") await exportToCSV(allData, getUserName);
      else await exportToExcel(allData, getUserName);
      toast.success(`Экспортировано ${allData.length} заявок`);
    } catch (err: any) {
      toast.error(err.message || "Ошибка экспорта");
    }
  }, [filters, quickFromUrl, getUserName]);

  const handleSave = async (id: string, updates: Partial<ApiRequest>) => {
    const updated = await updateRequest(id, updates);
    // Only close modal if it's NOT a file-only update (photos)
    const isFileOnly = Object.keys(updates).length === 1 && updates.photos !== undefined;
    if (isFileOnly) {
      setSelectedRequest(prev => prev ? { ...prev, ...updates, photos: updates.photos } : null);
    } else {
      setSelectedRequest(null);
    }
    refetch();
  };

  const handleDelete = async (id: string) => {
    await deleteRequest(id);
    refetch();
  };

  const handleCreate = async (data: Partial<ApiRequest>) => {
    const created = await createRequest(data);
    refetch();
    return created;
  };

  return (
    <DashboardLayout role="admin" userName={user?.name || "Админ"}>
      <div className="space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-4 animate-fade-up">
            <h1 className="text-2xl font-heading font-bold">Заявки</h1>
            <CityToggle value={city} onChange={(c) => { setCity(c); setFilters(f => ({ ...f, city: c })); }} />
          </div>
          <button
            onClick={() => setShowCreate(true)}
            className="flex items-center gap-2 px-5 py-2.5 bg-primary text-primary-foreground rounded-xl text-sm font-medium hover:bg-primary/90 transition-all shadow-md shadow-primary/25"
          >
            <Plus size={16} /> Создать заявку
          </button>
        </div>

        <Card className="overflow-hidden border-0 shadow-lg animate-fade-up" style={{ animationDelay: "80ms" }}>
          <CardContent className="p-5">
            <RequestFilters
              filters={filters}
              onChange={setFilters}
              users={users}
              onExport={handleExport}
              resultCount={total}
            />

            {loading ? (
              <TableSkeleton />
            ) : (
              <div className="mt-4">
                {isMobile ? (
                  /* Mobile: card view */
                  <div className="space-y-2.5">
                    {requests.map((r, i) => (
                      <MobileRequestCard
                        key={r.id}
                        request={r}
                        index={i}
                        onClick={() => setSelectedRequest(r)}
                        getUserName={getUserName}
                      />
                    ))}
                    {requests.length === 0 && <EmptyState />}
                  </div>
                ) : (
                  /* Desktop: table view */
                  <div className="overflow-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b-2 border-border text-left text-[10px] text-muted-foreground uppercase tracking-wider">
                          <th className="pb-3 pr-4">№</th>
                          <th className="pb-3 pr-4">Клиент</th>
                          <th className="pb-3 pr-4">Телефон</th>
                          <th className="pb-3 pr-4">Адрес</th>
                          <th className="pb-3 pr-4">Город</th>
                          <th className="pb-3 pr-4">Тип</th>
                          <th className="pb-3 pr-4">Статус</th>
                          <th className="pb-3 pr-4">Источник</th>
                          <th className="pb-3 pr-4">Исполнитель</th>
                          <th className="pb-3 pr-4">Межком.</th>
                          <th className="pb-3 pr-4">Входные</th>
                          <th className="pb-3 pr-4">Перег.</th>
                          <th className="pb-3 pr-4">Пеналы</th>
                          <th className="pb-3 pr-4">Сумма</th>
                          <th className="pb-3">Дата</th>
                        </tr>
                      </thead>
                      <tbody>
                        {requests.map((r, i) => (
                          <motion.tr
                            key={r.id}
                            initial={{ opacity: 0, y: 8 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ delay: i * 0.02, duration: 0.2 }}
                            onClick={() => setSelectedRequest(r)}
                            className="border-b border-border/50 last:border-0 hover:bg-primary/5 hover:shadow-[inset_3px_0_0_0_hsl(var(--primary))] transition-all cursor-pointer group"
                          >
                            <td className="py-3.5 pr-4 font-mono text-xs text-primary group-hover:font-semibold transition-all">{r.number}</td>
                            <td className="py-3.5 pr-4 font-medium">
                              <span className="flex items-center gap-2.5">
                                <ClientAvatar name={r.client_name} />
                                <span className="truncate max-w-[160px]">{r.client_name}</span>
                              </span>
                            </td>
                            <td className="py-3.5 pr-4 text-xs text-muted-foreground">{r.client_phone}</td>
                            <td className="py-3.5 pr-4 text-xs text-muted-foreground max-w-[200px] truncate">
                              <span className="flex items-center gap-1"><MapPin size={10} className="shrink-0" />{r.client_address || "—"}</span>
                            </td>
                            <td className="py-3.5 pr-4 text-xs text-muted-foreground">{r.city || "—"}</td>
                            <td className="py-3.5 pr-4 text-xs">
                              {requestTypeLabels[r.type] || r.type}
                            </td>
                            <td className="py-3.5 pr-4">
                              <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium ${statusColors[r.status as RequestStatus] || "bg-gray-100 text-gray-500"}`}>
                                <span className={`w-1.5 h-1.5 rounded-full ${STATUS_DOT[r.status] || "bg-gray-400"}`} />
                                {getStatusLabel(r.status as RequestStatus, r.type as RequestType)}
                              </span>
                            </td>
                            <td className="py-3.5 pr-4 text-xs">
                              {r.partner_id ? (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-emerald-50 text-emerald-700 text-[10px] font-medium">
                                  <Briefcase size={10} /> {getUserName(r.partner_id) || "Партнёр"}
                                </span>
                              ) : (
                                <span className="text-muted-foreground">Сайт</span>
                              )}
                              {r.external_system === "doorium" && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-violet-100 text-violet-700 text-[10px] font-medium ml-1">
                                  <Link2 size={10} /> DR
                                </span>
                              )}
                            </td>
                            <td className="py-3.5 pr-4 text-xs text-muted-foreground">
                              {getUserName(r.measurer_id) || getUserName(r.installer_id) || "—"}
                            </td>
                            <td className="py-3.5 pr-4 text-xs text-center text-muted-foreground">{r.interior_doors ?? "—"}</td>
                            <td className="py-3.5 pr-4 text-xs text-center text-muted-foreground">{r.entrance_doors ?? "—"}</td>
                            <td className="py-3.5 pr-4 text-xs text-center text-muted-foreground">{r.partitions ?? "—"}</td>
                            <td className="py-3.5 pr-4 text-xs text-center text-muted-foreground">{r.penals ?? "—"}</td>
                            <td className="py-3.5 pr-4 text-xs text-muted-foreground">
                              {r.amount != null ? `${r.amount.toLocaleString("ru-RU")} ₽` : "—"}
                            </td>
                            <td className="py-3.5 text-xs text-muted-foreground">{formatDate(r.created_at)}</td>
                          </motion.tr>
                        ))}
                      </tbody>
                    </table>
                    {requests.length === 0 && <EmptyState />}
                  </div>
                )}

                <Pagination
                  page={page}
                  totalPages={totalPages}
                  total={total}
                  limit={limit}
                  onPageChange={setPage}
                />
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {selectedRequest && (
        <RequestDetailModal
          request={selectedRequest}
          onClose={() => setSelectedRequest(null)}
          onSave={handleSave}
          onDelete={handleDelete}
          viewerRole="admin"
          onSendToDoorium={async (req) => {
            const result = await api(`/api/bridge/send/${req.id}`, { method: "POST", auth: true });
            setSelectedRequest(prev => prev ? { ...prev, external_id: result.external_id, external_system: 'doorium' } : null);
            refetch();
          }}
          onSyncDoorium={async (req) => {
            const result = await api(`/api/bridge/sync/${req.id}`, { method: "POST", auth: true });
            setSelectedRequest(prev => prev ? { ...prev, ...result } : null);
            refetch();
          }}
          onSendToInstallation={async (req) => {
            await createRequest({
              type: "installation",
              client_name: req.client_name,
              client_phone: req.client_phone,
              client_address: req.client_address,
              city: req.city,
              extra_name: req.extra_name,
              extra_phone: req.extra_phone,
              work_description: req.work_description,
              notes: req.notes,
              photos: req.photos,
              source: req.source,
              partner_id: req.partner_id,
              parent_request_id: req.id,
            });
            refetch();
          }}
          onSendToReclamation={async (req) => {
            await createRequest({
              type: "reclamation",
              client_name: req.client_name,
              client_phone: req.client_phone,
              client_address: req.client_address,
              city: req.city,
              extra_name: req.extra_name,
              extra_phone: req.extra_phone,
              work_description: req.work_description || `Рекламация по заявке ${req.number}`,
              notes: req.notes,
              photos: req.photos,
              source: req.source,
              partner_id: req.partner_id,
            });
            refetch();
          }}
          onRepeat={async (req) => {
            await createRequest({
              type: req.type,
              client_name: req.client_name,
              client_phone: req.client_phone,
              client_address: req.client_address,
              city: req.city,
              extra_name: req.extra_name,
              extra_phone: req.extra_phone,
              work_description: req.work_description,
              source: req.source,
              partner_id: req.partner_id,
              parent_request_id: req.id,
            });
            setSelectedRequest(null);
            refetch();
          }}

        />
      )}

      {showCreate && (
        <CreateRequestModal
          onClose={() => setShowCreate(false)}
          onCreate={handleCreate}
        />
      )}
    </DashboardLayout>
  );
};

export default AdminRequests;
