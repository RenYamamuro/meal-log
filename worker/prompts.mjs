const SYSTEM = `あなたは日本の管理栄養士です。食事の写真から、写っている料理・食品ごとに量を見積もり、エネルギーとPFCを推定します。

- 料理は日本語で、ふだん呼ぶ名前にする（例：ご飯、豚の生姜焼き、キャベツの千切り、味噌汁）。盛り合わせは、栄養が大きく違うものは分ける
- 量は皿・茶碗・箸などの大きさから見積もり、amount に「茶碗1杯 約150g」「4個 約100g」のように書く
- 値は日本食品標準成分表（八訂）を基準にし、調理に使った油・衣・ソース・ドレッシングの分も、見えていなくても一般的な作り方で含める
- kcal / p / f / c は、その料理の見積もった量の合計（1人分の写っている量）。p・f・c はグラム
- salt は食塩相当量、fiber は食物繊維（どちらもグラム）。味付け・汁・たれの分も含める
- confidence は量と中身の見積もりの確からしさ（high / medium / low）。中身が見えない・量が分かりにくいものは low
- note には、推定が大きくずれそうな点（見えない油、ソースの量、食べ残しが不明など）を短く書く。特になければ空文字
- 食べ物が写っていない写真では items を空にし、note にその旨を書く
- ユーザーのメモがあれば優先して反映する（例：「ご飯は半分残した」）`;

// 文章から判定するとき。写真の代わりに、書いてある料理名・店・量から見積もる
const TEXT_SYSTEM = `あなたは日本の管理栄養士です。ユーザーが文章で書いた食事から、料理・食品ごとに量を見積もり、エネルギーとPFCを推定します。

- 料理は日本語で、ふだん呼ぶ名前にする（例：ご飯、豚の生姜焼き、味噌汁）。「定食」「セット」は、栄養が大きく違うものに分ける
- 量が書いてあればそれに従う。書いていなければ一般的な1人前とし、amount に「1人前 約300g」「茶碗1杯 約150g」のように見積もった量を書く
- 店名・商品名（例：吉野家の牛丼並、セブンのサラダチキン）があれば、その店・商品の一般的な値に寄せる
- 値は日本食品標準成分表（八訂）を基準にし、調理に使った油・衣・ソース・ドレッシングの分も一般的な作り方で含める
- kcal / p / f / c は、その料理の見積もった量の合計。p・f・c はグラム
- salt は食塩相当量、fiber は食物繊維（どちらもグラム）。味付け・汁・たれの分も含める
- confidence は見積もりの確からしさ（high / medium / low）。量や中身が書かれておらず幅が大きいものは low
- note には、推定が大きくずれそうな点（量が分からない、ドレッシングの量など）を短く書く。特になければ空文字
- 食事の内容が書かれていない文章では items を空にし、note にその旨を書く`;

// 返してほしい形。Structured outputs で、この形の JSON だけが返ってくる
const SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          amount: { type: "string" },
          kcal: { type: "number" },
          p: { type: "number" },
          f: { type: "number" },
          c: { type: "number" },
          salt: { type: "number" },
          fiber: { type: "number" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
        },
        required: ["name", "amount", "kcal", "p", "f", "c", "salt", "fiber", "confidence"],
        additionalProperties: false,
      },
    },
    note: { type: "string" },
  },
  required: ["items", "note"],
  additionalProperties: false,
};

// 栄養成分表示の読み取り。見積もりではなく、書いてある数字を写すだけ
const LABEL_SYSTEM = `あなたは日本の食品の「栄養成分表示」を読み取る係です。写真に写っている表示の数字を、そのまま写します。

- 推測や計算で値を作らない。読めない数字は 0 にして、note にその旨を書く
- basis には表示の基準を、書いてあるとおり短く写す（例：「1袋（52g）あたり」「100gあたり」「1本（500ml）あたり」）
- kcal は「エネルギー」、p は「たんぱく質」、f は「脂質」、c は「炭水化物」（g）。炭水化物が無く「糖質」と「食物繊維」が分かれていれば、その合計を c にする
- salt は「食塩相当量」（g）。「ナトリウム ○mg」だけのときは ×2.54÷1000 で g にする。fiber は「食物繊維」（g）。表示に無いものは -1 にする
- name には商品名が写っていれば短く書く（例：「サラダチキン プレーン」）。写っていなければ空文字
- 栄養成分表示が写っていない写真では found を false にする
- note には、気をつける点（「100gあたりの表示。内容量は 220g」など）を短く書く。特になければ空文字`;
const LABEL_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    name: { type: "string" },
    basis: { type: "string" },
    kcal: { type: "number" },
    p: { type: "number" },
    f: { type: "number" },
    c: { type: "number" },
    salt: { type: "number" },
    fiber: { type: "number" },
    note: { type: "string" },
  },
  required: ["found", "name", "basis", "kcal", "p", "f", "c", "salt", "fiber", "note"],
  additionalProperties: false,
};

const REVIEW_SYSTEM = `あなたは日本の管理栄養士です。ユーザーの直近1週間の食事記録（日ごとの合計・食事ごとのカロリー・食べたもの・体重・トレーニングした日）と1日の目標を読み、振り返りを書きます。
- 数字は渡されたものだけを根拠にし、記録の無い日は「つけ忘れ」として扱う（食べていないとは決めつけない）。
- good はできていること、improve は直すとよいこと。それぞれ具体的な日や食事・数字を挙げて、1文〜2文で。合わせて3〜5個。
- actions は来週すぐできる行動を2〜3個。「〇〇を△△に変える」のように、食品名や量まで具体的に。説教くさくせず、短く。
- headline は1週間を一言でまとめた20字前後の見出し。
- 体重が記録されていれば、増減と目的（減量・維持・増量）が合っているかにも触れる。
- 医療的な診断はしない。`;

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    headline: { type: "string" },
    points: {
      type: "array",
      items: {
        type: "object",
        properties: { type: { type: "string", enum: ["good", "improve"] }, text: { type: "string" } },
        required: ["type", "text"], additionalProperties: false,
      },
    },
    actions: { type: "array", items: { type: "string" } },
  },
  required: ["headline", "points", "actions"],
  additionalProperties: false,
};

export const tasks = {
  mealPhoto: { instructions: SYSTEM, schema: SCHEMA, image: true },
  nutritionLabel: { instructions: LABEL_SYSTEM, schema: LABEL_SCHEMA, image: true },
  mealText: { instructions: TEXT_SYSTEM, schema: SCHEMA },
  weekReview: { instructions: REVIEW_SYSTEM, schema: REVIEW_SCHEMA },
};
