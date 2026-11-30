// the chat page's script: joins on Start chat, streams replies, counts down the session.
"use strict";

// fixed names and DOM handles
const $ = (id) => document.getElementById(id);
const ENDINGS = {
  cap: "Your 10 minutes are up. Thanks for chatting!",
  idle: "This chat ended after 3 minutes without a message.",
  left: "You ended this chat.",
  line: "You left the line.",
  failed: "Something went wrong on our side.",
  moved: "This chat ended because it was opened in another tab.",
  gone: "This chat ended because the page was inactive for too long.",
  unavailable: "That model is unavailable right now. Please pick another.",
};
const FULL = "This conversation is full. Press End chat, then Start chat to begin a new one.";
const WAITS = {
  connecting: "Connecting",
  offline: "Server offline",
  limited: "Too many requests, please wait",
  loading: "Loading the model",
  switching: "Switching models",
};
// the starter card's reason Start chat waits
const BLOCKS = {
  connecting: "Connecting to the model...",
  offline:
    "The server is offline right now. To test the system live, please contact the Research Lead or the PI below.",
  limited: "Too many requests from your network. Please wait a moment.",
  loading: "The model is loading. Start chat opens once it is ready.",
};
const STARTED = "Your chat has started. Type a message or pick a question.";
const CONTEXT = 32768; // the cache size until a reply reports it
const RESERVE = 8200; // the room kept for a reply, likewise
const input = $("composer-input");
const transcript = $("transcript");
const messages = $("messages");

let sid = null; // this visitor's session id
let session = null; // the latest view of it
let left = null; // seconds left, counted down between polls
let worker = "connecting"; // connecting, offline, limited, loading, ready or switching
let model = null; // the active model, or a switch's target
let switching = false; // the worker is switching models
let models = {}; // name -> where, ready and eta_s, as the relay sees them
let eta = null; // the head's wait for its model, counted down between polls
let rate = null; // the active model's tokens per second
let picked = false; // the visitor chose a model
let ahead = 0; // sessions a joiner waits behind
let streaming = null; // the reply in flight, as an AbortController
let widget = null; // the Turnstile widget id
let checking = false; // Turnstile running for Start chat
let asking = false; // the check wants the visitor's click
let joining = false; // a join request in flight
let loaded = false; // the Turnstile script ready
let speed = null; // the last reply's tokens per second
let pinned = true; // whether the transcript follows the reply
let note = ""; // the ending or error line shown
let aim = null; // the element the next render focuses
let context = emptied(); // the cache's fill by kind, from replies

// numbers: fixed digits, or thousands for integers
function num(v, digits) {
  return digits === undefined ? v.toLocaleString("en-US") : v.toFixed(digits);
}

// a token count in K of 1024: one decimal below 10K
function kilo(v) {
  const k = v / 1024;
  if (!v) return "0K";
  if (k < 0.05) return "<0.1K";
  return (Math.round(k * 10) < 100 ? k.toFixed(1) : String(Math.round(k))) + "K";
}

function clone(id) {
  return $(id).content.firstElementChild.cloneNode(true);
}

// one relay request, a refusal throwing its reason
async function api(path, body, signal) {
  const post = { method: "POST", headers: { "Content-Type": "application/json" }, signal };
  const reply = await fetch(
    RELAY_URL + path,
    body ? { ...post, body: JSON.stringify(body) } : { signal },
  );
  if (!reply.ok) {
    const error = await reply.json().catch(() => ({}));
    const detail = typeof error.detail === "string" ? error.detail : "";
    const message = detail || "Something went wrong. Please try again.";
    throw Object.assign(new Error(message), { status: reply.status });
  }
  return reply;
}

// the one notice line: the banner in a chat, else the card
function notice(text) {
  note = text;
  render();
}

// a worker's error line as a sentence
function says(error) {
  if (error.startsWith("conversation full")) return FULL;
  return error.charAt(0).toUpperCase() + error.slice(1) + ".";
}

// the picker's chosen model
function chosen() {
  return $("picker").querySelector("input:checked").value;
}

// a model name that never breaks at its hyphens
function unbroken(name) {
  return name.replace(/-/g, "\u2011");
}

// a wait in seconds, as ", about N s", or nothing
function about(seconds) {
  return seconds == null ? "" : ", about " + Math.max(1, seconds) + " s";
}

// the starter card's line: check, place, or why Start waits, quiet dropping seconds
function cardLine(state, quiet) {
  if (checking)
    return asking ? "Please complete the check below." : "Checking that you are human...";
  if (state === "queued") {
    const wait = quiet ? "" : about(eta);
    if (session.eta_s != null && switching && model === session.model)
      return "Switching to " + unbroken(session.model) + wait + ".";
    const place =
      "You are number " + session.place + " in line for " + unbroken(session.model) + ". ";
    if (session.eta_s != null) return place + "The model is loading" + wait + ".";
    const when = worker === "ready" ? "when it is your turn." : "once the model is ready.";
    return place + "Your chat opens here " + when;
  }
  if (BLOCKS[worker]) return BLOCKS[worker];
  if (!loaded) return "Loading the human check...";
  const want = models[chosen()];
  if (!ahead && want && !want.ready)
    return (
      "Press Start chat to load " + unbroken(chosen()) + (quiet ? "" : about(want.eta_s)) + "."
    );
  if (!ahead) return "No one is chatting right now. You can start right away.";
  return ahead + (ahead === 1 ? " person is" : " people are") + " ahead of you.";
}

// each picker option's badge by where its model is, failed or offline ones disabled
function badges() {
  for (const pick of $("picker").querySelectorAll(".pick")) {
    const name = pick.querySelector("input").value;
    const want = models[name] || {};
    const soon = want.eta_s == null ? "" : "about " + Math.max(1, want.eta_s) + " s";
    let kind = want.where || "";
    let badge = "";
    if (want.ready) [kind, badge] = ["device", "Ready"];
    else if (switching && name === model)
      [kind, badge] = ["switching", "Starting" + (soon && ", " + soon)];
    else if (kind === "ram") badge = "Ready in " + soon;
    else if (kind === "refilling") badge = "Loading" + (soon && ", ready in " + soon);
    else if (kind === "failed") badge = "Unavailable";
    const node = pick.querySelector(".pick-badge");
    if (node.textContent !== badge) node.textContent = badge;
    node.dataset.badge = kind;
    pick.querySelector("input").disabled = kind === "failed" || worker === "offline";
  }
}

// text set only on change, so nothing re-announces
function put(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}

// status pill, starter card, empty chat and composer, from state
function render() {
  const state = session ? session.state : "none";
  const held = state === "queued" || state === "active";
  const active = state === "active";
  const open = active && worker === "ready" && !streaming && left > 0;
  let line = "";
  if (state === "queued") line = "Number " + session.place + " in line";
  if (active) line = streaming ? "Generating" : "Your turn";
  if (WAITS[worker]) line = line ? line + ", " + WAITS[worker].toLowerCase() : WAITS[worker];
  else if (!line) line = ahead ? "Busy, " + ahead + " ahead" : "Ready";
  $("status-state").textContent = line;
  const look = active && streaming ? "generating" : held ? state : "ready";
  document.body.dataset.state = WAITS[worker] ? worker : look;
  const shown = rate ?? (active ? speed : null);
  $("status-rate").hidden = shown === null;
  $("status-rate").textContent = shown === null ? "" : num(shown, 2) + " tok/s";
  if (model) put("model-name", model);
  $("model-on").hidden = worker === "offline";
  $("status-timer").hidden = left === null;
  $("status-timer").textContent =
    left === null ? "" : Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") + " left";
  // the starter card, until the chat opens
  const card = cardLine(state);
  $("starter").hidden = active;
  $("starter-note").hidden = !note;
  put("starter-note", note);
  $("welcome-lead").hidden = messages.childElementCount > 0;
  put("starter-line", card);
  $("picker").hidden = held || checking;
  badges();
  $("check").hidden = !checking;
  $("start-button").hidden = held || checking;
  $("start-button").ariaDisabled = !!BLOCKS[worker] || !loaded;
  $("leave-button").hidden = state !== "queued";
  // the empty chat and composer, once it opens
  $("samples").hidden = !active || messages.childElementCount > 0;
  for (const sample of $("sample-list").children) sample.ariaDisabled = !open;
  $("composer").hidden = !active;
  $("meter").hidden = !active;
  input.readOnly = !open;
  $("send-button").ariaDisabled = !open;
  $("notice").hidden = !active || !note;
  put("notice-text", active ? note : "");
  const quiet = cardLine(state, true);
  put("announce", active ? STARTED : note ? note + " " + quiet : quiet);
  // one pending focus move, once its target shows
  if (aim) {
    aim.focus({ preventScroll: true });
    aim = null;
    pinned = true;
  }
  // the card or chat end stays in view as it grows
  follow();
}

// a session view, focus moving to the composer once active
function update(view) {
  const was = session && session.state;
  session = view;
  left = view.state === "active" ? view.left : null;
  eta = view.state === "queued" ? view.eta_s : null;
  if (view.state === "ended") finish(view.reason);
  else if (was !== "active" && view.state === "active") aim = input;
}

// an ended chat or line: its reason, and Start chat again
function finish(reason) {
  note = ENDINGS[reason] || "This chat ended.";
  sid = session = left = null;
  aim = $("start-button");
}

async function poll() {
  const asked = sid;
  try {
    const query = asked ? "?sid=" + encodeURIComponent(asked) : "";
    const timeout = AbortSignal.timeout(10000);
    const status = await (await api("/api/status" + query, null, timeout)).json();
    worker = status.worker;
    ahead = status.ahead;
    model = status.model;
    switching = status.switching;
    models = status.models;
    rate = status.tok_s;
    // the active model stays chosen until the visitor picks
    for (const pick of $("picker").querySelectorAll("input"))
      if (!picked && pick.value === model) pick.checked = true;
    // a held sid the relay no longer knows: a plain ending
    if (asked && asked === sid && !status.session) finish();
    else if (asked && asked === sid) update(status.session);
  } catch (error) {
    worker = error.status === 429 ? "limited" : "offline";
    models = {};
    rate = null;
  }
  render();
}

async function loop() {
  await poll();
  setTimeout(loop, 2000);
}

setInterval(() => {
  if (left > 0) left -= 1;
  if (eta > 0) eta -= 1;
  render();
}, 1000);

// on Turnstile load: Start chat may run the check
function turnstileReady() {
  loaded = true;
  render();
}

// on the Turnstile script or widget failing: reload
function turnstileFailed() {
  checking = false;
  notice("The human check could not load. Please reload the page.");
}

// the Start chat button: the check, then a join
function startChat() {
  if (sid || checking || $("start-button").ariaDisabled === "true") return;
  note = "";
  checking = true;
  asking = false;
  aim = $("starter");
  render();
  try {
    if (widget !== null) turnstile.reset(widget);
    else
      widget = turnstile.render("#human-check", {
        sitekey: TURNSTILE_SITE_KEY,
        callback: join,
        "error-callback": checkFailed,
        "timeout-callback": checkFailed,
        "unsupported-callback": checkFailed,
        "before-interactive-callback": checkAsks,
        "refresh-expired": "manual",
        retry: "never",
        appearance: "interaction-only",
      });
  } catch {
    turnstileFailed();
  }
}

// the check wants a click: say so on the card
function checkAsks() {
  if (!checking || joining) return;
  asking = true;
  render();
}

// a failed, timed-out or unsupported check: Start chat again
function checkFailed() {
  if (checking && !joining) {
    checking = false;
    aim = $("start-button");
    notice("The human check did not pass. Please press Start chat to try again.");
  }
  return true; // tells Turnstile the error is handled
}

// a passed check: join, then a fresh transcript
async function join(token) {
  if (sid || !checking || joining) return;
  joining = true;
  asking = false;
  try {
    const view = await (await api("/api/join", { token, model: chosen() })).json();
    messages.replaceChildren();
    speed = null;
    context = emptied();
    gauge();
    sid = view.sid;
    update(view);
  } catch (error) {
    note = error.message;
    aim = $("start-button");
  }
  checking = joining = false;
  render();
}

// End chat and Leave line: leave the chat or the line
async function endChat() {
  if (streaming) streaming.abort();
  streaming = null;
  const ending = sid;
  finish(session && session.state === "queued" ? "line" : "left");
  render();
  await api("/api/leave", { sid: ending }).catch((error) => notice(error.message));
  // the line without our own place
  await poll();
}

// each SSE event of a fetch body, as [name, data]
async function* events(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const blocks = (buffer + value).split("\n\n");
    buffer = blocks.pop();
    for (const block of blocks) {
      const name = /^event: (.*)$/m.exec(block);
      const data = /^data: (.*)$/m.exec(block);
      if (name && data) yield [name[1], JSON.parse(data[1])];
    }
  }
}

// thinking and answer of the reply text so far
function split(raw) {
  const open = raw.indexOf("<think>");
  const close = raw.indexOf("</think>");
  const start = open >= 0 ? open + 7 : 0;
  if (close >= 0) return [raw.slice(start, close).trim(), raw.slice(close + 8).trim()];
  if (open < 0) return ["", raw];
  const thinking = raw.slice(start);
  // hold back a "</think>" still arriving
  const hold = [7, 6, 5, 4, 3, 2, 1].find((n) => thinking.endsWith("</think>".slice(0, n))) || 0;
  return [thinking.slice(0, thinking.length - hold).trim(), ""];
}

// transcript rows, following unless scrolled up
function follow() {
  if (pinned) transcript.scrollTop = transcript.scrollHeight;
}

transcript.addEventListener("scroll", () => {
  pinned = transcript.scrollTop + transcript.clientHeight >= transcript.scrollHeight - 48;
});

function addMessage(text) {
  const msg = clone("tpl-message");
  msg.querySelector(".bubble").textContent = text;
  messages.append(msg);
  render();
  return msg;
}

// a finished reply's footer, from its done event
function footer(done) {
  const row = clone("tpl-reply-footer");
  const [tokens, rate] = row.querySelectorAll(".reply-value");
  tokens.textContent = num(done.new_tokens);
  rate.textContent = done.tok_s ? num(done.tok_s, 2) : "";
  rate.parentElement.hidden = !done.tok_s;
  return row;
}

// a new chat's meter: nothing counted yet
function emptied() {
  const counts = { position: 0, prompts: 0, thinking: 0, responses: 0 };
  return { size: CONTEXT, reserve: RESERVE, ...counts };
}

// the context meter: each kind's share of the cache
function gauge() {
  const { size, reserve, position, prompts, thinking, responses } = context;
  const parts = {
    template: position - prompts - thinking - responses,
    prompts,
    thinking,
    responses,
    reserve,
  };
  for (const part of $("meter-bar").children) {
    const tokens = parts[part.dataset.kind];
    part.hidden = !tokens;
    part.style.flexBasis = (100 * tokens) / size + "%";
  }
  for (const key of $("meter-legend").children) {
    key.querySelector(".meter-value").textContent = kilo(parts[key.dataset.kind]);
  }
  put("meter-label", "Context: " + kilo(position) + " / " + kilo(size) + " tokens");
}

// a reply's counts into the meter, from its done
function counted(done) {
  context.size = done.cache_len;
  context.reserve = done.reserve;
  context.position = done.position;
  context.prompts += done.prompt_tokens;
  context.thinking += done.think_tokens;
  context.responses += done.answer_tokens;
  gauge();
}

// markdown: an answer's blocks and spans, built as nodes, never HTML
const FENCE = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const HEADING = /^\s*(#{1,6})\s+(.*)$/;
const QUOTE = /^\s*>\s?/;
const QUOTE_MAX = 8; // quotes nested deeper stay text
const MATH = /^\s*(\$\$|\\\[)/; // a display math block's opening
// code, link, bold, italic, then display and inline math
const SPAN =
  /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|\*\*(.+?)\*\*|__(.+?)__|(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])|(?<!\w)_(?![\s_])(.+?)(?<![\s_])_(?!\w)|\$\$(.+?)\$\$|\\\[((?:(?!\\[[\]]).)+?)\\\]|\\\(((?:(?!\\[()]).)+?)\\\)|(?<!\\)\$(?![\s$])((?:\\.|[^$\\])+?)(?<!\s)\$(?!\d)/g;

function tag(name, text, cls) {
  const node = document.createElement(name);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

// math commands as characters: symbols, then Greek letters
const SYMBOLS = new Map(
  Object.entries({
    times: "\u00d7",
    cdot: "\u00b7",
    div: "\u00f7",
    pm: "\u00b1",
    mp: "\u2213",
    le: "\u2264",
    leq: "\u2264",
    ge: "\u2265",
    geq: "\u2265",
    neq: "\u2260",
    ne: "\u2260",
    approx: "\u2248",
    equiv: "\u2261",
    infty: "\u221e",
    sum: "\u2211",
    prod: "\u220f",
    int: "\u222b",
    partial: "\u2202",
    in: "\u2208",
    notin: "\u2209",
    forall: "\u2200",
    exists: "\u2203",
    mid: "\u2223",
    "|": "\u2016",
    cup: "\u222a",
    cap: "\u2229",
    subset: "\u2282",
    subseteq: "\u2286",
    implies: "\u27f9",
    iff: "\u27fa",
    varepsilon: "\u03b5",
    circ: "\u2218",
    to: "\u2192",
    rightarrow: "\u2192",
    leftarrow: "\u2190",
    Rightarrow: "\u21d2",
    ldots: "\u2026",
    dots: "\u2026",
    cdots: "\u22ef",
    quad: " ",
    qquad: " ",
  }),
);
"alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho - sigma tau upsilon phi chi psi omega"
  .split(" ")
  .forEach((name, i) => {
    if (name === "-") return; // the final sigma's place
    SYMBOLS.set(name, String.fromCharCode(0x3b1 + i));
    SYMBOLS.set(name[0].toUpperCase() + name.slice(1), String.fromCharCode(0x391 + i));
  });
const BOLD = new Set(["mathbf", "boldsymbol", "textbf", "bm"]);
const TEXT = new Set(["text", "textrm", "mathrm", "mbox"]);
const ACCENTS = new Set(["mathbb", "mathcal", "hat", "vec", "bar", "overline", "operatorname"]);
const SKIP = new Set(["left", "right", "displaystyle", "big", "Big", "bigl", "bigr", "limits"]);
const ESCAPES = new Set(["{", "}", "$", "%", "#", "&", "_"]);
const MATH_DEPTH = 16; // groups nested deeper stay text
const COMMAND = /\\([a-zA-Z]+|[^a-zA-Z]?)/y;

// a math source into parent, as text, sup, sub and bold nodes
function tex(parent, src, depth = 0) {
  let i = 0;
  // the next argument: a braced group, a command, or one character
  const arg = () => {
    while (src[i] === " ") i++;
    if (src[i] === "\\") {
      COMMAND.lastIndex = i;
      const m = COMMAND.exec(src);
      i += m[0].length;
      return m[0];
    }
    if (src[i] !== "{") return src[i++] || "";
    const start = ++i;
    for (let open = 1; i < src.length; i++) {
      if (src[i] === "\\") i++;
      else if (src[i] === "{") open++;
      else if (src[i] === "}" && !--open) return src.slice(start, i++);
    }
    return src.slice(start);
  };
  // an argument as math inside node, then node into parent
  const into = (node, part) => {
    if (depth < MATH_DEPTH) tex(node, part, depth + 1);
    else node.append(part);
    parent.append(node);
  };
  // a fraction part, in parentheses unless one term
  const part = (piece) => {
    if (/^[\w.]*$/.test(piece)) return into(tag("span"), piece);
    parent.append("(");
    into(tag("span"), piece);
    parent.append(")");
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "^" || c === "_") {
      i++;
      into(tag(c === "^" ? "sup" : "sub"), arg());
    } else if (c === "{") into(tag("span"), arg());
    else if (c === "}" || c === "&") i++;
    else if (c !== "\\") {
      const next = src.slice(i).search(/[\\^_{}&]/);
      const end = next < 0 ? src.length : i + next;
      parent.append(src.slice(i, end));
      i = end;
    } else {
      COMMAND.lastIndex = i;
      const name = COMMAND.exec(src)[1];
      i = COMMAND.lastIndex;
      if (SYMBOLS.has(name)) parent.append(SYMBOLS.get(name));
      else if (/^(d|t)?frac$/.test(name)) {
        part(arg());
        parent.append("/");
        part(arg());
      } else if (name === "sqrt") {
        if (src[i] === "[") {
          const close = src.indexOf("]", i);
          const index = close < 0 ? src.slice(i + 1) : src.slice(i + 1, close);
          i = close < 0 ? src.length : close + 1;
          into(tag("sup"), index);
        }
        parent.append("\u221a(");
        into(tag("span"), arg());
        parent.append(")");
      } else if (BOLD.has(name)) into(tag("strong"), arg());
      else if (TEXT.has(name)) parent.append(arg());
      else if (ACCENTS.has(name)) into(tag("span"), arg());
      else if (name === "boxed") into(tag("span", undefined, "math-boxed"), arg());
      else if (name === "begin" || name === "end") arg();
      else if (SKIP.has(name)) {
        if (src[i] === ".") i++; // an empty delimiter
      } else if (name === "\\") parent.append(tag("br"));
      else if (ESCAPES.has(name)) parent.append(name);
      else if (/^[,;: ]$/.test(name)) parent.append(" ");
      else if (name !== "!") parent.append(name);
    }
  }
}

// math as a styled span, or a block for display math
function math(src, display) {
  const node = tag(display ? "div" : "span", undefined, display ? "math math-block" : "math");
  tex(node, src.trim());
  return node;
}

// one line's spans into parent, as text nodes and tags
function spans(parent, text) {
  let at = 0;
  for (const m of text.matchAll(SPAN)) {
    parent.append(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1]) parent.append(tag("code", m[1]));
    else if (m[2]) parent.append(m[2] + " (" + m[3] + ")");
    else if (m[8] || m[9]) parent.append(math(m[8] || m[9], true));
    else if (m[10] || m[11]) parent.append(math(m[10] || m[11]));
    else {
      const node = tag(m[4] || m[5] ? "strong" : "em");
      spans(node, m[4] || m[5] || m[6] || m[7]);
      parent.append(node);
    }
  }
  parent.append(text.slice(at));
}

// a fenced block: its language label, then the code as text
function fenced(lang, code) {
  const block = tag("div", undefined, "code");
  if (lang) block.append(tag("div", lang, "code-lang"));
  block.appendChild(tag("pre")).append(tag("code", code));
  return block;
}

// an answer's text as a fragment, an unclosed fence running to the end
function markdown(text, depth = 0) {
  const root = document.createDocumentFragment();
  const lines = text.split("\n");
  let lists = []; // open lists, as [indent, ul or ol]
  let para = null; // the element a text line continues
  // a block's parent at its indent: a list item, or the root
  const host = (indent) => {
    while (lists.length && lists.at(-1)[0] >= indent) lists.pop();
    return lists.length ? lists.at(-1)[1].lastElementChild : root;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const indent = line.search(/\S/);
    const open = para; // only text lines and items keep it
    para = null;
    let m;
    if (indent < 0) continue;
    if ((m = FENCE.exec(line))) {
      const close = new RegExp("^\\s*" + m[2] + m[2][0] + "*\\s*$");
      const body = [];
      while (++i < lines.length && !close.test(lines[i]))
        body.push(lines[i].replace(/^\s*/, (s) => s.slice(indent)));
      host(indent).append(fenced(m[3], body.join("\n")));
    } else if (RULE.test(line)) host(indent).append(tag("hr"));
    else if ((m = ITEM.exec(line))) {
      const name = /\d/.test(m[2]) ? "OL" : "UL";
      host(indent + 1);
      if (lists.at(-1)?.[0] !== indent || lists.at(-1)[1].tagName !== name) {
        const list = host(indent).appendChild(tag(name));
        if (parseInt(m[2]) > 1) list.start = parseInt(m[2]);
        lists.push([indent, list]);
      }
      para = lists.at(-1)[1].appendChild(tag("li"));
      spans(para, m[3]);
    } else if ((m = HEADING.exec(line))) {
      spans(host(indent).appendChild(tag("h" + Math.min(m[1].length, 3))), m[2]);
    } else if ((m = MATH.exec(line))) {
      // display math runs to its closing, else to a blank line
      const shut = m[1] === "$$" ? "$$" : "\\]";
      let body = line.slice(m[0].length);
      let end = body.indexOf(shut);
      while (end < 0 && (lines[i + 1] || "").trim()) {
        const from = body.length + 1; // only the added line
        body += "\n" + lines[++i];
        end = body.indexOf(shut, from);
      }
      host(indent).append(math(end < 0 ? body : body.slice(0, end), true));
      const rest = end < 0 ? "" : body.slice(end + shut.length);
      if (rest.trim()) lines.splice(i + 1, 0, rest);
    } else if (depth < QUOTE_MAX && QUOTE.test(line)) {
      const quoted = [line.replace(QUOTE, "")];
      while (QUOTE.test(lines[i + 1] || "")) quoted.push(lines[++i].replace(QUOTE, ""));
      const quote = host(indent).appendChild(tag("blockquote"));
      quote.append(markdown(quoted.join("\n"), depth + 1));
    } else {
      para = open || host(indent).appendChild(tag("p"));
      if (open) para.append(tag("br"));
      spans(para, line.trim());
    }
  }
  return root;
}

// one turn: the visitor's message, then the streamed reply
async function send() {
  const text = input.value.trim();
  if (!text || $("send-button").ariaDisabled === "true") return;
  input.value = "";
  addMessage(text);
  const msg = clone("tpl-reply");
  const think = msg.querySelector(".think");
  const answer = msg.querySelector(".answer");
  messages.append(msg);
  let raw = "";
  let folded = false;
  let pending = null; // the answer's next render, as a timer
  // the answer as markdown, redrawn at most every 100 ms or per line
  const draw = () => {
    clearTimeout(pending);
    pending = null;
    answer.replaceChildren(markdown(split(raw)[1]));
    follow();
  };
  streaming = new AbortController();
  try {
    pinned = true;
    render();
    follow();
    const reply = await api("/api/send", { sid, text }, streaming.signal);
    for await (const [name, data] of events(reply.body)) {
      if (name === "delta") {
        raw += data;
        const [thinking, said] = split(raw);
        think.hidden = !thinking;
        think.querySelector(".think-text").textContent = thinking;
        if (data.includes("\n")) draw();
        else pending = pending || setTimeout(draw, 100);
        answer.hidden = !said && thinking !== "";
        // the thinking folds once the answer starts
        if (said && !folded) {
          think.open = false;
          folded = true;
        }
        follow();
      } else if (name === "done") {
        speed = data.tok_s || speed;
        msg.append(footer(data));
        counted(data);
      } else if (name === "error") {
        notice(says(data));
      }
    }
  } catch (error) {
    if (error.name !== "AbortError") notice(error.message);
  } finally {
    streaming = null;
  }
  draw();
  if (!raw) msg.remove();
  msg.dataset.streaming = "false";
  follow();
  await poll();
  // focus lost to a hidden sample
  if (session && document.activeElement === document.body) input.focus();
}

// theme: the head script sets it and owns THEME_KEY
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $("theme-toggle").setAttribute("aria-pressed", theme === "dark");
}

function flipTheme() {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  setTheme(theme);
  localStorage.setItem(THEME_KEY, theme);
}

$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  send();
});
// a sample sends at once
$("sample-list").addEventListener("click", (e) => {
  const sample = e.target.closest(".sample");
  if (!sample || sample.ariaDisabled === "true") return;
  input.value = sample.textContent;
  send();
});
$("start-button").addEventListener("click", startChat);
$("picker").addEventListener("change", () => {
  picked = true;
  render();
});
$("leave-button").addEventListener("click", endChat);
$("end-button").addEventListener("click", endChat);
$("theme-toggle").addEventListener("click", flipTheme);
// a closed tab leaves, a back/forward-cached one stays
addEventListener("pagehide", (e) => {
  if (e.persisted || !sid) return;
  const body = JSON.stringify({ sid });
  const headers = { "Content-Type": "application/json" };
  fetch(RELAY_URL + "/api/leave", { method: "POST", keepalive: true, headers, body });
});

setTheme(document.documentElement.dataset.theme);
gauge();
loop();
