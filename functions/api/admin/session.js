// GET /api/admin/session — هوية المحرر الحالي (بعد التحقق من Cloudflare Access).
import { handleAdminRead } from "../../_lib/admin.js";
export const onRequest = ({ request, env }) => handleAdminRead(request, env, "session");
