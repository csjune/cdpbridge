import test from "node:test";
import assert from "node:assert/strict";
import { rankFindNodes } from "../extension/background/fuzzy-find.js";

const SAMPLE_NODES = [
  {
    ref: "ref_1",
    role: "button",
    name: "Find",
    text: "Find",
    visible: true,
    inViewport: true,
    disabled: false,
  },
  {
    ref: "ref_2",
    role: "link",
    name: "Sign in",
    text: "Sign in",
    visible: true,
    inViewport: true,
    disabled: false,
  },
  {
    ref: "ref_3",
    role: "link",
    name: "Sign up",
    text: "Sign up",
    visible: true,
    inViewport: true,
    disabled: false,
  },
  {
    ref: "ref_4",
    role: "button",
    name: "×",
    aria: "Close",
    text: "×",
    visible: true,
    inViewport: true,
    disabled: false,
  },
  {
    ref: "ref_5",
    role: "button",
    name: "検索実行",
    text: "検索実行",
    visible: true,
    inViewport: true,
    disabled: false,
  },
  {
    ref: "ref_6",
    role: "heading",
    name: "Café Menu",
    text: "Café Menu",
    visible: true,
    inViewport: true,
    disabled: false,
  },
  {
    ref: "ref_7",
    role: "searchbox",
    name: "검색",
    placeholder: "검색어 입력",
    text: "",
    visible: true,
    inViewport: true,
    disabled: false,
  },
];

test("M1: handles 'Find', 'Sign in' vs 'Sign up', CJK, accented Latin, and symbol queries", () => {
  const findRes = rankFindNodes(SAMPLE_NODES, "Find");
  assert.equal(findRes.matches[0]?.ref, "ref_1");

  const signInRes = rankFindNodes(SAMPLE_NODES, "Sign in");
  assert.equal(signInRes.matches[0]?.ref, "ref_2");
  assert.ok(signInRes.matches[0].score > signInRes.matches[1].score);

  const symRes = rankFindNodes(SAMPLE_NODES, "×");
  assert.equal(symRes.matches[0]?.ref, "ref_4");

  const jpRes = rankFindNodes(SAMPLE_NODES, "検索実行");
  assert.equal(jpRes.matches[0]?.ref, "ref_5");

  const cafeRes = rankFindNodes(SAMPLE_NODES, "Café");
  assert.equal(cafeRes.matches[0]?.ref, "ref_6");
});

test("search role synonym prioritizes searchbox without bogus button fallback", () => {
  const res = rankFindNodes(SAMPLE_NODES, "검색");
  assert.equal(res.matches[0]?.ref, "ref_7");
});

test("negative, zero, and NaN limits clamp safely without slicing off results via negative slice index", () => {
  const negRes = rankFindNodes(SAMPLE_NODES, "Sign", -5);
  assert.equal(negRes.matches.length, 1);

  const zeroRes = rankFindNodes(SAMPLE_NODES, "Sign", 0);
  assert.equal(zeroRes.matches.length, 1);

  const nanRes = rankFindNodes(SAMPLE_NODES, "Sign", Number.NaN);
  assert.equal(nanRes.matches.length, 2);
});

test("handles 1-edit typos, adjacent transpositions, and file-input role hints", () => {
  const nodes = [
    {
      ref: "ref_10",
      role: "button",
      name: "Submit Order",
      text: "Submit Order",
      visible: true,
      inViewport: true,
      disabled: false,
    },
    {
      ref: "ref_11",
      role: "file-input",
      name: "Avatar",
      text: "",
      visible: false,
      inViewport: false,
      disabled: false,
    },
  ];

  // Adjacent transposition ("Sumbit" -> "Submit")
  const transp = rankFindNodes(nodes, "Sumbit");
  assert.equal(transp.matches[0]?.ref, "ref_10");

  // Single substitution typo ("Ordor" -> "Order")
  const sub = rankFindNodes(nodes, "Ordor");
  assert.equal(sub.matches[0]?.ref, "ref_10");

  // Bilingual file-input hint
  const up = rankFindNodes(nodes, "파일 업로드");
  assert.equal(up.matches[0]?.ref, "ref_11");
});

test("role-like labels, hybrid multi-term queries, mixed symbols, explicit-vs-soft roles, fillers, and phrases", () => {
  // 1. Soft role words ('제목', 'Switch', 'Radio') still match visible labels on other roles
  const formNodes = [
    { ref: "ref_h1", role: "heading", name: "게시글 작성", text: "게시글 작성", visible: true, inViewport: true, disabled: false },
    { ref: "ref_author", role: "textbox", name: "", placeholder: "작성자", text: "", visible: true, inViewport: true, disabled: false },
    { ref: "ref_title", role: "textbox", name: "", placeholder: "제목", text: "", visible: true, inViewport: true, disabled: false },
    { ref: "ref_switch", role: "button", name: "Switch account", text: "Switch account", visible: true, inViewport: true, disabled: false },
    { ref: "ref_radio", role: "link", name: "Radio", text: "Radio", visible: true, inViewport: true, disabled: false },
  ];
  assert.equal(rankFindNodes(formNodes, "제목").matches[0]?.ref, "ref_title");
  const titleInput = rankFindNodes(formNodes, "제목 입력창");
  assert.equal(titleInput.matches[0]?.ref, "ref_title");
  assert.equal(titleInput.totalMatching, 1);
  assert.equal(rankFindNodes(formNodes, "Switch").matches[0]?.ref, "ref_switch");
  assert.equal(rankFindNodes(formNodes, "Radio").matches[0]?.ref, "ref_radio");

  // 2. Hybrid keyword + plain term must NOT flood with 0%-text-match unrelated controls
  const payNodes = [
    { ref: "ref_home", role: "link", name: "Home", text: "Home", visible: true, inViewport: true, disabled: false },
    { ref: "ref_cancel", role: "button", name: "Cancel", text: "Cancel", visible: true, inViewport: true, disabled: false },
    { ref: "ref_div", role: "generic", name: "결제", text: "결제", visible: true, inViewport: false, disabled: false },
    { ref: "ref_pay", role: "link", name: "결제하기", text: "결제하기", visible: true, inViewport: false, disabled: false },
  ];
  const payRes = rankFindNodes(payNodes, "결제 클릭");
  assert.equal(payRes.matches[0]?.ref, "ref_pay");
  assert.equal(payRes.matches.some((m) => m.ref === "ref_home" || m.ref === "ref_cancel"), false);

  const missingRes = rankFindNodes(
    [
      { ref: "ref_u", role: "textbox", name: "Username", text: "", visible: true, inViewport: true, disabled: false },
      { ref: "ref_p", role: "textbox", name: "Password", text: "", visible: true, inViewport: false, disabled: false },
    ],
    "search foobar"
  );
  assert.equal(missingRes.totalMatching, 0);

  // 3. Symbol + role keyword preserves symbol filter
  const symMix = rankFindNodes(SAMPLE_NODES, "× button");
  assert.equal(symMix.matches[0]?.ref, "ref_4");
  assert.equal(symMix.totalMatching, 1);

  // 4. Explicit structural role ('button'/'버튼') overrides soft role ('search'/'검색')
  const searchBar = [
    { ref: "ref_sbox", role: "searchbox", name: "Search", placeholder: "Search", text: "", visible: true, inViewport: true, disabled: false },
    { ref: "ref_sbtn", role: "button", name: "Search", text: "Search", visible: true, inViewport: true, disabled: false },
    { ref: "ref_kbox", role: "searchbox", name: "검색", placeholder: "검색", text: "", visible: true, inViewport: true, disabled: false },
    { ref: "ref_kbtn", role: "button", name: "검색", text: "검색", visible: true, inViewport: true, disabled: false },
  ];
  assert.equal(rankFindNodes(searchBar, "Search button").matches[0]?.ref, "ref_sbtn");
  assert.equal(rankFindNodes(searchBar, "검색 버튼").matches[0]?.ref, "ref_kbtn");

  // 5. Filler-only queries, phrase normalization without cross-field join, filler-preserving phrase, and node.title fallback
  const edgeNodes = [
    { ref: "ref_el", role: "button", name: "Element", text: "Element", visible: true, inViewport: true, disabled: false },
    { ref: "ref_cross", role: "button", name: "Sign", aria: "in", text: "", visible: true, inViewport: true, disabled: false },
    { ref: "ref_hyphen", role: "button", name: "Sign-in", text: "Sign-in", visible: true, inViewport: true, disabled: false },
    { ref: "ref_short", role: "button", name: "Sign in account", text: "Sign in account", visible: true, inViewport: true, disabled: false },
    { ref: "ref_exact", role: "button", name: "Sign in to account", text: "Sign in to account", visible: true, inViewport: true, disabled: false },
    { ref: "ref_titled", role: "button", name: "", title: "Open Settings", text: "", visible: true, inViewport: true, disabled: false },
  ];
  assert.equal(rankFindNodes(edgeNodes, "Element").matches[0]?.ref, "ref_el");
  assert.equal(rankFindNodes(edgeNodes, "Sign in").matches[0]?.ref, "ref_hyphen");
  assert.equal(rankFindNodes(edgeNodes, "Sign in to account").matches[0]?.ref, "ref_exact");
  const titleMatch = rankFindNodes(edgeNodes, "Open Settings").matches[0];
  assert.equal(titleMatch?.ref, "ref_titled");
  assert.equal(titleMatch?.name, "Open Settings");
});
