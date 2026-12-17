import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import worker from "../worker/index.mjs";
import { analyzeMealPhoto, analyzeMealText, readNutritionLabel, reviewWeek } from "../photo-ai.js";

const appOrigin = "http://127.0.0.1:8790";
const endpoint = "http://127.0.0.1:8787/api/ai";
const env = {
  FIREBASE_PROJECT_ID: "test-project",
  AI_OWNER_UID: "test-owner",
  AI_ORIGINS: appOrigin,
  OPENAI_API_KEY: "test-placeholder",
};
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256" };
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
function token(claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const parts = [
    encode({ alg: "RS256", kid: jwk.kid }),
    encode({ aud: env.FIREBASE_PROJECT_ID, iss: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
      sub: env.AI_OWNER_UID, iat: now - 30, auth_time: now - 60, exp: now + 60, ...claims }),
  ].join(".");
  return parts + "." + sign("RSA-SHA256", Buffer.from(parts), privateKey).toString("base64url");
}

const meal = { items: [{ name: "ご飯", amount: "100g", kcal: 156, p: 2.5, f: 0.3, c: 37.1,
  salt: 0, fiber: 1.5, confidence: "high" }], note: "" };
const label = { found: true, name: "試験用食品", basis: "100gあたり", kcal: 100,
  p: 10, f: 2, c: 12, salt: 0.5, fiber: -1, note: "" };
const review = { headline: "今週の振り返り", points: [{ type: "good", text: "記録できた" }], actions: ["記録を続ける"] };
const image = {
  mediaType: "image/png",
  imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
};
const usage = { input_tokens: 1000, input_tokens_details: { cached_tokens: 500 }, output_tokens: 200 };
const yen = ((500 * 0.75 + 500 * 0.075 + 200 * 4.50) * 150) / 1e6;
const signed = token();

test("ブラウザの4機能から Worker と模擬 Responses API まで通す", async t => {
  const fixtures = [
    { name: "mealPhoto", result: meal, contains: "白米", image: true, effort: "medium",
      run: () => analyzeMealPhoto({ ...image, effort: "medium", memo: "白米" }) },
    { name: "nutritionLabel", result: label, contains: "栄養成分表示", image: true, effort: "low",
      run: () => readNutritionLabel(image) },
    { name: "mealText", result: meal, contains: "ご飯100g", image: false, effort: "low",
      run: () => analyzeMealText({ text: "ご飯100g", effort: "low" }) },
    { name: "weekReview", result: review, contains: "試験日", image: false, effort: "medium",
      run: () => reviewWeek({ effort: "medium", data: { days: [{ date: "試験日" }] } }) },
  ];
  const oldFetch = globalThis.fetch, oldWindow = globalThis.window, oldLocation = globalThis.location;
  globalThis.window = { mealAIAuth: async () => signed };
  globalThis.location = new URL(appOrigin);
  let upstreamRequests = 0;
  let active, mode = "success";
  const requests = [];
  globalThis.fetch = async (url, options) => {
    switch (String(url)) {
      case endpoint: {
        assert.equal(options.headers.Authorization, `Bearer ${signed}`);
        assert.equal(JSON.stringify(options).includes(env.OPENAI_API_KEY), false);
        const headers = new Headers(options.headers);
        headers.set("Origin", appOrigin);
        return worker.fetch(new Request(url, { ...options, headers }), env);
      }
      case "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com":
        return Response.json({ keys: [jwk] }, { headers: { "Cache-Control": "max-age=600" } });
      case "https://api.openai.com/v1/responses": {
        upstreamRequests++;
        assert.equal(options.headers.Authorization, `Bearer ${env.OPENAI_API_KEY}`);
        const request = JSON.parse(options.body);
        requests.push(request);
        if (mode === "quota") return Response.json({ error: { code: "insufficient_quota" } }, { status: 429 });
        const content = mode === "refusal"
          ? { type: "refusal", refusal: "test" }
          : { type: "output_text", text: JSON.stringify(active.result) };
        return Response.json({ status: "completed", output: [{ type: "message", content: [content] }], usage });
      }
      default: throw new Error("Unexpected test fetch");
    }
  };

  try {
    for (const fixture of fixtures) await t.test(fixture.name, async () => {
      active = fixture;
      const result = await fixture.run();
      assert.deepEqual(result, { ...fixture.result, yen });
      const request = requests.at(-1);
      assert.equal(request.model, "gpt-5.4-mini-2026-03-17");
      assert.equal(request.store, false);
      assert.equal(request.reasoning.effort, fixture.effort);
      assert.equal(request.text.format.name, fixture.name);
      assert.equal(request.text.format.strict, true);
      const content = request.input[0].content;
      assert.equal(content.some(item => item.type === "input_image"), fixture.image);
      if (fixture.image) assert.equal(content[0].image_url, `data:${image.mediaType};base64,${image.imageBase64}`);
      assert.ok(content.at(-1).text.includes(fixture.contains));
    });
    assert.equal(upstreamRequests, 4);

    await t.test("別の利用者、期限切れ、改ざん、別オリジンは OpenAI に届かない", async () => {
      const body = JSON.stringify({ task: "mealText", text: "ご飯" });
      const send = (auth, origin = appOrigin) => worker.fetch(new Request(endpoint, {
        method: "POST", headers: { Origin: origin, Authorization: `Bearer ${auth}`,
          "Content-Type": "application/json" }, body,
      }), env);
      const [header, payload, signature] = signed.split(".");
      const tampered = [header, payload, (signature.startsWith("A") ? "B" : "A") + signature.slice(1)].join(".");
      assert.equal((await send(token({ sub: "other-user" }))).status, 401);
      assert.equal((await send(token({ exp: 1 }))).status, 401);
      assert.equal((await send(tampered)).status, 401);
      assert.equal((await send(signed, "https://other.example")).status, 403);
      assert.equal(upstreamRequests, 4);
    });

    await t.test("型が違う入力は拒否し、上流の拒否と課金枠エラーを日本語で返す", async () => {
      await assert.rejects(() => analyzeMealText({ text: [] }), /4,000文字以内/);
      assert.equal(upstreamRequests, 4);
      mode = "refusal";
      await assert.rejects(() => analyzeMealText({ text: "ご飯" }), error => {
        assert.match(error.message, /この内容は判定できません/);
        assert.equal(error.yen, yen);
        return true;
      });
      mode = "quota";
      await assert.rejects(() => analyzeMealText({ text: "ご飯" }), /OpenAI API の利用枠/);
    });
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
    globalThis.location = oldLocation;
  }
});
