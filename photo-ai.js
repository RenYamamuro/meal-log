// 開発時はローカルの Wrangler を使う。
const WORKER_ORIGIN = "https://meal-log-ai.yamamuro20030926.workers.dev";

export class PhotoAIError extends Error {}

async function ask(task, fields) {
  const local = ["localhost", "127.0.0.1"].includes(location.hostname);
  const origin = local ? `http://${location.hostname}:8787` : WORKER_ORIGIN;
  if (!origin) throw new PhotoAIError("AI の接続先が設定されていません。");
  let token;
  try { token = await window.mealAIAuth?.(); }
  catch { throw new PhotoAIError("ログインを確認できませんでした。再ログインしてください。"); }
  if (!token) throw new PhotoAIError("AI を使うには、設定から Google でログインしてください。");

  let response, body;
  try {
    response = await fetch(new URL("/api/ai", origin), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ task, ...fields }),
    });
    body = await response.json();
  } catch {
    throw new PhotoAIError("AI に接続できませんでした。時間をおいてもう一度試してください。");
  }
  if (!response.ok) {
    throw Object.assign(new PhotoAIError(body.error || "AI の判定に失敗しました。"), { yen: body.yen });
  }
  return { ...body.data, yen: body.yen };
}

export function analyzeMealPhoto({ effort, imageBase64, mediaType, memo }) {
  return ask("mealPhoto", { effort, imageBase64, mediaType, memo });
}
export function readNutritionLabel({ imageBase64, mediaType }) {
  return ask("nutritionLabel", { imageBase64, mediaType });
}
export function analyzeMealText({ effort, text }) {
  return ask("mealText", { effort, text });
}
export function reviewWeek({ effort, data }) {
  return ask("weekReview", { effort, data });
}
