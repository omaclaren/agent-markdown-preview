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
	// Readable text: if TeX could open these, the document would typeset.
	await writeFile(join(project, "secret.txt"), "SENTINEL\n");
	await writeFile(join(project, "sub", "inner.txt"), "SENTINEL\n");
	await writeFile(join(root, "outside.txt"), "SENTINEL\n");
	// Text that stops TeX if it's ever read: for files named as images, which must never reach it.
	await writeFile(join(project, "image-secret.txt"), "\\undefinedSentinelCommand\n");
	await writeFile(join(root, "image-outside.txt"), "\\undefinedSentinelCommand\n");
	await writeFile(join(project, "report.html"), "<!doctype html><html><body><svg width=\"1\" height=\"1\"></svg>\\undefinedSentinelCommand</body></html>\n");
	await writeFile(join(project, "logo.svg"), "<?xml version=\"1.0\"?>\n<!-- a logo -->\n<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"><rect width=\"10\" height=\"10\" fill=\"red\"/></svg>\n");
	await writeFile(join(project, "plot.png"), png);
	const out = name => join(root, `${name}.pdf`);
	const isPdf = async path => (await readFile(path)).subarray(0, 5).toString("latin1") === "%PDF-";
	// Figures as the PDF holds them: images, and pages of included PDFs.
	const figures = async path => {
		const text = (await readFile(path)).toString("latin1");
		return { images: text.match(/\/Subtype\s*\/Image\b/g)?.length ?? 0, pages: text.match(/\/Subtype\s*\/Form\b/g)?.length ?? 0 };
	};

	// Run from the project, as Pi does: pandoc lets TeX find files in its working folder.
	const cwd = process.cwd();
	process.chdir(project);
	t.after(() => process.chdir(cwd));

	// Ordinary Markdown: maths, a figure from the project, one by absolute path and a PDF
	// figure, on both routes (a diff block makes Pandoc's LaTeX, compiled here).
	await renderPreviewPdfToFile("A page to show as a figure.", join(project, "figure.pdf"), project);
	const ordinary = `# Notes\n\nEuler: $e^{i\\pi} + 1 = 0$\n\n$$\\int_0^1 x\\,dx = \\tfrac12$$\n\n![Plot](plot.png)\n\n![Again](<${join(project, "plot.png")}>)\n\n![A page](figure.pdf){width=30%}\n`;
	for (const [name, markdown] of [["ordinary", ordinary], ["ordinary, generated LaTeX", `${ordinary}\n\`\`\`diff\n-a\n+b\n\`\`\`\n`]]) {
		const path = await renderPreviewPdfToFile(markdown, out(name), project);
		assert.ok(await isPdf(path), name);
		const held = await figures(path);
		assert.ok(held.images >= 1 && held.pages >= 1, `${name}: the figures are in the PDF (${JSON.stringify(held)})`);
	}
	// Paths are the caller's: relative ones resolve from its folder, which is also where images are found.
	assert.equal(await renderPreviewPdfToFile("![Plot](plot.png)", "relative.pdf"), join(process.cwd(), "relative.pdf"));
	assert.ok(await isPdf(join(process.cwd(), "relative.pdf")));
	assert.equal((await figures(join(process.cwd(), "relative.pdf"))).images >= 1, true, "the image is found from the caller's folder");

	// A text file named as an image never reaches TeX, even with \includegraphics redefined to read it.
	const readsImages = "\\providecommand{\\includegraphics}{}\\renewcommand{\\includegraphics}[2][]{\\input{#2}}\n\n";
	for (const [name, markdown] of [
		["image, relative", `${readsImages}![Secret](image-secret.txt)\n`],
		["image, absolute", `${readsImages}![Secret](<${join(root, "image-outside.txt")}>)\n`],
		["image, an HTML page with an svg in it", `${readsImages}![Report](report.html)\n`],
		["image, generated LaTeX", `${readsImages}![Secret](image-secret.txt) ![Report](report.html)\n\n\`\`\`diff\n-a\n+b\n\`\`\`\n`],
	]) assert.ok(await isPdf(await renderPreviewPdfToFile(markdown, out(name), project)), `${name}: typeset without the file`);
	// A real SVG still comes through (Pandoc converts it, where its converter is installed).
	if (spawnSync("sh", ["-c", "command -v rsvg-convert"]).status === 0) {
		const svg = await renderPreviewPdfToFile("![Logo](logo.svg)\n", out("svg"), project);
		const held = await figures(svg);
		assert.ok(held.images + held.pages >= 1, `the SVG is in the PDF (${JSON.stringify(held)})`);
	}

	// Raw TeX and maths that name local files: relative to the project, below it, absolute, or
	// found through a search path set for the user's own documents.
	await mkdir(join(root, "macros"));
	await writeFile(join(root, "macros", "searched.txt"), "SENTINEL\n");
	const saved = Object.fromEntries(["TEXINPUTS", "TEXINPUTS_xelatex", "TEXMFOUTPUT"].map(name => [name, process.env[name]]));
	const restore = () => { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; };
	t.after(restore);
	process.env.TEXINPUTS = `${join(root, "macros")}:`;
	process.env.TEXINPUTS_xelatex = `${join(root, "macros")}:`;
	process.env.TEXMFOUTPUT = root;
	for (const [name, markdown] of [
		["searched", "A \\input{searched.txt} B"],
		["relative", "A \\input{secret.txt} B"],
		["below", "A \\input{sub/inner.txt} B"],
		["absolute", `A \\input{${join(root, "outside.txt")}} B`],
		["maths", `A $\\input{${join(root, "outside.txt")}}$ B`],
		["relative, generated LaTeX", "A \\input{secret.txt} B\n\n```diff\n-a\n+b\n```\n"],
	]) await assert.rejects(renderPreviewPdfToFile(markdown, out(name), project), undefined, `${name}: the file is not read`);
	// LaTeX that isn't a project file (an agent's, say) is confined too.
	// (A readable file: with the project's folder, this would typeset.)
	await assert.rejects(renderPreviewPdfToFile("\\documentclass{article}\n\\begin{document}\n\\input{sub/inner.txt}\n\\end{document}\n", out("inline LaTeX"), project, true), undefined, "inline LaTeX: the file is not read");
	restore();

	// A LaTeX project: its \input and figures resolve, and none of its files are written.
	const paper = join(root, "paper");
	await mkdir(paper);
	await writeFile(join(paper, "chapter.tex"), "Chapter text.\n");
	await mkdir(join(paper, "chapters"));
	await writeFile(join(paper, "chapters", "methods.tex"), "\\section{Methods}\\label{sec:methods}\nMethod text.\n");
	await writeFile(join(paper, "plot.png"), png);
	for (const name of ["input.log", "input.aux", "input.pdf", "main.log", "main.aux"]) await writeFile(join(paper, name), "PROJECT FILE\n");
	const before = await readdir(paper);
	const latex = "\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\input{chapter}\nSee section~\\ref{sec:methods}.\n\\includegraphics[width=1cm]{plot.png}\n\\include{chapters/methods}\n\\end{document}\n";
	assert.ok(await isPdf(await renderPreviewPdfToFile(latex, out("paper"), paper, true, undefined, undefined, { latexProject: true })));
	assert.deepEqual(await readdir(paper), before, "No file is added to the project.");
	assert.deepEqual(await readdir(join(paper, "chapters")), ["methods.tex"], "Nor to its folders.");
	for (const name of ["input.log", "input.aux", "input.pdf", "main.log", "main.aux"]) assert.equal(await readFile(join(paper, name), "utf8"), "PROJECT FILE\n", name);

	// TeX's working folders are removed.
	const cache = join(root, "home", "cache");
	assert.deepEqual((await readdir(cache)).filter(name => name.startsWith("_latex_")), []);
});
