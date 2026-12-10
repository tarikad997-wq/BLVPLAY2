// POST /api/rollback — استرجاع مقال إلى نسخة سابقة (طلب موقَّع HMAC).
import { handleApiRequest, jsonResponse } from "../_lib/sync.js";

export const onRequestPost = ({ request, env }) => handleApiRequest(request, env, "rollback");

export const onRequest = () => jsonResponse(405, { error: "method_not_allowed" }, { allow: "POST" });
