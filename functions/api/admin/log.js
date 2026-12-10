// GET /api/admin/log — آخر عمليات المزامنة.
import { handleAdminRead } from "../../_lib/admin.js";
export const onRequest = ({ request, env }) => handleAdminRead(request, env, "log");
