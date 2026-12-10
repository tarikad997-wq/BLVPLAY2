// POST /api/sync — مزامنة المقالات من Google Apps Script (طلب موقَّع HMAC).
import { handleApiRequest, jsonResponse } from "../_lib/sync.js";

export const onRequestPost = ({ request, env }) => handleApiRequest(request, env, "sync");

// أي طريقة أخرى: 405 (لا كشف عن شيء).
export const onRequest = () => jsonResponse(405, { error: "method_not_allowed" }, { allow: "POST" });
