"use strict";

// A model that loses count of positions shows it in two structural ways: a
// chunk that starts inside the previous one, or a chunk whose translation
// opens with clause punctuation (its text continues the previous chunk). In
// both cases the previous chunk's translation does not belong to its range,
// so neither chunk may be committed; the next request resumes before them.
// Shapes reduced from a real Gemini replay (sim-replay, request 9 and 11).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadShared } = require("./helpers");
const { createRandom } = require("./sim/world");

const root = path.resolve(__dirname, "..");
const shared = loadShared();

function loadObserver() {
  const context = { YTDS_SHARED: shared, console };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "background/translation.js"), "utf8"), context,
    { filename: "background/translation.js" });
  return vm.runInContext("createAiJsonlStreamObserver", context);
}

// Words with a sentence end at every index in `ends`.
function items(count, ends) {
  return Array.from({ length: count }, (_v, id) => ({
    id: String(100 + id), text: ends.includes(id) ? `word${id}.` : `word${id}`,
    startMs: id * 300, endMs: id * 300 + 280, hardAfter: false
  }));
}

function stream(source, lines, trace) {
  const published = [];
  const observer = loadObserver()(source, "zh-CN", (translations) => {
    for (const item of translations) published.push(item);
  }, trace || { requestClass: "prefetch" });
  let status = null;
  for (const line of lines) {
    status = observer.onTextDelta(line, false);
    if (status.stop) break;
  }
  if (!status.stop) status = observer.onTextDelta("", true);
  const result = observer.result(true) || [];
  return { status, published, result: Array.from(result) };
}

const covered = (list) => new Set(list.map((item) => Number(item.id) - 100));

test("a chunk starting inside the previous one keeps neither of them", () => {
  const source = items(12, [3, 7, 11]);
  // [4,7] carries more text than its range; the model then restarts at 7.
  const { status, published, result } = stream(source, [
    '[[0,3,"第一句。"]]\n',
    '[[4,7,"第二句，还有第三句的前半。"]]\n',
    '[[7,11,"第三句的后半。"]]\n'
  ]);
  assert.equal(status.stop, true);
  for (const list of [published, result]) {
    const ids = covered(list);
    for (let id = 4; id <= 11; id++) assert.equal(ids.has(id), false, `position ${id} committed`);
    for (let id = 0; id <= 3; id++) assert.equal(ids.has(id), true, `position ${id} lost`);
  }
});

test("the same overlap inside one streamed line keeps neither chunk", () => {
  const source = items(12, [3, 7, 11]);
  const { published, result } = stream(source, [
    '[[0,3,"第一句。"],[4,7,"第二句，还有第三句的前半。"],',
    '[7,11,"第三句的后半。"]]\n'
  ]);
  for (const list of [published, result]) {
    const ids = covered(list);
    for (let id = 4; id <= 11; id++) assert.equal(ids.has(id), false, `position ${id} committed`);
  }
});

test("a chunk whose translation opens with a comma keeps neither it nor the previous chunk", () => {
  const source = items(14, [5, 9, 13]);
  const { status, published, result } = stream(source, [
    '[[0,5,"我们看到了一个预告片"],',
    '[6,9,"，展示了它的优点，所以我们会播放它。"],[10,13,"你可能正在看。"]]\n'
  ]);
  assert.equal(status.stop, true);
  for (const list of [published, result]) {
    const ids = covered(list);
    for (let id = 0; id <= 13; id++) assert.equal(ids.has(id), false, `position ${id} committed`);
  }
});

test("a comma-led first chunk of a request is not a misalignment", () => {
  const source = items(6, [5]);
  const { result } = stream(source, ['[[0,5,"，接着上一句说完。"]]\n', "[]\n"]);
  assert.equal(result.length, 6);
});

test("randomized: no committed chunk is the one a misaligned chunk follows", () => {
  for (let seed = 1; seed <= 300; seed++) {
    const random = createRandom(seed);
    const count = random.int(12, 60);
    const ends = [];
    const chunks = [];
    for (let start = 0; start < count;) {
      const end = Math.min(count - 1, start + random.int(1, 8));
      ends.push(end);
      chunks.push([start, end, `译文${start}。`]);
      start = end + 1;
    }
    if (chunks.length < 3) continue;
    const bad = random.int(1, chunks.length - 1);
    if (random.chance(0.5)) chunks[bad][0] = chunks[bad - 1][1];
    else chunks[bad][2] = `，${chunks[bad][2]}`;
    const perLine = random.chance(0.5);
    const text = perLine ? chunks.map((chunk) => `${JSON.stringify([chunk])}\n`).join("")
      : `${JSON.stringify(chunks)}\n`;
    const lines = [];
    for (let i = 0; i < text.length;) { const size = random.int(1, 40); lines.push(text.slice(i, i + size)); i += size; }
    const { published, result } = stream(items(count, ends), lines);
    const previousStart = chunks[bad - 1][0];
    for (const list of [published, result]) {
      const ids = covered(list);
      for (let id = previousStart; id < count; id++) {
        assert.equal(ids.has(id), false, `seed ${seed}: position ${id} committed after a misaligned chunk`);
      }
      for (let id = 0; id < previousStart; id++) {
        if (!perLine) break; // one line: the prefix may stop earlier
        assert.equal(ids.has(id), true, `seed ${seed}: ordered position ${id} lost`);
      }
    }
  }
});

test("a comma moved across a clause edge is not a misalignment (real Gemini line)", () => {
  // "To me, this is kind of annoying." split as [0,1] and [2,6]: the model put
  // the comma at the start of the second chunk. The first chunk ends a source
  // clause, not a sentence, so both chunks commit.
  const words = ["To", "me,", "this", "is", "kind", "of", "annoying."];
  const source = words.map((text, id) => ({ id: String(500 + id), text, startMs: id * 300, endMs: id * 300 + 280, hardAfter: false }));
  const observer = loadObserver()(source, "zh-CN", () => {}, { requestClass: "prefetch" });
  let status = observer.onTextDelta('[[0,1,"对我来说"],[2,6,"，这有点烦人。"]]\n', false);
  assert.equal(status.stop, false);
  status = observer.onTextDelta("[]\n", true);
  const result = Array.from(observer.result(false) || []);
  assert.equal(result.length, 7);
});

test("nested protocol tuples serialized inside translation strings fail fast with zero commits", () => {
  const source = items(14, [3, 9, 13]);
  // Double-encoded outer array + triple-nested chunk with broken interior
  // escaping (reduced from real flash-lite drift where every outer tuple
  // carried another serialized [[start,end,"..."]] payload).
  const doubleEncoded =
    '[[0,3,"[[0,0,\\">>\\"],[1,3,\\"第一句。\\"]]"],' +
    '[4,9,"[[4,5,\\"[[4,4,\\\\\\">>\\\\\\"],[5,5,"第二句。"],[6,9,"继续。"]]"],' +
    '[10,13,"[[10,13,\\"第三句。\\"]]"]]\n';
  const { status, published, result } = stream(source, [
    doubleEncoded.slice(0, 48),
    doubleEncoded.slice(48)
  ]);
  assert.equal(status.stop, true);
  assert.equal(status.reason, "invalid-jsonl");
  assert.deepEqual(published, []);
  assert.deepEqual(result, []);
});

test("mid-stream protocol leak keeps only validated leading units and drops the leaked tail", () => {
  const source = items(12, [3, 7, 11]);
  for (const lines of [
    [
      '[[0,3,"第一句。"]]\n',
      '[[4,7,"[[4,5,\\"第二句前半\\"],[6,7,\\"后半。\\"]]"]]\n',
      '[[8,11,"第三句。"]]\n'
    ],
    [
      '[[0,3,"第一句。"],[4,7,"[[4,5,\\"第二句前半\\"],[6,7,\\"后半。\\"]]"],[8,11,"第三句。"]]\n'
    ],
    [
      '[[0,3,"第一句。"]]\n',
      '[[4,7,"[[7,\\"第二句。\\"]]"]]\n'
    ],
    [
      '[[0,3,"第一句。"]]\n',
      '[[4,7,"{\\"segments\\":[{\\"start\\":4,\\"end\\":7,\\"translation\\":\\"第二句。\\"}]}"]]\n'
    ]
  ]) {
    const { status, published, result } = stream(source, lines);
    assert.equal(status.stop, true);
    for (const list of [published, result]) {
      const ids = covered(list);
      for (let id = 0; id <= 3; id++) assert.equal(ids.has(id), true, `clean position ${id} lost`);
      for (let id = 4; id <= 11; id++) assert.equal(ids.has(id), false, `leaked position ${id} committed`);
    }
  }
});

test("complete aligned and simple-fallback parsers also reject leaked protocol strings", () => {
  const source = items(8, [3, 7]);
  const alignedDiag = {};
  const aligned = shared.alignedTranslationsFromJsonText(
    JSON.stringify({
      segments: [
        [[0, 3, "第一句。"]],
        [[4, 7, '[[4,5,"第二句"],[6,7,"。"]]']]
      ]
    }),
    source,
    "zh-CN",
    alignedDiag,
    "en"
  );
  assert.equal(aligned, null);
  assert.match(alignedDiag.reason, /protocol/i);

  const fallbackDiag = {};
  const fallback = shared.segmentedTranslationsFromJsonText(
    JSON.stringify({
      segments: [
        { start: 0, end: 3, translation: "第一句。" },
        { start: 4, end: 7, translation: '[[4,7,"第二句。"]]' }
      ]
    }),
    source,
    fallbackDiag,
    "zh-CN",
    "en"
  );
  assert.equal(fallback, null);
  assert.match(fallbackDiag.reason, /protocol/i);

  const partialDiag = {};
  const partial = shared.segmentedTranslationsFromJsonText(
    JSON.stringify({
      segments: [
        { start: 0, end: 3, translation: "第一句。" },
        { start: 4, end: 7, translation: '[[4,7,"第二句。"]]' }
      ]
    }),
    source,
    partialDiag,
    "zh-CN",
    "en",
    { allowPartial: true }
  );
  assert.equal(partial.length, 4);
  assert.deepEqual(partial.deferredIds, ["104", "105", "106", "107"]);
});

test("protocol leak guard distinguishes brackets in speech from leaked protocol tuples", () => {
  // Source has [Music], which contains "[" but is not a tuple literal; a
  // leaked protocol array in the translation must still be rejected.
  const musicSource = [
    { id: "10", text: "[Music]", startMs: 0, endMs: 300, hardAfter: false },
    { id: "11", text: "Yeah,", startMs: 300, endMs: 600, hardAfter: false },
    { id: "12", text: "nice.", startMs: 600, endMs: 900, hardAfter: false }
  ];
  const leaked = stream(musicSource, ['[[0,2,"[[0,0,\\"\\"],[1,2,\\"不错。\\"]]"]]\n']);
  assert.equal(leaked.status.stop, true);
  assert.deepEqual(leaked.result, []);

  // Normal bracketed annotations and numeric ranges remain valid.
  const clean = stream(musicSource, ['[[0,2,"[音乐] 没错，范围是 [0, 1]（[2026]）。"]]\n', "[]\n"]);
  assert.equal(clean.status.stop, false);
  assert.equal(clean.result.length, 3);

  // Source literally discusses a tuple/JSON literal: translation preserving
  // that literal is not flagged as a protocol leak.
  const codeSource = [
    { id: "20", text: "Write", startMs: 0, endMs: 300, hardAfter: false },
    { id: "21", text: '[0,1,"ok"]', startMs: 300, endMs: 600, hardAfter: false },
    { id: "22", text: "here.", startMs: 600, endMs: 900, hardAfter: false }
  ];
  const codeResult = stream(codeSource, ['[[0,2,"在这里写 [0,1,\\"ok\\"]。"]]\n', "[]\n"]);
  assert.equal(codeResult.status.stop, false);
  assert.equal(codeResult.result.length, 3);
});

test("randomized: a protocol-leaked chunk never commits itself or later positions across arbitrary splits", () => {
  for (let seed = 1; seed <= 120; seed++) {
    const random = createRandom(seed + 1000);
    const count = random.int(8, 40);
    const ends = [];
    const chunks = [];
    for (let start = 0; start < count;) {
      const end = Math.min(count - 1, start + random.int(1, 6));
      ends.push(end);
      chunks.push([start, end, `译文${start}。`]);
      start = end + 1;
    }
    const bad = random.int(0, chunks.length - 1);
    const [bStart, bEnd] = chunks[bad];
    chunks[bad][2] = random.chance(0.5)
      ? `[[${bStart},${bEnd},"嵌套译文。"]]`
      : `[${bStart},${bEnd},"嵌套译文。"]`;
    const perLine = random.chance(0.5);
    const text = perLine
      ? chunks.map((chunk) => `${JSON.stringify([chunk])}\n`).join("")
      : `${JSON.stringify(chunks)}\n`;
    const parts = [];
    for (let i = 0; i < text.length;) {
      const size = random.int(1, 32);
      parts.push(text.slice(i, i + size));
      i += size;
    }
    const { status, published, result } = stream(items(count, ends), parts);
    assert.equal(status.stop, true, `seed ${seed}: stream did not stop`);
    for (const list of [published, result]) {
      const ids = covered(list);
      for (let id = bStart; id < count; id++) {
        assert.equal(ids.has(id), false, `seed ${seed}: leaked/trailing position ${id} committed`);
      }
      if (bad === 0) {
        assert.equal(ids.size, 0, `seed ${seed}: leading leak committed positions`);
      }
    }
  }
});

test("escaped unicode sequences leaked by model degeneration are rejected across all parsers", () => {
  // Reproduces the 1.log failure where a model emitted double-escaped \\uXXXX
  // sequences inside JSONL strings, yielding literal \u5c31\u662f... captions.
  const playbackSource = [
    { id: "1372", text: ">>", startMs: 0, endMs: 100, hardAfter: false },
    { id: "1373", text: "There's", startMs: 100, endMs: 300, hardAfter: false },
    { id: "1374", text: "just", startMs: 300, endMs: 500, hardAfter: false },
    { id: "1375", text: "the", startMs: 500, endMs: 700, hardAfter: false },
    { id: "1376", text: "15-minute", startMs: 700, endMs: 1000, hardAfter: false },
    { id: "1377", text: "thing.", startMs: 1000, endMs: 1300, hardAfter: true }
  ];
  const leadingLeak = stream(playbackSource, [
    '[[0,0,""],[1,5,"\\\\u5c31\\\\u662f\\\\u90a3\\\\u4e2a 15 \\\\u5206\\\\u949f\\\\u7684\\\\u4e8b\\\\u3002"]]\n'
  ]);
  assert.equal(leadingLeak.status.stop, true);
  assert.equal(leadingLeak.status.reason, "invalid-jsonl");
  assert.deepEqual(leadingLeak.published, []);
  assert.deepEqual(leadingLeak.result, []);

  // Mid-stream degradation preserves clean leading units and stops before the
  // escaped-unicode tail (both \uXXXX and ES6 \u{...} forms).
  const source = items(12, [3, 7, 11]);
  for (const lines of [
    [
      '[[0,3,"第一句。"]]\n',
      '[[4,7,"\\\\u7b2c\\\\u4e8c\\\\u53e5\\\\u3002"]]\n',
      '[[8,11,"第三句。"]]\n'
    ],
    [
      '[[0,3,"第一句。"],[4,7,"u3000\\\\u65e0\\\\u6cd5\\\\u4ee5\\\\u4ed6\\\\u4eec"],[8,11,"第三句。"]]\n'
    ],
    [
      '[[0,3,"第一句。"]]\n',
      '[[4,7,"第二句 \\\\u{1f600}。"]]\n'
    ]
  ]) {
    const { status, published, result } = stream(source, lines);
    assert.equal(status.stop, true);
    for (const list of [published, result]) {
      const ids = covered(list);
      for (let id = 0; id <= 3; id++) assert.equal(ids.has(id), true, `clean position ${id} lost`);
      for (let id = 4; id <= 11; id++) assert.equal(ids.has(id), false, `escaped position ${id} committed`);
    }
  }

  // Complete aligned and simple-fallback parsers also reject literal \uXXXX.
  const twoUnits = items(8, [3, 7]);
  const alignedDiag = {};
  assert.equal(shared.alignedTranslationsFromJsonText(
    JSON.stringify({
      segments: [
        [[0, 3, "第一句。"]],
        [[4, 7, "\\u7b2c\\u4e8c\\u53e5\\u3002"]]
      ]
    }),
    twoUnits, "zh-CN", alignedDiag, "en"
  ), null);
  assert.match(alignedDiag.reason, /protocol|unicode/i);

  const fallbackDiag = {};
  assert.equal(shared.segmentedTranslationsFromJsonText(
    JSON.stringify({
      segments: [
        { start: 0, end: 3, translation: "第一句。" },
        { start: 4, end: 7, translation: "\\u7b2c\\u4e8c\\u53e5\\u3002" }
      ]
    }),
    twoUnits, fallbackDiag, "zh-CN", "en"
  ), null);
  assert.match(fallbackDiag.reason, /protocol|unicode/i);

  const partialFallback = shared.segmentedTranslationsFromJsonText(
    JSON.stringify({
      segments: [
        { start: 0, end: 3, translation: "第一句。" },
        { start: 4, end: 7, translation: "\\u7b2c\\u4e8c\\u53e5\\u3002" }
      ]
    }),
    twoUnits, {}, "zh-CN", "en", { allowPartial: true }
  );
  assert.equal(partialFallback.length, 4);
  assert.deepEqual(partialFallback.deferredIds, ["104", "105", "106", "107"]);

  // Legitimate literal \uXXXX mentioned in source (e.g. coding videos) and
  // non-escape backslashes (e.g. Windows paths) remain allowed.
  const codeSource = [
    { id: "30", text: "Use", startMs: 0, endMs: 300, hardAfter: false },
    { id: "31", text: "\\u3000", startMs: 300, endMs: 600, hardAfter: false },
    { id: "32", text: "here.", startMs: 600, endMs: 900, hardAfter: false }
  ];
  const codeResult = stream(codeSource, ['[[0,2,"在这里使用 \\\\u3000。"]]\n', "[]\n"]);
  assert.equal(codeResult.status.stop, false);
  assert.equal(codeResult.result.length, 3);

  const pathSource = [
    { id: "40", text: "Open", startMs: 0, endMs: 300, hardAfter: false },
    { id: "41", text: "C:\\Users\\demo", startMs: 300, endMs: 600, hardAfter: false }
  ];
  const pathResult = stream(pathSource, ['[[0,1,"打开 C:\\\\Users\\\\demo。"]]\n', "[]\n"]);
  assert.equal(pathResult.status.stop, false);
  assert.equal(pathResult.result.length, 2);
});
