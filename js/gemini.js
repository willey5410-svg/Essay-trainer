/* サーバーレス関数（/api/generate）経由の Gemini 連携
   Gemini APIキーはサーバー側（Vercel 環境変数）にのみ存在し、
   ブラウザは合言葉（keyword）を添えてプロキシを呼び出す。 */

async function apiCall(payload, keywordOverride) {
  const keyword = keywordOverride !== undefined
    ? keywordOverride
    : (localStorage.getItem('et.keyword') || '');
  let res;
  try {
    res = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({}, payload, { keyword })),
    });
  } catch (e) {
    throw new Error('サーバーに接続できません（Vercel 上で動作している必要があります）');
  }
  let data = {};
  try { data = await res.json(); } catch (e) { /* ignore */ }
  if (res.status === 401) {
    const err = new Error(data.error || 'キーワードが正しくありません');
    err.code = 'UNAUTHORIZED';
    throw err;
  }
  if (!res.ok) throw new Error(data.error || `サーバーエラー (${res.status})`);
  return data;
}

/* 合言葉の検証（正しければ true、違えば UNAUTHORIZED エラー） */
async function verifyKeyword(keyword) {
  await apiCall({ mode: 'verify' }, keyword);
  return true;
}

function cleanSlotValue(v) {
  return String(v || '').trim().replace(/[.。]+$/, '');
}

/* 英文であるべき本文に日本語が混じっていないか（和訳が sentences に混入した不正生成の検出用） */
const JA_CHAR_RE = /[぀-ゟ゠-ヿ一-鿿]/;

/* サーバーが整形して返す body（argument / sentences / ja）を検証・整形する */
function parseBody(b, i) {
  const argument = cleanSlotValue(b && b.argument);
  const sentences = (b && Array.isArray(b.sentences) ? b.sentences : [])
    .map(s => String(s || '').trim()).filter(Boolean);
  if (!argument || sentences.length < 3) {
    // アプリ更新直後に古いページがサーバーの新形式を受け取ると起きる
    throw new Error(`生成結果の形式が不正です（Body ${i + 1} の本文が揃っていません）。アプリが更新された直後の可能性があるため、ページを再読み込みしてからもう一度お試しください。`);
  }
  if (sentences.some(s => JA_CHAR_RE.test(s))) {
    // 英文であるべき本文に和訳が混入している（Gemini の生成ゆれ）。もう一度生成すれば直る。
    throw new Error(`生成結果の本文に日本語が混じっていました（Body ${i + 1}）。もう一度お試しください。`);
  }
  return { argument, sentences, ja: String((b && b.ja) || '').trim() };
}

async function generateEssaySet(theme, stance, worksheet) {
  const data = await apiCall({ mode: 'essay', topic: theme.topic, stance, worksheet: worksheet || undefined });
  if (!data || !Array.isArray(data.bodies) || data.bodies.length < 3) {
    throw new Error('生成結果の形式が不正です（Body が3つ揃っていません）');
  }
  const bodies = data.bodies.slice(0, 3).map(parseBody);
  return {
    id: 'gen-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    topic: theme.topic,
    topicJa: theme.topicJa || '',
    stance,
    source: 'gemini',
    createdAt: Date.now(),
    bodies,
    evaluation: data.evaluation || null,
  };
}

/* 生成済みエッセイの採点（生成とは別リクエストで、Gemini呼び出し1回のみ）。
   採点に加えて、本文に合わせて最新化した各Bodyの観点（arguments）と
   和訳（translations）も返す。色付き部分を編集したあとの再採点で、
   和訳を編集後の内容に合わせ直すために使う。 */
async function evaluateEssaySet(set) {
  const data = await apiCall({ mode: 'evaluate', topic: set.topic, stance: set.stance, bodies: set.bodies });
  if (!data || !data.evaluation) throw new Error('採点結果の形式が不正です');
  return {
    evaluation: data.evaluation,
    arguments: Array.isArray(data.arguments) ? data.arguments : null,
    axes: Array.isArray(data.axes) ? data.axes : null,
    translations: Array.isArray(data.translations) ? data.translations : null,
  };
}

/* 本文中の動詞・コロケーション・イディオムを抽出する */
async function extractVocab(set) {
  const data = await apiCall({ mode: 'extractVocab', topic: set.topic, bodies: set.bodies });
  if (!data || !data.vocab) throw new Error('語彙の抽出に失敗しました');
  return data.vocab;
}

/* ドリル Stage 1 の増減リストを Gemini に作ってもらう */
async function generateDrillChanges(topic) {
  const data = await apiCall({ mode: 'drillChanges', topic });
  if (!data || !Array.isArray(data.changes) || !data.changes.length) throw new Error('増減リストの生成に失敗しました');
  return data.changes
    .map(c => ({ dir: c.dir === 'dec' ? 'dec' : 'inc', text: String(c.text || '').trim() }))
    .filter(c => c.text);
}

/* ドリル Stage 2 のマトリクス走査を Gemini に代行してもらう（候補セルを返す） */
async function generateDrillScan(topic, changes) {
  const data = await apiCall({
    mode: 'drillScan', topic,
    changes: (changes || []).map(c => ({ dir: c.dir === 'dec' ? 'dec' : 'inc', text: String(c.text || '').trim() })),
  });
  if (!data || !Array.isArray(data.cells) || !data.cells.length) throw new Error('走査の生成に失敗しました');
  return data.cells;
}

/* ドリル Stage 3 のフィルタ（3つの選定＋①②③記入）を Gemini に代行してもらう */
async function generateDrillFilter(topic, stance, candidates) {
  const data = await apiCall({ mode: 'drillFilter', topic, stance, candidates });
  if (!data || !Array.isArray(data.finalists) || !data.finalists.length) throw new Error('フィルタの生成に失敗しました');
  return data.finalists;
}

/* 観点だしドリル（マトリクス走査）のワークシートを講評してもらう */
async function reviewDrillWorksheet(payload) {
  const data = await apiCall(Object.assign({ mode: 'reviewDrill' }, payload));
  if (!data || !data.review || !data.review.overall) throw new Error('講評の形式が不正です');
  return data.review;
}

/* 学習者が指定した観点を核に、Body N を役割を保ったまま書き直す */
async function rewriteBodyWithPoint(set, bodyIndex, point) {
  // Body 2 の型（実証/思考実験）は bodyMode として送る（dispatch 用の mode と衝突させない）
  const bodyMode = bodyIndex === 1 ? (set.bodies[1].mode || 'empirical') : undefined;
  const data = await apiCall({ mode: 'rewriteBody', topic: set.topic, stance: set.stance, bodyIndex, point, bodyMode });
  const body = parseBody(data, bodyIndex);
  if (bodyIndex === 1) body.mode = data.mode === 'scenario' ? 'scenario' : (set.bodies[1].mode || 'empirical');
  return body;
}

/* Body 2 を実証型／思考実験型に切り替えて再生成する（核となる論点は保持） */
async function switchBody2Mode(set, targetMode) {
  const mode = targetMode === 'scenario' ? 'scenario' : 'empirical';
  const data = await apiCall({ mode: 'switchBody2', topic: set.topic, stance: set.stance, targetMode: mode, argument: set.bodies[1].argument });
  const body = parseBody(data, 1);
  body.mode = data.mode === 'scenario' ? 'scenario' : 'empirical';
  return body;
}

/* 3観点を本文から考え直してもらう（feedback＝学習者の指摘、rejected＝不採用の前回案） */
async function rethinkArguments(set, feedback, rejected) {
  const data = await apiCall({
    mode: 'rethinkArguments', topic: set.topic, stance: set.stance,
    bodies: set.bodies.map(b => ({ sentences: b.sentences })),
    current: set.bodies.map(b => b.argument || ''),
    rejected: rejected || [], feedback,
  });
  if (!data || !Array.isArray(data.items) || data.items.length !== 3) throw new Error('観点の再考結果の形式が不正です');
  return data.items;
}

async function generateThemes(existingTopics) {
  const data = await apiCall({ mode: 'themes', existingTopics });
  if (!data || !Array.isArray(data.themes)) throw new Error('生成結果の形式が不正です');
  return data.themes
    .filter(t => t && t.topic)
    .map(t => ({
      topic: String(t.topic).trim(),
      topicJa: String(t.topicJa || '').trim(),
      category: CATEGORIES.includes(t.category) ? t.category : '社会',
    }));
}
