// POST /api/admin/rollback — الرجوع إلى نسخة سابقة (يكتب نسخة جديدة).
import { handleAdminWrite } from "../../_lib/admin.js";
export const onRequest = ({ request, env }) => handleAdminWrite(request, env, "rollback");
