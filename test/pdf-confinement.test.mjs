// Export PDF typesets untrusted Markdown: TeX must not read the project's or anyone's files
// for it, while ordinary maths and figures still work; and compiling a LaTeX project must
// not write over the project's files. Needs a TeX engine, so it is skipped without one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";

const engine = process.env.PANDOC_PDF_ENGINE?.trim() || "xelatex";
const hasTex = spawnSync("sh", ["-c", 'command -v "$1"', "sh", engine]).status === 0
	&& spawnSync("sh", ["-c", 'command -v "${PANDOC_PATH:-pandoc}"']).status === 0;
// A valid 1×1 PNG (libpng checks what browsers forgive).
const crc32 = bytes => {
	let crc = ~0;
	for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
	return ~crc >>> 0;
};
const chunk = (type, data) => {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
	const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
};
const png = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	chunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
	chunk("IDAT", deflateSync(Buffer.from([0, 200, 40, 40]))),
	chunk("IEND", Buffer.alloc(0)),
]);

test("PDF: Markdown is typeset without reading local files, a LaTeX project without writing over its own", {
	skip: !hasTex && `${engine} or pandoc is not installed`, timeout: 180_000,
}, async t => {
	const root = await mkdtemp(join(tmpdir(), "amp-pdf-confinement-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	// The cache (TeX's working folders) lives with this test, not in the user's home.
	process.env.AGENT_MARKDOWN_PREVIEW_HOME = join(root, "home");
	const { renderPreviewPdfToFile } = await import("../dist/render.js");
	const project = join(root, "project");
	await mkdir(join(project, "sub"), { recursive: true });
	await writeFile(join(project, "secret.txt"), "SENTINEL\n");
	await writeFile(join(project, "sub", "inner.txt"), "SENTINEL\n");
	await writeFile(join(root, "outside.txt"), "SENTINEL\n");
	await writeFile(join(project, "plot.png"), png);
	const out = name => join(root, `${name}.pdf`);
	const isPdf = async path => (await readFile(path)).subarray(0, 5).toString("latin1") === "%PDF-";

	// Run from the project, as Pi does: pandoc lets TeX find files in its working folder.
	const cwd = process.cwd();
	process.chdir(project);
	t.after(() => process.chdir(cwd));

	// Ordinary Markdown: maths, a figure from the project and one by absolute path, and a diff.
	const ordinary = `# Notes\n\nEuler: $e^{i\\pi} + 1 = 0$\n\n$$\\int_0^1 x\\,dx = \\tfrac12$$\n\n![Plot](plot.png)\n\n![Again](<${join(project, "plot.png")}>)\n`;
	assert.ok(await isPdf(await renderPreviewPdfToFile(ordinary, out("ordinary"), project)));
	assert.ok(await isPdf(await renderPreviewPdfToFile(`${ordinary}\n\`\`\`diff\n-a\n+b\n\`\`\`\n`, out("ordinary-diff"), project)));

	// Raw TeX and maths that name local files: relative to the project, below it, absolute, or
	// found through a search path set for the user's own documents.
	await mkdir(join(root, "macros"));
	await writeFile(join(root, "macros", "searched.txt"), "SENTINEL\n");
	const texInputs = process.env.TEXINPUTS;
	process.env.TEXINPUTS = `${join(root, "macros")}:`;
	t.after(() => { if (texInputs === undefined) delete process.env.TEXINPUTS; else process.env.TEXINPUTS = texInputs; });
	for (const [name, markdown] of [
		["searched", "A \\input{searched.txt} B"],
		["relative", "A \\input{secret.txt} B"],
		["below", "A \\input{sub/inner.txt} B"],
		["absolute", `A \\input{${join(root, "outside.txt")}} B`],
		["maths", `A $\\input{${join(root, "outside.txt")}}$ B`],
		["relative, generated LaTeX", "A \\input{secret.txt} B\n\n```diff\n-a\n+b\n```\n"],
	]) await assert.rejects(renderPreviewPdfToFile(markdown, out(name), project), undefined, `${name}: the file is not read`);
	delete process.env.TEXINPUTS;

	// A LaTeX project: its \input and figures resolve, and none of its files are written.
	const paper = join(root, "paper");
	await mkdir(paper);
	await writeFile(join(paper, "chapter.tex"), "Chapter text.\n");
	await writeFile(join(paper, "plot.png"), png);
	for (const name of ["input.log", "input.aux", "input.pdf", "main.log", "main.aux"]) await writeFile(join(paper, name), "PROJECT FILE\n");
	const before = await readdir(paper);
	const latex = "\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\input{chapter}\n\\includegraphics[width=1cm]{plot.png}\n\\end{document}\n";
	assert.ok(await isPdf(await renderPreviewPdfToFile(latex, out("paper"), paper, true)));
	assert.deepEqual(await readdir(paper), before, "No file is added to the project.");
	for (const name of ["input.log", "input.aux", "input.pdf", "main.log", "main.aux"]) assert.equal(await readFile(join(paper, name), "utf8"), "PROJECT FILE\n", name);

	// TeX's working folders are removed.
	const cache = join(root, "home", "cache");
	assert.deepEqual((await readdir(cache)).filter(name => name.startsWith("_latex_")), []);
});
