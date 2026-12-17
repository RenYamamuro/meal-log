import { verifyFirebaseToken } from "./auth.mjs";
import { tasks } from "./prompts.mjs";

const MODEL = "gpt-5.4-mini-2026-03-17";
const MAX_BODY = 2_500_000;
const MEDIA_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const OPENAI_RESPONSES = "https://api.openai.com/v1/responses";

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readInput(request) {
  if (!request.body || !/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") || "")) {
    throw new RequestError(400, "AI に送るデータを読み取れませんでした。");
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY) {
        await reader.cancel();
        throw new RequestError(413, "写真が大きすぎます。小さい写真で試してください。");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "AI に送るデータを読み取れませんでした。");
  } finally {
    reader.releaseLock();
  }
}

function makeOpenAIRequest(input) {
  const task = input?.task;
  if (typeof task !== "string" || !Object.hasOwn(tasks, task)) {
    throw new RequestError(400, "判定の種類を確認できませんでした。");
  }
  const { instructions, schema, image } = tasks[task];
  const content = [];
  if (image) {
    if (!MEDIA_TYPES.has(input.mediaType) || typeof input.imageBase64 !== "string" || !input.imageBase64) {
      throw new RequestError(400, "写真を読み取れませんでした。");
    }
    content.push({ type: "input_image", image_url: `data:${input.mediaType};base64,${input.imageBase64}`, detail: "high" });
  }

  let text;
  switch (task) {
    case "mealPhoto": {
      const memo = typeof input.memo === "string" ? input.memo.trim().slice(0, 1000) : "";
      text = memo ? `この食事を判定してください。メモ：${memo}` : "この食事を判定してください。";
      break;
    }
    case "nutritionLabel":
      text = "この栄養成分表示を読み取ってください。";
      break;
    case "mealText":
      if (typeof input.text !== "string" || !input.text.trim() || input.text.length > 4000) {
        throw new RequestError(400, "食べたものを4,000文字以内で入力してください。");
      }
      text = `食べたもの：\n${input.text}`;
      break;
    case "weekReview": {
      const data = input.data && Array.isArray(input.data.days) ? JSON.stringify(input.data) : "";
      if (!data || data.length > 120_000) throw new RequestError(400, "1週間の記録を送れませんでした。");
      text = "この1週間の記録を振り返ってください。\n" + data;
      break;
    }
  }
  content.push({ type: "input_text", text });
  return {
    model: MODEL, instructions, input: [{ role: "user", content }],
    reasoning: { effort: task !== "nutritionLabel" && input.effort === "medium" ? "medium" : "low" },
    text: { format: { type: "json_schema", name: task, schema, strict: true } },
    max_output_tokens: 6000, store: false,
  };
}

function estimatedYen(usage) {
  const input = usage?.input_tokens || 0;
  const cached = usage?.input_tokens_details?.cached_tokens || 0;
  const output = usage?.output_tokens || 0;
  // GPT-5.4 mini の100万トークンあたりの米ドル単価と、表示用の換算レート。
  return ((input - cached) * 0.75 + cached * 0.075 + output * 4.50) * 150 / 1e6;
}

function readOpenAIResult(result) {
  const yen = estimatedYen(result?.usage);
  const content = (result?.output || []).filter(item => item.type === "message").flatMap(item => item.content);
  if (content.some(item => item.type === "refusal")) {
    return { error: "この内容は判定できませんでした。別の写真や書き方で試してください。", yen };
  }
  if (result?.status === "incomplete") return { error: "判定が途中で終わりました。もう一度試してください。", yen };
  try {
    const data = JSON.parse(content.filter(item => item.type === "output_text").map(item => item.text).join(""));
    if (result.status === "completed" && data && typeof data === "object" && !Array.isArray(data)) return { data, yen };
  } catch {}
  return { error: "判定結果を読み取れませんでした。もう一度試してください。", yen };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const origins = (env.AI_ORIGINS || "").split(",").map(value => value.trim());
    if (!origin || !origins.includes(origin)) return new Response(null, { status: 403 });
    const headers = {
      "Access-Control-Allow-Origin": origin,
      "Cache-Control": "no-store",
      Vary: "Origin",
    };
    const json = (status, body) => Response.json(body, { status, headers });
    if (new URL(request.url).pathname !== "/api/ai") return json(404, { error: "AI の接続先を確認してください。" });
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: {
        ...headers, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Authorization, Content-Type",
      } });
    }
    if (request.method !== "POST") return json(405, { error: "AI には POST で送信してください。" });
    if (!env.FIREBASE_PROJECT_ID || !env.AI_OWNER_UID || !env.OPENAI_API_KEY) {
      return json(503, { error: "AI のサーバー設定が完了していません。" });
    }

    const token = /^Bearer (\S+)$/i.exec(request.headers.get("Authorization") || "")?.[1];
    try {
      if (!await verifyFirebaseToken(token, env.FIREBASE_PROJECT_ID, env.AI_OWNER_UID)) {
        return json(401, { error: "AI の利用が許可された Google アカウントでログインしてください。" });
      }
    } catch { return json(502, { error: "ログインの確認ができませんでした。もう一度試してください。" }); }

    try {
      const payload = makeOpenAIRequest(await readInput(request));
      const upstream = await fetch(OPENAI_RESPONSES, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(90_000),
      });
      if (upstream.status === 429) {
        const code = (await upstream.json().catch(() => null))?.error?.code;
        const error = code === "insufficient_quota"
          ? "OpenAI API の利用枠を確認してください。"
          : "短い間に使いすぎました。少し待ってからもう一度試してください。";
        return json(429, { error });
      }
      if (upstream.status === 401 || upstream.status === 403) {
        return json(502, { error: "OpenAI API のキーまたは利用権限を確認してください。" });
      }
      if (!upstream.ok) return json(502, { error: "OpenAI の判定に失敗しました。もう一度試してください。" });
      const result = readOpenAIResult(await upstream.json());
      return json(result.error ? 422 : 200, result);
    } catch (error) {
      if (error instanceof RequestError) return json(error.status, { error: error.message });
      return json(502, { error: "OpenAI と通信できませんでした。時間をおいてもう一度試してください。" });
    }
  },
};
