# LaTeX math rendering in chat

How assistant messages typeset LaTeX math (issue #361) without weakening
the bounded-rendering invariants from #331/#335/#345 or the transcript
invariants in `docs/transcript-list.md`. Status: implemented in the Stage 3 PR for #361 (this doc's design,
revised after independent review findings F1–F10, then N1–N6). Shipping
still requires the gates in "Acceptance criteria" to pass on that PR;
verification of the shipped build remains open on #361.

## Problem

On v0.4.33 a reply containing display math (a multi-line Bayes fraction
between `\[` and `\]` on their own lines) renders as literal `[` / `]`
lines plus raw TeX commands. There is no math renderer in the app at all:
no KaTeX, MathJax, or WebView dependency in `package.json`. Equation-heavy
answers are effectively unreadable on a narrow screen. The model output is
well-formed; this is a client rendering gap.

## Current state (main `5bb69b7`, v0.4.33)

- Chat markdown is `react-native-marked` 8.0.0 wrapped by
  `src/components/markdown/Markdown.tsx` (`CustomRenderer`): bounded text
  (`MAX_TEXT_CHARS = 2000`, #335), block windowing
  (`MAX_INITIAL_VIEWS = 300`, #345), 32 Ki fence-aware chunks
  (`src/lib/markdown-chunks.ts`, #331), inside the inverted FlatList
  transcript (`app/session/[id].tsx`).
- react-native-marked's Parser switches on a fixed token-type set; unknown
  tokens render `null`. There is no custom-token extension point, so math
  segmentation must happen **outside/before** that parser, and the result
  must re-enter as ordinary elements. It also means math content must never
  reach the marked lexer: `_`, `*`, and backticks inside TeX would lex as
  emphasis/codespans, and `\(` loses its backslash to escape handling —
  exactly the reported symptom.
- `react-native-svg` 15.15.1 is already a dependency. RN 0.81.5, Expo 54,
  Fabric (`newArchEnabled=true`), Hermes. `applicationId
  cc.agentlabs.opencode` must never change.
- Copy paths read raw strings, never rendering. `MessageTextSheet` shows
  and copies the raw message text; that stays raw and unchanged. The
  bubble's copy model is visible buttons — a "Select text" chip in the
  header (`MessageBubble.tsx`, which explicitly rejects bubble-wide
  long-press: it competed with code-block scrolling and text selection)
  and a visible Copy button on `CodeBlock`. There is no long-press-copy
  convention to inherit.
- **Scope is assistant text parts only.** `Markdown` is used solely for
  assistant text in `MessageBubble.tsx`. Reasoning (`ReasoningBlock.tsx`)
  and tool/activity text (`ActivityGroup.tsx`) render as plain
  `chunkText` `<Text>`; user messages render through `LinkifiedText`; the
  retained tail of a truncated part renders as plain `TailText`. Math in
  those surfaces stays raw in v1 — recorded as a residual on #361, not
  silently implied covered.

## Decision summary

| Question | Decision |
|---|---|
| Engine | MathJax (`@mathjax/src` 4.1.3, Apache-2.0) TeX input → SVG output, pure JS, offline. Packages: `base` + `ams` + `textmacros` + `boldsymbol` only (boldsymbol added in the #361 follow-up below). Line-breaking disabled via the SVG output option `new SVG({fontCache: 'local', linebreaks: {inline: false}})` — otherwise MathJax splits one formula into multiple `<svg>` segments joined by `<mjx-break>` (probe: a long inline formula at narrow container width gave 61 `<svg>`/120 breaks by default, 1 `<svg>` with the option). |
| SVG rendering | Parse MathJax's SVG string through our own allowlist parser into a node tree; render with `react-native-svg` elements. No `SvgXml` on untrusted-shaped strings, no WebView. Unknown element or invalid attribute value rejects the whole formula to fallback (fail closed). |
| Segmentation | Pure pre-splitter per 32 Ki chunk replaces each accepted math span with a short private-use placeholder before marked lexes; a recursive tree transform after `useMarkdown` swaps placeholders for math elements. Caps are enforced in the splitter **before** substitution; a per-part budget is threaded across chunks and math fences in document order. |
| Delimiters | `\[...\]`, `$$...$$`, `\(...\)`, strict inline `$...$`, and ` ```math ` / ` ```latex ` / ` ```tex ` fences (backtick or tilde, display). |
| Native code | No native code change, no new permission, no `applicationId` change. JS-only change; shipping it still needs the normal JS-only AAB rebuild. |
| Loading | Lazy `require` of the engine on first math segment; chats without math never parse/execute it. Every typeset mount — first conversion, cache hit, and conversion-completion swap alike — goes through one view-budgeted mount queue (≤300 granted nodes/frame, single formula ≤600 alone), never synchronously in a mount commit (N1 mechanism, below). |
| Failure | An in-budget formula that is invalid or rejected at conversion/parse renders its source as styled mono text (delimiters included), copyable. Over-cap/over-budget spans are never substituted and render as ordinary markdown text — exactly as today. Never blank, never MathJax error text. |
| Bundle gate | Implementation PR must measure and stay within: AAB delta ≤ 1.0 MB, JS artifact delta ≤ 2.5 MB, same-commit before/after (route and artifact defined under Acceptance 4). Over gate = trim packages or stop and re-decide. |

Spike evidence behind the engine choice (lead spike, scratch
`~/workspace/opencode-361/spike/`, `probe.mjs`/`probe2.mjs`, re-runnable):
`@mathjax/src` 4.1.3 with TeX input (`base+ams+newcommand+textmacros+
noundefined`) → SVG via `liteAdaptor` works in plain JS, offline,
path-only glyphs, `fill=currentColor`, width/height in `ex`, `viewBox`
present, internal `<use>` hrefs (`#MJX-...`), and a `vertical-align`
style on the `<svg>` (e.g. `-0.798ex`, `-1.577ex` — observed, not
inferred). Ordinary formulas carry `x`, `y`, and `stroke-width`
attributes, so the allowlist must include them. With only
`base+ams+textmacros`, `\def`, `\let`, `\newcommand`, `\href`, `\color`,
`\require`, `\unicode`, `\bbox`, `\class`, `\style`, `\cssId`, and
`\enclose` are all undefined-control-sequence `merror` nodes
(probe-verified) — no script, image, or external href is emitted (a URL
appears only in a `data-latex` attribute, which our parser drops).
Engine output is wrapped: `<mjx-container class="MathJax" jax="SVG"
overflow="overflow">` around the single `<svg>`, and the dropped
`data-latex` echoes raw TeX — `a<b` verbatim, `&` as `&amp;`
(probe-verified) — which fixes the parser's input contract below.
`\DeclareMathOperator` is reachable via `ams` and benign (defines an
operator name; bounded by `maxMacros` below). `\rule{500em}{500em}`
yields 1131ex dimensions, so dimension caps are mandatory. Invalid TeX
and unknown commands yield a detectable `merror` node. Node density is
~2 nodes/TeX char for glyph-dense input (499-char inline → 1,004 nodes
with line-breaking off; a 32-char fraction → 44; all-distinct glyphs →
2.92/char including `<defs>` paths), which drives the view estimator
below. 100 conversions of an integral formula took 281 ms in desktop
Node (~2.8 ms each; Hermes will be slower — budget below).
esbuild-minified bundle of that subset: 1,379,135 bytes (481,016 gzip)
— but Metro does not tree-shake like esbuild, so that number does not
transfer; the shipped package set also drops `newcommand`/`noundefined`.
The implementation re-measures under Metro; the gate above is the
contract, not the spike number.

## Delimiter spec

The splitter (`src/lib/math-segments.ts`, pure, no RN imports) scans one
32 Ki markdown chunk in a single pass. Signature:
`segmentMath(chunk, budget) → {text, segments, fences, budgetLeft, marker}`.
Each **accepted** math span is replaced in `text` by a placeholder
`\uE000<index>\uE001`; `segments[index] = {tex, source, display}` where
`source` is the exact original slice including delimiters (fallback +
copy use it verbatim) and `display` records the delimiter kind. Math
fences are not substituted (they render via `CustomRenderer.code()`
below) but the splitter records them in `fences` in document order —
each verdict is `{language, body}` with the normalized language and the
exact fence body — and charges them against the same budget. If the chunk already contains
`\uE000`, the marker grows by one `\uE000` until absent, so placeholders
can never collide with user text. The grown marker is returned in the
signature above; every consumer (renderer binning, transform, charged
length) uses the returned marker and never assumes a single `\uE000`.

Caps are checked **in the splitter, before substitution** (see Security
for values): a span that exceeds the per-formula cap or the remaining
budget is left in the text as source and creates no segment — so
`$x$` repeated thousands of times creates at most 64 segments, not
thousands, and the excess renders as ordinary markdown text (status
quo, lossless). Only in-budget segments get placeholders; only they can
reach the mono fallback.

| Form | Display or inline | Rules |
|---|---|---|
| `\[ ... \]` | Display kind | May span lines and blank lines. `\]` escaped as `\\]` does not close. First unescaped `\]` closes. Empty/whitespace-only content is literal (both delimiters consumed as text). |
| `$$ ... $$` | Display kind | May span lines/blank lines. Empty (`$$$$`) or whitespace-only (`$$ $$`) is literal, both delimiter pairs consumed as text. |
| `\( ... \)` | Inline | May span single newlines, not blank lines. Empty/whitespace-only is literal. |
| `$ ... $` | Inline, strict (below) | Single line only. |
| math fence | Display | Backtick or tilde fence (≥3 markers); info string's first token, lowercased, is `math`, `latex`, or `tex` (` ```Math `, `~~~math`, ` ```math title ` all count). Handled in `CustomRenderer.code()` by language tag, not substituted; the chunk splitter already keeps fences intact. Body is the TeX; no delimiters inside needed. |

Block vs inline **layout** is decided at transform time, not by line
position: a display-kind segment that is the sole content (ignoring
whitespace-only strings) of a paragraph in a block context, or the sole
content of a tight list item, becomes a centered `MathBlock`; anywhere
else — mid-sentence, table cell, heading, link/strong/em — it renders
inline-sized in the text flow. So `> $$x$$` and `- $$x$$` typeset as
blocks inside the quote/item, while `text $$x$$ text` stays in flow.
Hoisting a mid-sentence display pair out of its ancestors is a
deliberate non-goal. Conversion `display` flag = block layout only.

Context is tagged explicitly, never inferred from element type —
paragraph, blockquote, and list item all render as plain `View`s in
react-native-marked, so they are indistinguishable after the fact.
`CustomRenderer` overrides `paragraph()`, `blockquote()`, and
`listItem()`: each calls `super`, then `cloneElement`s the returned
element with a marker prop (`mathContext: 'paragraph' | 'blockquote' |
'listItem'`, all other props preserved; the harness asserts the base
methods return single elements). The transform walks with an ancestor
context stack built from these markers: a paragraph is block context
iff its nearest tagged ancestor is blockquote/listItem or it has none
(top level); a paragraph inside a table cell or heading/link/strong/em
ancestor is not. Tight list items have no paragraph — the item's inline
children are the content — so sole-content detection applies to the
`listItem` element directly; loose items go through their paragraph.
Blockquote/list display-alone (tight and loose) are fixtures.

### Inline `$...$` false-positive rules

`$` is currency and shell syntax far more often than math in this app's
traffic (prices, `$HOME`, command output). All rules must pass:

- Opener: previous char is start, whitespace, one of `([{'"*_>:=;-/+`,
  or the closer of an immediately preceding accepted segment
  (`$x$$y$` is two formulas); next char is not whitespace and not `$`.
  Content starting with a digit is allowed only if the digit run is
  immediately followed by a letter (`$5x + 3$`) or the content contains
  a TeX signal (`\`, `^`, `_`, `{`, `=`, `<`, `>`) before the closer
  (`$5x^2$`). A digit run followed by space, `.`/`,` decimal/grouping,
  or the closer reads as money and never opens (`$5`, `$5.00`).
- Closer: previous char is not whitespace and not one of `+-/=<>,.;:`;
  next char is not alphanumeric (kills `$5-$10`: the second `$` is
  followed by a digit). Content is non-empty, single-line, contains no
  unescaped `$`, and does not start or end with an operator.
- Resync: the first unescaped `$` on the line is the only closer
  candidate. If any rule fails, the opener is literal and scanning
  resumes one char past it — so `$5 and $x^2$` still typesets the second
  pair, and `$a $b$ c$` typesets `$b$`. An unclosed opener is literal
  the same way. For `\(`, `\[`, `$$`: first closer candidate only; on
  empty/whitespace-only content both delimiters are consumed as literal
  text (so `$$ $$ and $$x$$` cannot re-pair the middle `$$` with the
  last), otherwise a failed candidate leaves the opener literal and
  scanning resumes past it.
- Worked non-matches: "costs $5 and $10" (closer preceded by space),
  "$5, $10 and $20" (same), "price $5.00, tax $0.50" (same, plus digit
  rule), "$HOME and $PATH" (closer preceded by space), "$HOME/$PATH"
  (content `HOME/` ends with an operator). Worked matches: `$x^2$`,
  `$E = mc^2$`, `($\alpha$)`, `$5x + 3$`, `**$x^2$**`, `-$x^2$`,
  `x=$y$`, `result:$x$`.
- Residual accepted risk: a prose pair like "the $x$ factor" is math by
  intent anyway; "pay $x and $y" (variables as prices) will typeset — it
  reads the same either way. Anything the rules reject renders exactly
  as today, so a false negative costs nothing over status quo.

### Exclusion zones and escapes

The splitter never segments inside: fenced code blocks (``` / ~~~,
except the math-fence languages above, which it records for `code()`),
inline code spans (matched backtick runs), link/image destinations
(`[text](dest)` — a `$` in a URL is not math), whole image constructs
including alt text (`![alt](dest)`, `![alt][ref]` — alt reaches the
`alt` prop as a plain string, so a placeholder there could never
transform; alt math stays source), reference-link destinations
(`[text][ref]`, `[text][]`) and reference definitions
(`[ref]: dest "title"` lines, destination and title), autolinks
(`<https://...>`), bare URL runs (`https://…`/`www.…` up to whitespace —
so math written immediately after a bare URL with no separator is part
of the URL run and stays source; math after a space typesets), and
indented code blocks (≥4 spaces after a blank line). Link *text* may
contain math (`[$x^2$](url)`, `[$x^2$][ref]` typeset inside the link).
`\$`, `\(`, `\[` are escapes: the splitter consumes the pair as literal
and leaves it for marked's escape handling, which renders the literal
character — so `\$5` is a literal price, always. `\\` is an escaped
backslash: the splitter consumes that pair and resumes after it, so
`\\$x$` renders a literal backslash followed by typeset math (fixture),
while `\\(x\\)` stays literal parentheses. Either way nothing is lost. Unclosed delimiters (including a formula still
streaming) are literal text until the closer arrives; there is no
speculative rendering and no error state mid-stream.

One bounded loss: segmentation runs per 32 Ki chunk (so #331 chunking is
untouched), therefore a formula straddling a chunk boundary in a >32 Ki
message renders as raw source in both chunks — lossless, never wrong,
and unreachable for ordinary messages. A math fence straddling a
boundary is closed/reopened by the chunk splitter like any fence; each
half is charged and judged on its own body (typically `merror` →
fallback or `CodeBlock`), never typeset as a joined whole. Recorded as
a residual on #361, not a new issue.

### Placeholder atomicity (#335/#284 interaction)

A placeholder must survive #335 binning and #284 linkification whole —
a hard split at 2,000 chars would orphan its halves and silently lose
the formula, and `links.ts`'s `URL_RUN` charset would swallow a
placeholder adjacent to a bare URL into the href. Mechanisms, all
specified, none left to chance:

- `CustomRenderer`'s binning is placeholder-aware, and **every** length
  decision uses charged length, never raw `.length`: a placeholder is
  an atomic leaf charged at its segment's **source length** (capped at
  `MAX_TEXT_CHARS`) — the fallback worst case — via one
  `chargedLength(text, segments, marker)` helper (plain runs at face
  value, placeholder = source length). It replaces `.length` in
  `plainText`'s string branch, `link`'s string branch, `splitNode`
  (string and element-children paths), and `visibleTextLength` (hence
  `binLeaves`/`boundedText`); `heading`/`strong`/`em`/`del`/`codespan`
  inherit it because they all delegate to `plainText` (verified in
  `Markdown.tsx`), and the `bins.length <= 1` short-circuits in
  `boundedText`/`link` are then charged-length decisions too — a
  heading or link carrying a placeholder plus ~1,900 chars bins instead
  of passing as one oversized `<Text>` (fixtures). A bin boundary can
  only fall beside a placeholder, never inside it, and a fallback mono
  source can never push a `<Text>` measure past the #335 bound. Plain
  strings are chunked by a placeholder-aware wrapper that runs
  `chunkText` on the runs between placeholders and emits each
  placeholder whole. This applies on every path that chunks: paragraph
  bins, strong/em/link/heading text.
- `URL_RUN` in `src/components/markdown/links.ts` gains `\uE000\uE001`
  in its exclusion class, so linkification can never absorb a
  placeholder (defense in depth behind the bare-URL exclusion zone).
- Fail-safe: the transform never silently drops a marker. A placeholder
  whose index is valid but which arrives split or duplicated renders
  the segment's source as mono text; a stray marker char with no valid
  index is stripped. Orphan marker characters never reach a `<Text>`.

## Rendering pipeline

```mermaid
flowchart LR
  A[assistant text part] --> B[32 Ki fence-aware chunks #331]
  B --> C[math splitter per chunk, budget threaded in order]
  C --> D[react-native-marked useMarkdown]
  D --> E[recursive tree transform: placeholder to MathView/MathBlock]
  E --> F{mounted in #345 window?}
  F -- no --> G[element only, no conversion]
  F -- yes --> H{cache hit?}
  H -- yes --> Q[view-budgeted mount queue]
  H -- no --> I[frame-budgeted conversion queue]
  I --> K[MathJax TeX to SVG string]
  K --> L[allowlist SVG parser to node tree]
  L --> Q
  Q --> J[react-native-svg elements, ≤300 nodes/frame]
  K -- merror / over cap --> M[fallback: mono source text]
  L -- reject --> M
```

Integration points in `Markdown.tsx`: `Markdown` segments its shown
chunks in order, threading one budget across chunks (below), and passes
each chunk's segment table + marker + fence verdicts to
`MarkdownChunk` (and into `CustomRenderer`'s constructor, which needs
segment source lengths + marker for placeholder-aware binning and the
fence verdict queue for `code()`).
Revealing another chunk or streaming more text re-runs segmentation
from the first chunk, so earlier verdicts are stable; only a formula
whose chunk boundary moved can change verdict.
`MarkdownChunk` runs `useMarkdown` on the substituted text, then
transforms the element tree, then windows as today. The transform is
**recursive over `children` and the prop-carried trees** —
`BoundedTable`'s `header`/`rows` and `BoundedList`'s `li` are props, not
children, and math in a table cell or list item must typeset. Any
element whose string leaves contain a placeholder is rebuilt via
`cloneElement` with all original props preserved (style, `onPress`,
accessibility) and the string split around `MathView` elements; a
display segment that is a paragraph's sole content in a block context
replaces the paragraph with `MathBlock` (layout rules above). Keys are
assigned from segment index + tree path, stable for a given chunk text.

`MarkdownChunk`'s `flatten` (oversized-unit splitting) treats any node
containing a math element as **atomic**: it never descends into a
transformed `<Text>`'s children, which would emit bare strings as
window units (RN throws on text outside `<Text>`). An oversized
paragraph with inline math flattens to its #335 bins, each bin a unit.
A bin may still hold many formulas (a ≤2,000 charged-char bin fits ~9
dense 200-char inline formulas or 20 fractions), and `windowCount`
always shows the first unit — so units alone cannot bound the mount
batch. That is what the mount queue below bounds, uniformly for
paragraph bins, table header/cells, and list items.

`CustomRenderer.code()` gains one branch: normalized language
`math`/`latex`/`tex` **and** a matching in-budget fence verdict →
`MathBlock` with the fence body as TeX. Verdicts reach the renderer as
an ordered queue; identity is checked, not assumed: `code()` peeks the
queue head and consumes it only if the normalized language matches,
the body is ≤ the display cap, and the body exactly equals the
verdict's recorded body (one trailing newline stripped from both sides
— the harness pins what the Parser passes). Any mismatch drains the
queue for that chunk: that fence and every later math fence render as
ordinary `CodeBlock` — mono, copyable, fail closed, never a formula
attributed to the wrong fence. The queue is copied fresh per renderer
construction (`[...verdicts]`, index local to the instance): the
renderer is recreated when `theme.link` changes (theme toggle) or text
changes, and a shared mutable queue consumed by the first parse would
starve or misalign the second. `MathBlock`/
`MathView` elements carry marker props (`mathTex`, `mathDisplay`) so
`count-views.ts` can charge them (below); the marker check runs before
the `props.code` branch so a math block is never charged as code.

**Mount batch bound (N1): one view-budgeted mount queue for every
typeset mount.** A #335 bin can hold many formulas and `windowCount`
always shows the first unit, so a cache-warm recycle of a
multi-formula paragraph, table header, or list item would otherwise
mount up to ~5,000 host views in one commit; a conversion-time budget
does not save it, because cache hits bypass conversion and multiple
completions batch by time, not view count. Therefore no `MathView`
ever mounts its SVG tree synchronously — not on cache hit, not on
conversion completion. On mount it renders its source as mono text
(the fallback rendering, one `<Text>` per `chunkText` chunk) and
enqueues a mount request. A module-level queue in `math-engine.ts`
grants requests in mount order (FIFO) under a **per-frame node cap of
300** (`MAX_INITIAL_VIEWS`): each frame it grants the longest prefix
whose actual parsed node counts sum to ≤300 — a single formula over
300 (up to the 600-node parser cap) is granted alone in its frame —
and granted components swap source → SVG in that frame's commit
(React batches the grants; the commit mounts ≤300 math host views, or
one ≤600 formula). Conversion is folded into the same queue: a
cache-miss request first converts under an **8 ms per-frame JS budget**
(measured with `performance.now()`, yielding via
`requestAnimationFrame`), then its swap still waits for a node-cap
grant — completions never batch swaps by time. The initial window
commit mounts only text + source fallbacks, already bounded by
`count-views` charging full estimated math cost; each later commit
adds ≤300. This covers every container uniformly — paragraph bins,
table header and cells, list items, blockquotes — with no per-container
splitting logic. The cost is a brief source-text flash on cache-warm
recycle, draining at 300 nodes/frame (a typical window in one frame);
the emulator scroll proof asserts it is not a visible flicker loop and
formulas reappear typeset with no reconversion. Detach honesty: total
mounted views in a window stay within the charged window budget except
a first/multi-formula unit whose grants accumulated over frames —
detaching that row after full drain can exceed 300, the same class as a
user-expanded "Show more" window today; recorded as a residual.

Queue hygiene (N6): unmount drops a not-yet-started conversion request
and a not-yet-granted mount request (a conversion already running is
synchronous and finishes into the cache only; the swap is cancelled).
Pending requests are capped at 256 FIFO; beyond the cap the newest
request stays source until its next mount/render re-enqueues — bounded
memory, never a growing backlog from recycled rows. Results are cached
in a module-level LRU keyed by `display + tex` (64 entries; each entry
is the parsed node tree + dimensions, total cached SVG source capped
at 2 Mi chars, evicting oldest). The queue takes an injectable
scheduler (default `requestAnimationFrame`) so the harness drives
frames manually and asserts per-frame grants. Streaming re-renders
re-run splitter + marked parse + transform + view counting for all
shown chunks on every render (the parse already does this today; the
splitter is an O(n) scan and the transform O(elements)), but hit the
cache for every already-closed formula; only the newly closed tail
formula enqueues conversion. A live message mounts all units (existing
#345 live rule) — the queue still budgets conversion and swaps, so the
tail formula may lag a frame behind its source text, never blocks the
stream.

## Layout: inline, display, theme, scaling

**Inline.** The formula is an SVG view nested inside the paragraph
`<Text>`, sized from MathJax's `ex` dimensions: `px = ex × (fontSize/2)
× fontScale`, with body fontSize 15 (the existing `lightTheme.text`) and
`fontScale = PixelRatio.getFontScale()` capped at 2. Baseline alignment
comes from the `vertical-align` value MathJax puts in the SVG `style`
attribute (in `ex`, negative = descends below baseline; observed
`-0.798ex`/`-1.577ex` in the spike): the parser extracts that one
number, drops the rest of `style`, and the inline view is offset down
by the descent so the formula's baseline sits on the text baseline. A
tall inline formula (a fraction) grows its line height; that is correct
typesetting behavior, not a bug.

This is the design's main unknown: inline views inside `<Text>` on
Android/Fabric — whether the SVG mounts, wraps to the next line as one
unit, aligns to baseline with the offset above, and survives FlatList
cell recycling without tripping the #357 mount family. **It must be
proven on an emulator before the rest of the implementation is built on
it** (proof list below). Specified fallback if the proof fails: inline
segments render as their own left-aligned line at text size between the
surrounding text segments (paragraph split at the formula), display math
unchanged. That is readable and safe; true in-flow inline becomes a
residual on #361. Shipping display-only and leaving `\(...\)`/`$...$` raw
is explicitly not the fallback — the reporter asked for all four forms.

**Display.** Centered block, fontSize 17 equivalent, vertical margins
matching paragraph spacing (8). A formula wider than the bubble does not
shrink below readability and does not overflow the row: it sits in a
horizontal `ScrollView` (the `BoundedTable` pattern), centered when it
fits, scrollable when it does not, with no visible scrollbar chrome
beyond the platform default. Height is never scrolled; over-height
formulas hit the dimension cap and fall back to source. The horizontal
gesture inside the inverted vertical transcript is an explicit emulator
proof (Acceptance 3), not an assumption.

**Theme and scaling.** MathJax emits `fill=currentColor`; the root
`Svg` gets `color` from the active theme text color (`#0a0a0a` light /
`#e5e5e5` dark, the existing `lightTheme`/`darkTheme` values), so glyphs
follow light/dark with no re-conversion — the cache is theme-independent.
Font scaling multiplies dimensions as above; at fontScale 2 a display
formula scrolls horizontally rather than clipping (proof at fontScale
2, Acceptance 3). The pure `mathViewTree` builder takes `fontScale`,
`color`, and the sanitized `idPrefix` as props — the hook wrapper reads
`PixelRatio.getFontScale()`, theme, and `useId` and passes them in —
because the regression harness's RN stub has no `PixelRatio` (verified)
and the builder must run under `node --test`.

## Security and caps

Model output is untrusted input rendered on the user's device. Layers, in
order:

1. **Package allowlist.** Only `base` + `ams` + `textmacros` + `boldsymbol` are loaded.
   No `html` package (no `\href`, `\htmlClass`, `\htmlStyle`), no
   `require`/`autoload` (no runtime package loading), no `newcommand`,
   no `noundefined` (unknown commands are `merror`, hence fallback, not
   red literal text), no `color` in v1 (`\color{...}` falls back to
   source; residual on #361). Probe-verified with exactly this package
   set: `\def`, `\let`, `\newcommand`, `\href`, `\color`, `\require`,
   `\unicode`, `\bbox`, `\class`, `\style`, `\cssId`, `\enclose` all
   produce `merror` and emit no script/image/external href — no pre-scan
   is needed; adversarial fixtures pin it (Acceptance 2).
   `\DeclareMathOperator` via `ams` is the one definition command
   reachable; it is benign and bounded by `maxMacros`.
2. **Input caps, enforced in the splitter before substitution** (over
   cap = stays source / `CodeBlock`, no segment, no conversion):
   inline TeX ≤ 200 chars, display TeX ≤ 2,000 chars (the
   `MAX_TEXT_CHARS` bound; math-fence bodies share the display cap, so a
   ~32 Ki fence body renders as an ordinary code block), ≤ 64 math
   segments and ≤ 16,000 total TeX chars **per assistant text part**,
   charged in document order across all its chunks and math fences via
   the threaded budget. Segments past the budget stay source in order —
   the first 64 typeset, the rest stay readable. A message with several
   text parts gets one budget per part; the live total is therefore
   ≤ 64 × shown text parts, stated rather than hidden. The 200-char
   inline cap is set against the 600-node parser cap: glyph-dense TeX
   runs ~2–2.92 nodes/char, so a longer inline formula would mostly
   fall back anyway; paragraph-length math belongs in display form.
3. **Conversion guard.** `convert` runs in try/catch (deeply nested
   braces in 2,000 chars can exhaust the Hermes stack; a throw is a
   fallback, not a crash). TeX options are set tight against the pinned
   4.1.3 defaults (`maxMacros` default 1000 in the base configuration,
   `maxBuffer` default 5 KiB): `maxMacros: 100`, `maxBuffer: 4096`.
   Output containing an `merror` node is a fallback; MathJax's error
   text is never shown.
4. **SVG allowlist parser, fail closed.** MathJax's string is never
   handed to a general XML/SVG renderer. Input contract (probe-verified):
   the engine returns `adaptor.outerHTML(node)`, i.e.
   `<mjx-container class="MathJax" jax="SVG" overflow="overflow">`
   (plus `display="true"` for display) wrapping exactly one `<svg>`.
   The parser accepts exactly that wrapper — container attributes
   `class`/`jax`/`overflow`/`display` dropped, any other container
   attribute or content rejects — extracts the single `<svg>` child,
   and rejects a second `<svg>` or any `<mjx-break>` (line breaking is
   disabled in the SVG constructor, so either means something is
   wrong). Tokenization is quoted-attribute aware: an attribute value
   is scanned to its matching quote and may contain raw `<`/`>` —
   dropped `data-latex` echoes raw TeX (`data-latex="a<b"`,
   `data-latex="\\begin{aligned}x&amp;=1…"`, probe-verified) and must
   tokenize whole, never split the tag. Only
   `svg`, `defs`, `g`, `path`, `use`, `rect` elements are accepted. Allowed
   attributes: `viewBox`, `width`, `height`, `d`, `transform`, `fill`,
   `stroke`, `stroke-width`, `x`, `y`, `id`, and `href`/`xlink:href`
   matching `^#MJX-[A-Za-z0-9-]+$`. Known-harmless attributes are
   dropped (`data-*` — including `data-latex`, which echoes the raw TeX,
   URLs included — `class`, `style` after extracting `vertical-align`,
   `role`, `focusable`, `xmlns`, `xmlns:xlink`, `overflow`). **Any
   other element, any other attribute, or any invalid value rejects the
   whole formula to fallback** — a future MathJax attribute becomes
   readable source, never silently-trusted markup. Values are
   validated, not just names:
   - `x`, `y`, `stroke-width`, rect `width`/`height`: finite numbers,
     `|v| ≤ 1e7`, `stroke-width ∈ [0, 1000]`.
   - `transform`: only `translate`/`scale`/`rotate`/`matrix` with
     finite numeric arguments; scale factors `|s| ≤ 4`, translations
     `|v| ≤ 1e6` — a `scale(1e9)` bomb rejects, it does not bypass the
     `ex` dimension caps. The root `Svg` also renders with overflow
     hidden, so glyphs cannot paint outside the box we sized.
   - `d`: charset `[MLCQZmlcqz0-9eE.,\s+-]` only, ≤ 32 Ki chars, every
     numeric token finite with `|v| ≤ 1e7`.
   - `viewBox`: exactly four finite numbers, width/height > 0,
     `|v| ≤ 1e7` (`NaN`/`Infinity`/entity-escaped values reject).
   - `fill`/`stroke`: `currentColor`, `none`, or a hex/rgb color
     pattern; `url(...)` rejects. Any **kept** attribute value
     containing `&` (entity-escaped content) rejects — no legitimate
     kept value needs one, and the parser never entity-decodes into
     markup. Dropped attributes (`data-*` etc.) are exempt from the `&`
     rule and value validation — `data-latex` legitimately carries
     `&amp;` — but not from quoted tokenization or the length cap.
   - Text content between elements must be whitespace-only.
   - Node count ≤ 600, depth ≤ 32, any single attribute ≤ 32 Ki chars;
     over any cap = fallback. Element `id`s must match the `MJX-`
     pattern and are re-prefixed per mounted instance with a sanitized
     `useId` (non-alphanumerics stripped — `useId` colons are not valid
     in ids/hrefs), rewriting `id` and `href` consistently so `<use>`
     references cannot cross between formulas.
5. **Dimension caps after conversion.** Width ≤ 200ex and height ≤ 60ex
   (inline) / 120ex (display); the spike's `\rule{500em}{500em}` at
   1131ex is rejected to fallback. Non-finite or missing dimensions =
   fallback.

**Dense-formula consequence, accepted explicitly:** the 600-node cap
means a valid but glyph-dense formula — roughly >200 dense inline chars
(pre-empted by the inline cap) or a large dense display formula/matrix
over ~600 nodes — renders as mono source instead of typesetting. That
is the price of the #345 mount bound below; it is readable, copyable,
and recorded as a residual on #361. Raising the node cap was rejected:
it directly raises the single-formula mount batch.

No network is involved at any point: conversion is local, glyphs are
paths, nothing is fetched. That is also the offline story — math renders
identically with no connection, which a CDN KaTeX/MathJax never could.

## Performance and bounds

- **View cost accounting (honest estimator).** Each glyph
  `<use>`/`<path>`/`<g>` is a Fabric host view, so a formula is not 1
  view, and density is ~2 nodes/char, not ~1/6. `count-views.ts`
  charges a math element `min(600, 16 + 3 × tex.length)` estimated
  views without converting — above the probe's worst observed density
  (2.92/char all-distinct glyphs; 32-char fraction charged 112 vs 44
  actual; 499-char dense inline would charge the 600 cap vs 1,004
  actual, and is pre-empted by the 200-char inline cap + node cap). On
  a cache hit it charges the **actual** parsed node count instead
  (cache peek, no conversion), so repeat mounts window honestly. The
  regression test asserts estimate ≥ actual on fixtures including
  dense/distinct-glyph/max-size cases, invoking the real engine +
  parser (Acceptance 2).
- **Window consequence, stated.** A formula charged over ~95 TeX chars
  (`16 + 3×95 ≈ 300`) makes its unit oversized: `windowCount` always
  shows the first unit, so such a unit mounts alone and following units
  wait for the next "Show more" window. A window holds roughly two
  typical fractions. That is the honest cost of charging real views;
  the alternative was the old estimator silently mounting 2× the #345
  budget. Charging stays conservative under the mount queue: units
  window by full estimated cost even though SVG views arrive over
  frames, so total mounted views per window never exceed the charged
  budget (first-unit exception below).
- **Table/list internal accounting.** `BoundedTable` today windows rows
  by `rowCosts` alone — header cost is not charged against the row
  window, so a multi-formula header plus a full row window could mount
  both. Fix: `windowCount` in `text-bounds.ts` gains an optional
  `initialCost` (default 0; first item still always shown), and
  `BoundedTable` passes the visible header's `countBlockViews` as
  `initialCost`; `count-views.ts`'s table branch mirrors exactly the
  same computation so estimate and component cannot drift. The header's
  own SVG swaps are mount-queue grants regardless. `BoundedList` needs
  no change beyond math charging flowing through `countBlockViews` item
  costs (verified: it windows by item count and counted views); a
  multi-formula item mounts fallbacks first and swaps via the queue.
- **Single-formula #345 exception, named and bounded.** One formula can
  swap in up to the 600-node parser cap in one frame — 2×
  `MAX_INITIAL_VIEWS` — granted alone by the mount queue, mirroring
  `windowCount`'s existing oversized-item rule. The internal bound is
  600 nodes, enforced by the parser before any element is created; no
  frame ever grants more than one such formula or more than 300 nodes
  of smaller ones. This is the only #345 exception math introduces, and
  it is recorded as a residual on #361.
- **JS-thread cost.** Spike: ~2.8 ms/formula in desktop Node. Budget for
  Hermes at 3–5×: ~10 ms per first conversion of a typical formula,
  cache-hit conversion 0 ms but its swap still waits for a mount-queue
  grant — never batched: the queue bounds conversion (8 ms/frame) and
  swaps (300 nodes/frame) regardless of window size, and the per-part
  caps bound a whole part to 64 conversions total, spread across
  frames/windows/streaming commits. A max-size formula (200-char
  inline, 2,000-char display, 600-node) is timed as a fixture.
  **Thresholds (N6), not just recordings:** max-size single conversion
  >50 ms on the emulator, or lazy-require first-load (first math mount
  to first typeset formula, debug counter in the proof run, not shipped
  code) >500 ms, stops the PR for re-decision — lower caps or trim
  packages — before merge. At or under both, the numbers are reported
  in the PR and revisited only if a later release regresses them.
- **Transcript.** No list changes: row identity, `windowSize`,
  `removeClippedSubviews={false}`, and the other
  `docs/transcript-list.md` invariants are untouched. Math adds views
  inside existing rows only, charged to the existing window budget
  (plus the named single-formula exception).
- **Startup.** Lazy engine load: the engine is in the bundle but not
  parsed/executed until the first math segment mounts. Chats without
  math pay bundle size only.

## Fallback and accessibility

Fallback is a rendering, not an error: the segment's exact source
(delimiters included; for math fences, the fence body) as mono text in
the codespan style, inside the same paragraph/block position. Inline
fallback is bounded by the placeholder-aware binning like all text
(#335); `MathBlock` fallback (and its pre-grant source rendering)
explicitly renders `chunkText(source)` as sibling mono `<Text>`s, so a
display source at the 2,000-char cap plus delimiters never reaches one
`<Text>` over `MAX_TEXT_CHARS` (fixture at cap). It triggers on:
`merror`, conversion throw, parser rejection, dimension/node cap. The
user always sees what the model wrote; nothing is blank, truncated, or
replaced by error prose. (Over-cap/over-budget spans never became
segments; they render as ordinary markdown text, and over-cap fences as
ordinary code blocks — see caps.)

- **Display math** is one accessibility element:
  `accessibilityRole="image"`, `accessibilityLabel` = the raw TeX source
  (e.g. `\frac{a}{b}`). Maestro asserts this label in the hierarchy.
  **Inline math** carries the same props, but inside a paragraph
  `<Text>` Android may merge it into the paragraph's accessibility
  node; Maestro must therefore **not** assert a separate inline label —
  inline label presence is asserted in the harness (element props) and
  the actual hierarchy on both platforms is recorded in the proof.
  (MathJax can emit MathML for real spoken math; out of scope for v1,
  residual on #361.)
- **Copy follows the app's visible-button model**, not an invented
  long-press convention. `MathBlock` gets a visible Copy chip exactly
  like `CodeBlock` (same clipboard path, same "Copied!" feedback),
  copying its exact source (delimiters included; fence body for
  fences). In a truncated part, math copy appends the #331
  `copyMarker` exactly as `CodeBlock` does (source, newline, marker):
  `copyMarker` is threaded `Markdown → MarkdownChunk →` transform and
  `code()` into `MathBlock`/inline copy handlers, so a copied formula
  from a truncated part is never silently presented as complete; the
  harness asserts both forms byte-exact. Inline formulas copy via long-press + an accessibility
  custom action "Copy formula", with haptic/opacity feedback; if the
  emulator proof shows inline long-press conflicts with scrolling or
  selection, inline copy falls back to the accessibility action plus the
  bubble's Select-text sheet, recorded in the PR. Clipboard content is
  verified byte-exact in the harness (the `expo-clipboard` stub records
  `setStringAsync` arguments; the copy handler is invoked directly) —
  Maestro cannot read the clipboard, so the emulator proof instead taps
  Copy and pastes into the composer, asserting the pasted text.
- Raw-copy invariants unchanged: `MessageTextSheet` copy-all and message
  copy return the byte-identical raw message, delimiters and all. No
  copy path ever reads rendered output. The sheet is unreachable from
  the node harness, so this is proven by construction + diff (the sheet
  file is untouched and copies its `text` prop verbatim) plus a harness
  assertion that segmentation never mutates its input and segment
  sources are exact slices whose reinsertion reconstructs the chunk.

## Alternatives rejected

| Option | Why not |
|---|---|
| KaTeX + WebView | KaTeX 0.19.1 minified JS is 268,155 bytes, but its output is HTML/MathML + CSS + webfonts — there is no native RN renderer for it, so it forces `react-native-webview` (14.0.1, not currently a dependency): a native code change, one WebView (or a pooled set) per formula or per message, JS-bridge height measurement, font assets, and a script-execution surface for untrusted model output. Heaviest option on every axis except JS size. |
| Native renderer replacement (`react-native-enriched-markdown` 1.2.0, MIT) | A native Fabric markdown renderer with LaTeX support, but adopting it replaces `react-native-marked` + `CustomRenderer` wholesale — discarding or re-proving the #284 link handling, #335 bounded text, #345 windowing, and #331 chunk composition that this repo paid ANRs to learn. Per its README (via search snippet — **to re-verify before relying on it**) its postinstall downloads native RaTeX assets, which breaks offline/reproducible F-Droid builds. Rejected for v1; revisit only as a deliberate renderer migration. |
| `ratex-react-native` 0.1.16 | Requires RN ≥0.84 / React ≥19.2; the app is RN 0.81.5 / React 19.1. Also 53.6 MB unpacked. Not adoptable without an RN upgrade. |
| In-house TeX subset → Unicode text | Zero dependency, but fractions, matrices, roots, and super/subscript stacking degrade to approximations (`a/b`, `x²` only where Unicode has the glyph). It would render the reporter's Bayes fraction poorly and grow an unbounded TeX-compatibility tail. Rejected as the renderer; the source-text fallback already covers the degradation case honestly. |
| MathJax CHTML output | HTML/CSS + fonts, same no-native-renderer problem as KaTeX. SVG output is the MathJax mode that fits `react-native-svg`, already in the tree. |

### Metro, module resolution, and distribution

`@mathjax/src` 4.1.3 is `"type": "module"` with an exports map:
`./js/*` resolves `import → ./mjs/*`, `require → ./cjs/*` (verified in
the spike's installed package; every CJS file below exists). The engine
module lazy-requires exactly these pinned paths and nothing else from
the package:

```
@mathjax/src/js/mathjax.js
@mathjax/src/js/input/tex.js
@mathjax/src/js/output/svg.js
@mathjax/src/js/adaptors/liteAdaptor.js
@mathjax/src/js/handlers/html.js
@mathjax/src/js/input/tex/base/BaseConfiguration.js
@mathjax/src/js/input/tex/ams/AmsConfiguration.js
@mathjax/src/js/input/tex/textmacros/TextMacrosConfiguration.js
@mathjax/src/js/input/tex/boldsymbol/BoldsymbolConfiguration.js
```

plus, via the synchronous `mathjax.asyncLoad` allowlist in
`math-engine.ts` (literal pinned requires, executed only on demand),
the font alphabet files
`@mathjax/mathjax-newcm-font/js/svg/dynamic/{double-struck,calligraphic,script,fraktur,sans-serif,monospace}.js`.

Two resolution risks are pinned as proofs, not assumptions. (1) Metro
must honor the exports map for `./js/* → ./cjs/*`; if it does not, the
fallback is requiring the `./cjs/...` paths directly (also exported via
`./*`), decided by the bundle build and recorded in the PR. (2) Even
the CJS build's `output/svg/DefaultFont.js` requires
`#default-font/svg/default.js`, a package-`imports` specifier mapping
to `@mathjax/mathjax-newcm-font/mjs/*` (ESM). If Metro cannot resolve
`#imports`, `metro.config.js` gains a resolver alias for
`#default-font/*` → `@mathjax/mathjax-newcm-font/cjs/*` (the CJS font
entry exists, verified) — the only config change this design permits,
and only if the bundle proof demands it. Metro does not tree-shake
like esbuild: the bundle contains the whole reachable require graph
including font glyph data, which is what Acceptance 4 measures.

"No other dependency" would be inaccurate: `@mathjax/src`'s own
dependencies — `@mathjax/mathjax-newcm-font` 4.1.3, `mhchemparser`,
`mj-context-menu`, `speech-rule-engine` — enter the lockfile and the
F-Droid audit surface even though only the font is reachable from our
require graph. Verified in the spike install: all Apache-2.0, and none
has a `preinstall`/`install`/`postinstall` script (`mj-context-menu`
has a `prepare` script, which npm does not run for registry installs).
That closes the install-script claim; the lockfile audit still lists
them.

Distribution check for the chosen option: pure-JS npm dependency pinned
exact in `package.json` + lockfile, no install-time download, builds
offline from the lockfile — F-Droid (self-hosted repo today, mainline
packet in `distribution/fdroid-submission/`) and reproducible-build
requirements are unaffected. Play: no new permission, no new data
collection, no `applicationId` change, no declaration change.
Apache-2.0 license texts ship with the dependencies as usual.

## Acceptance criteria

Real-flow gates for the implementation PR (per repo testing rules, unit
tests alone are not the gate; the harness patterns below already drive
the real pipeline). The `markdown-links` harness never executes
components — it inspects element trees — so math logic is factored for
direct invocation: pure `math-engine` convert, pure `math-svg` parser,
pure `mathViewTree(props)` element builder + copy-handler factory
behind the hook-using `MathView` wrapper, exported
`transformMathTree(elements, segments)`.

1. **Splitter fixtures** — new `src/lib/math-segments.test.ts`
   (`node --test`, same pattern as `src/lib/markdown-chunks.test.ts`):
   all four delimiter forms + math fences (backtick/tilde, case,
   info-string), block-context classification inputs, every
   currency/shell non-match and worked match in this doc (including
   `**$x^2$**`, `-$x^2$`, `$5x + 3$`), resync cases (`$5 and $x^2$`,
   `$$ $$ and $$x$$`), empty/whitespace-only forms, exclusion zones
   (fence, codespan, link destination, image alt whole construct,
   reference-link destination + reference definition, autolink, bare
   URL, indented code), math in reference-link text, math immediately
   after a bare URL, `\$` escape, `\\$x$` escaped-backslash-then-math,
   grown marker returned and honored, unclosed
   delimiters, placeholder collision, caps before substitution
   (repeated `$x$` past budget stays source, segment count bounded),
   budget threading across chunks + fences in document order, input
   never mutated / sources reconstruct the chunk.
2. **Real-pipeline + direct-invocation regression** — new
   `src/components/markdown/markdown-math.regression.test.ts`, extending
   the `markdown-links.regression.test.ts` harness (real marked lexer,
   real Parser, real `CustomRenderer` transpiled on the fly; RN/svg
   stubbed, `expo-clipboard` stub recording copies):
   - placeholder survives strong/em/link/heading nesting; math in a
     table cell and a list item typesets through the real
     `BoundedTable`/`BoundedList` props (`header`/`rows`/`li`);
     display-alone becomes a block at top level, in blockquote, and in
     tight and loose list items (context markers asserted);
     mid-sentence/cell display stays inline-sized; math fence routes to
     `MathBlock`, over-cap fence to `CodeBlock`, verdict identity
     (language + exact body) checked — mismatched/stale verdict and
     theme-toggle renderer recreation (fresh queue) both fail closed to
     `CodeBlock`, never misattributed.
   - charged length on every path: heading and link each carrying a
     placeholder plus ~1,900 chars bin (no `<Text>` charged over
     `MAX_TEXT_CHARS`); display fallback at the 2,000-char cap renders
     `chunkText` chunks; image alt containing `$x$` stays source in the
     `alt` prop with no placeholder.
   - **multi-formula mount batch (N1 regression):** a paragraph with 20
     fractions (and a table header + list item variant), cache warmed,
     then recycled: initial tree holds source fallbacks, not SVG; with
     the queue's manual scheduler, grants per frame sum to ≤300 nodes
     (single >300 formula alone), all formulas eventually typeset;
     unmount drops not-yet-started/granted requests; table header cost
     charged via `initialCost` in both `BoundedTable` accounting and
     `countBlockViews`.
   - placeholder atomicity: a >2,000-char paragraph with inline math
     whose placeholder straddles the 2,000-char bin boundary renders
     whole (no orphan, no lost formula); an oversized >300-view
     paragraph with inline math flattens to bins with no bare-string
     units; placeholder after a bare URL is not swallowed into the href.
   - direct engine + parser invocation: `math-engine` loads MathJax
     under `node --test` via the pinned `js/*` require paths (proving
     the CJS resolution in Node; Metro resolution is Acceptance 4),
     converts fixtures, detects `merror`; adversarial TeX
     (`\def`/`\let`/`\newcommand`/`\href`/`\color`/`\require`/
     `\unicode`/`\bbox`/`\class`/`\style`/`\cssId`/`\enclose`) all
     fall back; parser input contract: `<mjx-container>` wrapper
     extracted, `a<b` and `aligned` (`&amp;` in dropped `data-latex`)
     convert and parse whole, long inline formula that would line-break
     yields exactly one `<svg>` and no `<mjx-break>`; sanitizer drops
     `data-latex`, rejects external href, `url()` fill, unknown
     element/attribute, `transform` scale bomb, `NaN` viewBox,
     entity-escaped **kept** attribute value, over-node/over-dimension
     output; `x`/`y`/`stroke-width` survive validated.
   - `countBlockViews` estimate ≥ actual node count (real engine +
     parser) on fixtures including dense, all-distinct-glyph, and
     max-size formulas; cache-hit charging uses actual count.
   - `mathViewTree` fallback/a11y props (display vs inline) with
     explicit `fontScale`/`color`/`idPrefix` props (RN stub has no
     `PixelRatio`), copy handler passes exact source — and source +
     `copyMarker` in a truncated part — to `Clipboard.setStringAsync`.
3. **Emulator proof (the layout gate)** — seed a session via
   `tests/fixtures/mock-opencode-server.ts` with a message containing
   display `\[...\]` (the reporter's Bayes shape, paraphrased fixture),
   `$$...$$`, inline `\(...\)` and `$...$` mid-paragraph, math in a
   table cell and list item, a 20-fraction paragraph, a wide matrix,
   an invalid formula, and
   prices/shell vars that must stay literal. On the emulator:
   screenshot review of baseline alignment and line wrap, wide formula
   scrolls horizontally by gesture without scrolling the inverted
   transcript or overflowing the row, invalid formula shows source,
   currency stays literal, light + dark, fontScale 1.3 **and 2.0**,
   scroll the transcript through math rows and back (recycle; cached
   formulas reappear typeset with no reconversion — debug counter),
   including a cache-warm multi-formula paragraph (20 fractions) and
   multi-formula table header/list item scrolled off and back: no
   mount-batch jank/ANR, source flash drains within a few frames,
   streaming proof (mock server sends an unclosed formula, then the
   closer: literal → typeset, no duplicate), first-load and max-size
   conversion timings against the N6 thresholds (500 ms / 50 ms), display Copy chip tapped and
   pasted into the composer asserting exact source, inline long-press
   copy checked for scroll/selection conflicts. Add
   `.maestro/flows/math-361.yaml` asserting **display** accessibility
   labels in the hierarchy (inline labels may merge into the paragraph
   node on Android — not asserted; Maestro cannot judge typesetting;
   the screenshot review is the typesetting proof and is attached to
   the PR). iOS: simulator/EAS-preview screenshot + hierarchy for the
   same fixture message; if no iOS route is available in the PR
   environment, that is an explicit residual on #361, not a silent skip.
4. **Bundle measurement** — same commit, before/after adding the
   dependency: build the AAB via the Play route
   (`cd android && ./gradlew bundleRelease`, as
   `publish-play-store.yml` does) and record (a) AAB size delta and
   (b) JS artifact delta, where the JS artifact is the Hermes bytecode
   bundle inside the AAB (`base/assets/index.android.bundle`, the path
   `scripts/verify-release-bundle.mjs` reads) — not a Metro
   dev bundle, not esbuild output. Both within the gates in the
   decision table. The build also proves Metro resolution of the pinned
   require paths (and whether the `#default-font` alias was needed —
   recorded either way). Engine lazy-load verified (no math in session
   → engine module not evaluated; assert via a debug counter or bundle
   module trace in the proof run, not shipped code).
5. **Standard gates** — `npm test` (full suite), `npm run typecheck`,
   `npm run check:versions` all green; no `applicationId`/versionCode
   change beyond the normal release bump.

## Scope

**v1 includes:** the four delimiter forms + math fences, display and
inline layout as specified, fallback, accessibility label + copy, caps,
cache, mount queue, lazy load — in assistant text parts, the only
surface that renders `Markdown` today.

**Explicitly out of v1** (residuals recorded on #361, not new issues):
math in reasoning/tool/user-message/truncated-tail surfaces (raw today,
raw in v1), `\color`, `\href`/clickable math, mhchem/chemistry,
equation numbering and `\label`/`\eqref` cross-references, MathML
spoken-math labels, formula editing or tap-to-zoom, the 32 Ki
chunk-boundary raw rendering, dense formulas over the 600-node cap
falling back to source, inline TeX over 200 chars staying source, the
single-formula 600-view #345 exception bound, detach batch of a
fully-drained multi-formula unit exceeding 300 (mount/swap batches are
frame-bounded; detach is not), brief source flash on cache-warm
recycle while mount grants drain, and true in-flow inline
layout if the emulator proof forces the own-line fallback.

## Implementation plan sketch

| File | Change |
|---|---|
| `src/lib/math-segments.ts` | New. Pure splitter + caps + budget + placeholder scheme + `estimateMathViews`. |
| `src/lib/math-segments.test.ts` | New. Fixtures per acceptance 1. |
| `src/components/markdown/math-engine.ts` | New. Lazy pinned `require("@mathjax/src/js/...")` paths, package set, tight TeX options, `linebreaks: {inline: false}` in the SVG constructor, convert + `merror` detection + LRU cache + unified conversion/mount queue (300 nodes/frame, injectable scheduler, unmount-drop, 256 pending cap). Only module that imports MathJax; importing it does not load the engine. |
| `src/components/markdown/math-svg.ts` | New. Pure fail-closed allowlist parser for the `<mjx-container>`-wrapped output (quoted-attribute tokenization, dropped-attribute `&` exemption) → node tree + dimensions + baseline offset. |
| `src/components/markdown/MathView.tsx` | New. Hook wrapper (reads `PixelRatio`/theme/`useId`, enqueues mount request, drops it on unmount) + pure `mathViewTree(fontScale, color, idPrefix props)`; inline/display rendering via `react-native-svg`, `chunkText` fallback, a11y, Copy chip (display) / long-press copy (inline), `copyMarker` threading. |
| `src/components/markdown/Markdown.tsx` | Budget threading across chunks, charged-length placeholder-aware binning on all length paths, `paragraph`/`blockquote`/`listItem` context markers, recursive placeholder transform (children + `header`/`rows`/`li`), flatten atomicity, `code()` math-fence branch with identity-checked fresh-per-renderer verdict queue, `copyMarker` into math copy. |
| `src/components/markdown/count-views.ts` | Charge math marker elements estimated (or cached-actual) view cost, before the code branch; table branch mirrors header `initialCost` accounting. |
| `src/lib/text-bounds.ts` | `windowCount` gains optional `initialCost` (default 0). |
| `src/components/markdown/BoundedTable.tsx` | Pass visible header cost as `windowCount` `initialCost` so header + rows share the first window budget. |
| `tests/fixtures/mock-opencode-server.ts` | Seed the Acceptance 3 fixture session (all delimiter forms, multi-formula paragraph/header/list item, wide matrix, invalid formula, currency/shell literals, streaming unclosed→closed). |
| `src/components/markdown/links.ts` | `URL_RUN` excludes `\uE000\uE001`. |
| `src/components/markdown/markdown-math.regression.test.ts` | New. Acceptance 2. |
| `.maestro/flows/math-361.yaml` | New. Acceptance 3 display-label hierarchy assertions. |
| `metro.config.js` | Only if the bundle proof demands it: `#default-font/*` resolver alias. |
| `package.json` / lockfile | Add `@mathjax/src` pinned exact `4.1.3` (house style: exact pins for renderer deps, cf. `react-native-marked: 8.0.0`); its four transitive deps enter the lockfile/audit as documented above. |

## Open risks / proofs owed in implementation

1. Inline SVG-in-`<Text>` on Android/Fabric: mount, wrap, baseline,
   recycle, long-press copy gesture (fallback specified above if it
   fails).
2. `react-native-svg` `<Use>` href resolution and id scoping across many
   formulas in one list (mitigation: sanitized per-instance id prefix;
   prove it).
3. Metro resolution of `@mathjax/src` exports (`./js/* → ./cjs/*`) and
   the `#default-font` package-imports specifier; any Node-ism in the
   liteAdaptor path under Hermes; first-load parse time on a low-end
   device (measured in Acceptance 3).
4. Bundle delta vs gate under Metro (no tree-shaking; font glyph data
   included) with the final package set.
5. The `react-native-enriched-markdown` postinstall-download claim is
   from a search snippet, unverified; it is not load-bearing for the
   chosen design, only for the rejection rationale — re-verify if that
   alternative is ever revisited.

Closed since the first draft, by probe: `vertical-align` presence/format
in 4.1.3 SVG output (observed `-0.798ex`/`-1.577ex`); `\def`/`\let` and
the other dangerous commands are `merror` under `base+ams+textmacros`;
`maxMacros` (default 1000) and `maxBuffer` (default 5 KiB) option names
and defaults in pinned 4.1.3, set tight above.

## Implementation notes (Stage 3)

- Files as sketched above: `src/lib/math-segments.ts`,
  `src/components/markdown/math-engine.ts` (top level pure; MathJax
  lazy-required inside `loadEngine`), `math-svg.ts`, `MathView.tsx`,
  Markdown/count-views/BoundedTable/text-bounds/links integration,
  `--seed-math` mock session, `.maestro/flows/math-361.yaml`, and
  `.github/workflows/math-361-e2e.yml` (emulator proof + same-run
  base-vs-head AAB/JS bundle gate).
- Reviewer notes carried: grant cost = parsed nodes + per-formula
  overhead (`MATH_GRANT_OVERHEAD`); the 256-pending cap stores no waiter
  list — a request past the cap stays source until its next mount/render
  re-enqueues; `mathContext` markers are stripped by the transform before
  host views; `math-engine.ts` top level imports no MathJax.
- One deliberate deviation: a matched but not-accepted fence verdict
  (over cap / over budget) is consumed and renders as `CodeBlock`
  without draining later fences; identity mismatch still drains the
  queue fail-closed. This keeps an over-cap fence from disabling every
  later math fence in the chunk while never misattributing a formula.
- Metro resolution: the pinned `@mathjax/src/js/*` require paths resolve
  in Node (CJS) and under Metro; the bundle build proved Metro cannot
  resolve the `#default-font/*` package-imports specifier, so
  `metro.config.js` carries the design-permitted resolver alias to
  `@mathjax/mathjax-newcm-font/cjs/*`.

## Follow-up: operator formulas fell back to source (v0.4.34 report)

Design gap found by the reporter after v0.4.34 shipped: a single-line
`$$...$$` logistic-regression formula rendered as mono source while
other formulas in the same reply typeset. Root cause was **not** the
splitter, the length, or a missing `\operatorname` package
(`\operatorname` is in `ams` in MathJax 4.1.3; there is no separate
operatorname package). An operator name followed by an argument
(`\operatorname{logit} P`, `\ln\frac{...}`) makes MathJax insert the
invisible function-application character U+2061, emitted as
`<path d="">` in `<defs>`; the allowlist parser's path-data rule
required at least one character, so it rejected the whole formula to
fallback. The spike/acceptance fixtures never combined an operator
name with an argument, and the parser rule was written as if every
glyph path is non-empty. Corrected rule: **empty `d` is valid**
(invisible glyph, draws nothing; `MathView` omits the empty prop);
all other path-data validation is unchanged. The same empty-`d`
shape covers spaces inside `\text{...}`.

Sibling sweep by execution found two more same-class gaps, fixed in
the same PR: `\boldsymbol` is a separate MathJax package (added to
the allowlist above; it only sets the bold-math variant), and the
alphabet variants `\mathbb`/`\mathcal`/`\mathscr`/`\mathfrak`/
`\mathsf`/`\mathtt` live in the font's dynamic files — without a
`mathjax.asyncLoad` they threw a retry error into fallback. The
engine now installs a synchronous `asyncLoad` allowlist of the six
pinned alphabet files above; any other dynamic file throws into the
existing source fallback (no runtime loading, no network). Bundle
cost: the six files are ~553 KB of JS source, bundled but executed
only when a formula first uses that alphabet.

Still falling back by design or as recorded residuals: `\color`,
`\href` and the other excluded packages above; `\overline`/
`\underline` (MathJax emits a nested `<svg>` for the stretchy
accent, which the parser rejects — a separate parser/rendering
change, not this fix).
