// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScript } = require('./load.cjs');
const katex = loadScript('vendor/katex.min.js');
const R = loadScript('render.js', { katex });

const md = (s, o) => R.renderMarkdown(s, o);
const count = (html, re) => (html.match(re) || []).length;

test('inline math renders with KaTeX', () => {
  const h = md('Euler: $e^{i\\pi} + 1 = 0$ is neat.');
  assert.equal(count(h, /class="katex"/g), 1);
  assert.match(h, /math-inline/);
  assert.doesNotMatch(h, /\$e\^/);
});

test('currency is not math (pandoc rule)', () => {
  for (const s of ['It costs $5 and $10 in total.', 'Pay $20 now, $30 later.', 'Between $5.00 to $10.00.']) {
    const h = md(s);
    assert.equal(count(h, /class="katex"/g), 0, s);
  }
  // …but real math right next to currency still works
  const h = md('It costs $5, and $x^2$ is a square.');
  assert.equal(count(h, /class="katex"/g), 1);
  assert.match(h, /costs \$5, and/);
});

test('\\( \\) and \\[ \\] delimiters', () => {
  const h = md('Inline \\(a^2+b^2=c^2\\) and block:\n\\[\n\\int_0^1 x\\,dx = \\tfrac12\n\\]');
  assert.equal(count(h, /class="katex"/g), 2);
  assert.equal(count(h, /katex-display/g), 1);
});

test('multi-line $$ aligned environment renders as ONE equation (original bug split per line)', () => {
  const src = '$$\n\\begin{aligned}\nf(x) &= (x+1)^2 \\\\\n&= x^2 + 2x + 1\n\\end{aligned}\n$$';
  const h = md(src);
  assert.equal(count(h, /katex-display/g), 1);
  assert.doesNotMatch(h, /math-error/);
});

test('matrix across lines', () => {
  const h = md('$$\n\\begin{pmatrix}\na & b \\\\\nc & d\n\\end{pmatrix}\n$$');
  assert.equal(count(h, /katex-display/g), 1);
  assert.doesNotMatch(h, /math-error/);
});

test('one-line $$…$$ and bare \\begin{align} without delimiters', () => {
  assert.equal(count(md('$$x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}$$'), /katex-display/g), 1);
  const h = md('\\begin{align*}\na &= 1 \\\\\nb &= 2\n\\end{align*}');
  assert.equal(count(h, /katex-display/g), 1);
  assert.doesNotMatch(h, /math-error/);
});

test('```latex / ```math fences render as math', () => {
  assert.equal(count(md('```latex\n\\sum_{i=1}^n i\n```'), /katex-display/g), 1);
  assert.equal(count(md('```math\n\\sqrt{2}\n```'), /katex-display/g), 1);
});

test('math inside code is never touched', () => {
  const h = md('```bash\necho $$ and $HOME and $x$\n```\n\nand `echo $PATH $x$` inline');
  assert.equal(count(h, /class="katex"/g), 0);
  assert.match(h, /echo \$\$ and \$HOME/);
  assert.match(h, /<code>echo \$PATH \$x\$<\/code>/);
});

test('escaped dollar stays a dollar', () => {
  const h = md('Price is \\$5 and \\$6.');
  assert.equal(count(h, /class="katex"/g), 0);
  assert.match(h, /\$5 and \$6/);
});

test('invalid LaTeX degrades to a readable error chip instead of throwing', () => {
  const h = md('Bad: $\\frac{1}{$ and good: $x$');
  assert.ok(count(h, /class="katex"/g) >= 1);
});

test('unterminated $$ while streaming shows pending block, final shows plain text', () => {
  const src = 'Here:\n$$\n\\int_0^1 x';
  assert.match(md(src, { final: false }), /math-pending/);
  const f = md(src, { final: true });
  assert.doesNotMatch(f, /math-pending/);
  assert.match(f, /\$\$/);
});

test('nested lists, ordered start, task lists', () => {
  const h = md('1. one\n   - nested a\n   - nested b\n2. two\n\nParagraph breaks the list.\n\n- [x] done\n- [ ] todo');
  assert.match(h, /<ol><li>one<ul><li>nested a<\/li><li>nested b<\/li><\/ul><\/li>/);
  assert.match(h, /<input type="checkbox" disabled checked>/);
  const h2 = md('3. a\n4. b');
  assert.match(h2, /<ol start="3">/);
});

test('code block and display math inside a list item', () => {
  const h = md('1. Solve:\n   $$\n   x^2 = 4\n   $$\n2. Code:\n   ```python\n   print(1)\n   ```');
  assert.equal(count(h, /katex-display/g), 1);
  assert.equal(count(h, /class="code"/g), 1);
  assert.equal(count(h, /<li>/g), 2);
});

test('tables: alignment, inline math with pipes, escaped pipes', () => {
  const h = md('| Expr | Value |\n|:--|--:|\n| $|x|$ | 3 |\n| a \\| b | `x|y` |');
  assert.match(h, /<th style="text-align:left">Expr<\/th>/);
  assert.match(h, /<th style="text-align:right">Value<\/th>/);
  assert.equal(count(h, /class="katex"/g), 1);
  assert.match(h, /a \| b/);
  assert.match(h, /<code>x\|y<\/code>/);
  assert.equal(count(h, /<tr>/g), 3);
});

test('emphasis, strike, links; snake_case untouched', () => {
  const h = md('**bold** *it* ~~del~~ my_var_name and [site](https://example.com).');
  assert.match(h, /<strong>bold<\/strong>/);
  assert.match(h, /<em>it<\/em>/);
  assert.match(h, /<del>del<\/del>/);
  assert.match(h, /my_var_name/);
  assert.match(h, /href="https:\/\/example.com"/);
});

test('bold wrapping math keeps both', () => {
  const h = md('**Result: $x^2$ done**');
  assert.match(h, /<strong>Result: <span class="math-inline"/);
});

test('XSS: raw HTML escaped, javascript: links dropped', () => {
  const h = md('<script>alert(1)</script> [x](javascript:alert(1)) <img src=x onerror=alert(1)>');
  assert.doesNotMatch(h, /<script/);
  assert.doesNotMatch(h, /<img/);
  assert.doesNotMatch(h, /href="javascript/);
});

test('headings, hr, blockquote with math', () => {
  const h = md('# T\n\n---\n\n> quote $x$\n> more');
  assert.match(h, /<h1>T<\/h1>/);
  assert.match(h, /<hr>/);
  assert.match(h, /<blockquote><p>quote .*katex/s);
});

test('splitThink: tags, streaming partial tags, closing-only form', () => {
  let r = R.splitThink('<think>plan it</think>Answer', false);
  assert.equal(r.thinking, 'plan it'); assert.equal(r.content, 'Answer'); assert.equal(r.open, false);
  r = R.splitThink('<think>still thinking', true);
  assert.equal(r.thinking, 'still thinking'); assert.equal(r.open, true); assert.equal(r.content, '');
  r = R.splitThink('Hello <thi', true);
  assert.equal(r.content, 'Hello ');
  r = R.splitThink('reasoning here</think>Final', false);
  assert.equal(r.thinking, 'reasoning here'); assert.equal(r.content, 'Final');
  r = R.splitThink('no tags at all', false);
  assert.equal(r.thinking, ''); assert.equal(r.content, 'no tags at all');
});

test('streaming prefixes never throw and converge to the final render', () => {
  const full = '# Title\n\nSome $a+b$ text.\n\n$$\n\\begin{cases}\n1 & x>0 \\\\\n0 & x\\le 0\n\\end{cases}\n$$\n\n- item $y$\n  - nested\n\n```js\nconst a = `$x`;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n';
  for (let i = 0; i <= full.length; i += 3) {
    assert.doesNotThrow(() => md(full.slice(0, i), { final: false }));
  }
  assert.equal(count(md(full), /katex-display/g), 1);
});

test('performance: 200 equations stay fast (cache + block parse)', () => {
  let s = '';
  for (let i = 0; i < 200; i++) s += 'Line ' + i + ' with $x_{' + i + '}^2 + \\frac{a}{b}$.\n\n';
  const t0 = Date.now();
  md(s); md(s);
  assert.ok(Date.now() - t0 < 4000, 'took ' + (Date.now() - t0) + 'ms');
});
