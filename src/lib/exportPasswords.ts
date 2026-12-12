import { roleLabels, type UserRole } from "@/data/mockDashboard";
import { formatPhone } from "@/lib/formatPhone";
import { formatDate } from "@/lib/formatDate";

export interface IssuedPassword {
  name: string;
  role: UserRole;
  phone: string;
  active: boolean;
  password: string;
}

// Excel-файл с новыми паролями для личной рассылки сотрудникам
export async function exportPasswords(users: IssuedPassword[]) {
  const XLSX = await import("xlsx");
  const rows = users.map((u) => ({
    "Имя": u.name,
    "Роль": roleLabels[u.role] || u.role,
    "Телефон": formatPhone(u.phone),
    "Пароль": u.password,
    "Статус": u.active ? "Активен" : "Не активен",
  }));
  const ws = XLSX.utils.json_to_sheet(rows);
  ws["!cols"] = [{ wch: 34 }, { wch: 16 }, { wch: 20 }, { wch: 12 }, { wch: 12 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Пароли");
  XLSX.writeFile(wb, `пароли-${formatDate(new Date().toISOString())}.xlsx`);
}
