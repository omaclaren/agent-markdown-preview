// Lean code blocks are highlighted with the preview's own grammar, which Pandoc lacks; a
// document without one is rendered as before. Needs Pandoc; the PDF case also needs TeX.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inflateSync } from "node:zlib";

const has = command => spawnSync("sh", ["-c", 'command -v "$1"', "sh", command]).status === 0;
const pandoc = process.env.PANDOC_PATH?.trim() || "pandoc";
const code = "/- nested /- comment -/ -/\n#check Nat.add_comm\ntheorem t (x : ℕ) : x ≤ x + 1 := by\n  sorry";
const highlighted = html => ['<span class="co">/- nested /- comment -/ -/</span>', '<span class="kw">#check</span>', '<span class="kw">theorem</span>', '<span class="op">≤</span>', '<span class="al">sorry</span>'].filter(token => !html.includes(token));

test("Lean code is highlighted in every kind of block, and only Lean", { skip: !has(pandoc) && "pandoc is not installed", timeout: 120_000 }, async t => {
	const root = await mkdtemp(join(tmpdir(), "amp-lean-highlight-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	process.env.AGENT_MARKDOWN_PREVIEW_HOME = join(root, "home");
	const { renderPreviewHtmlDocument, prepareFilePreview } = await import("../dist/render.js");
	const { styleForMode } = await import("../dist/watch.js");
	const style = styleForMode("light");
	const render = async markdown => (await renderPreviewHtmlDocument(markdown, style, root, false, 16)).html;
	const indent = (text, prefix) => text.split("\n").map(line => prefix + line).join("\n");

	// Each form alone, so one can't hide another.
	for (const [name, markdown] of [
		["a backtick fence", `\`\`\`lean\n${code}\n\`\`\`\n`],
		["a tilde fence with attributes", `~~~ {.lean .numberLines}\n${code}\n~~~\n`],
		["a capitalised name", `\`\`\`Lean\n${code}\n\`\`\`\n`],
		["lean4", `\`\`\`lean4\n${code}\n\`\`\`\n`],
		["a quote", `${indent(`\`\`\`lean\n${code}\n\`\`\``, "> ")}\n`],
		["a list item", `- A proof:\n\n${indent(`\`\`\`lean\n${code}\n\`\`\``, "    ")}\n`],
	]) assert.deepEqual(highlighted(await render(markdown)), [], name);
	// A .lean file opened in the preview.
	const file = prepareFilePreview(join(root, "Proof.lean"), `${code}\n`);
	assert.deepEqual(highlighted(await render(file.markdown)), [], "a .lean file");

	// Other languages are untouched, and Lean words elsewhere are not highlighted.
	assert.match(await render("```python\ndef f(): return 1\n```\n"), /<span class="kw">def<\/span>/);
	for (const markdown of ["```text\ntheorem t := by sorry\n```\n", "```clean\ntheorem t := by sorry\n```\n", "theorem t := by sorry\n"]) {
		assert.ok(!(await render(markdown)).includes('<span class="kw">theorem</span>'), markdown);
	}

	// Lean's own forms: keywords inside ⟨…⟩, an interpolated string with quotes inside (the line
	// after it is code again), and primes on Greek names (not characters).
	const forms = await render("```lean\nexample : ∃ n, n = 1 := ⟨by simp, sorry⟩\ndef msg := s!\"{if ok then \"yes\" else \"no\"}\"\ndef after := 1\ndef g (α' β' : Type) := (α', β')\n```\n");
	for (const token of ['<span class="kw">by</span>', '<span class="al">sorry</span>', '<span class="cf">if</span>', '<span class="st">&quot;yes&quot;</span>', '<span class="kw">def</span> after']) assert.ok(forms.includes(token), token);
	assert.ok(!forms.includes('<span class="ch">'), "no character literals in (α', β')");

	// A long fence line that never closes its attributes is read in linear time (the input is untrusted).
	const started = Date.now();
	await render(`~~~ {${".lean ".repeat(40_000)}\nx\n~~~\n`);
	assert.ok(Date.now() - started < 15_000, `rendered in ${Date.now() - started} ms`);
});

test("Lean code blocks are typeset in PDF on both routes", { skip: (!has(pandoc) || !has(process.env.PANDOC_PDF_ENGINE?.trim() || "xelatex")) && "pandoc or TeX is not installed", timeout: 180_000 }, async t => {
	const root = await mkdtemp(join(tmpdir(), "amp-lean-pdf-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	process.env.AGENT_MARKDOWN_PREVIEW_HOME = join(root, "home");
	const { renderPreviewPdfToFile } = await import("../dist/render.js");
	const lean = `\`\`\`lean\n${code}\n\`\`\`\n`;
	for (const [name, markdown] of [["Pandoc's route", lean], ["generated LaTeX (a diff block)", `${lean}\n\`\`\`diff\n-a\n+b\n\`\`\`\n`]]) {
		const pdf = await renderPreviewPdfToFile(markdown, join(root, `${name.length}.pdf`), root);
		assert.equal((await readFile(pdf)).subarray(0, 5).toString("latin1"), "%PDF-", name);
	}
	// Code gets a monospace font that has Lean's symbols, where one is installed (Menlo on every Mac).
	const installed = process.platform === "darwin" || /JuliaMono|DejaVu Sans Mono/.test(spawnSync("fc-list", [], { encoding: "utf8" }).stdout ?? "");
	if (!installed || !/xelatex/.test(process.env.PANDOC_PDF_ENGINE?.trim() || "xelatex")) return t.diagnostic("Not xelatex with a wide-coverage monospace font: the font check is skipped");
	const symbolCode = "```lean\nexample (a : ℝ) : a ≤ a ∧ ⟨a, a⟩ = ⟨a, a⟩ := sorry\n```\n";
	// Font names sit in compressed object streams: read those too.
	const fonts = async path => {
		const bytes = await readFile(path), text = [bytes.toString("latin1")];
		for (let at = bytes.indexOf("stream"); at >= 0; at = bytes.indexOf("stream", at + 6)) {
			const start = at + (bytes[at + 6] === 13 ? 8 : 7), end = bytes.indexOf("endstream", start);
			if (end < 0) break;
			try { text.push(inflateSync(bytes.subarray(start, end)).toString("latin1")); } catch {}
		}
		return text.join("\n");
	};
	assert.match(await fonts(await renderPreviewPdfToFile(symbolCode, join(root, "symbols.pdf"), root)), /JuliaMono|DejaVuSansMono|Menlo/, "the code's font is one with Lean's symbols");
	// A document that chooses its own code font keeps it.
	if (process.platform === "darwin") {
		const own = await fonts(await renderPreviewPdfToFile(`---\nmonofont: Courier New\n---\n\n${symbolCode}`, join(root, "own-font.pdf"), root));
		assert.match(own, /CourierNew/); assert.doesNotMatch(own, /Menlo/);
	}
});
