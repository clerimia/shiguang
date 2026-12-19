import { zipSync, strToU8 } from "fflate";
import { expect, it } from "vitest";
import { attachImportImage } from "../src/agent/pi-extension";
import { parseMemoryImport } from "../src/services/memory-import";

function pdfFile(text: string) {
  const stream = text ? `BT /F1 12 Tf 36 72 Td (${text}) Tj ET` : "";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  objects.forEach((body, i) => {
    xref += `${String(pdf.length).padStart(10, "0")} 00000 n \n`;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  return new File(
    [pdf, xref, `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF`],
    "notes.pdf",
  );
}

it("extracts PDF text and warns when a page has no text layer", async () => {
  expect((await parseMemoryImport(pdfFile("Reading"))).text).toBe("Reading");
  const scan = await parseMemoryImport(pdfFile(""));
  expect(scan.text).toBe("");
  expect(scan.warning).toContain("扫描件");
});

it("reads DOCX runs, entities and paragraphs in order", async () => {
  const data = zipSync({
    "word/document.xml": strToU8(
      '<w:document xmlns:w="urn:word"><w:body><w:p><w:r><w:t>拾光</w:t></w:r><w:r><w:t> &amp; 旅行</w:t></w:r></w:p><w:p><w:r><w:t>计划</w:t></w:r></w:p></w:body></w:document>',
    ),
    "word/header.xml": strToU8("ignore"),
  });
  const result = await parseMemoryImport(new File([new Uint8Array(data)], "行程.DOCX"));
  expect(result.text).toBe("拾光 & 旅行\n计划");
});

it("checks image signatures and builds both vision request formats", async () => {
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const png = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  const { type, text } = await parseMemoryImport(new File([png], "note.png"));
  expect(type).toBe("image/png");
  expect(text).toBe("");
  const messages = [{ role: "user", content: "read" }];
  expect(attachImportImage({ system: "test" }, messages, { type, data }).messages[0]).toMatchObject(
    {
      content: [{ text: "read" }, { type: "image", source: { media_type: type, data } }],
    },
  );
  expect(attachImportImage({}, messages, { type, data }).messages[0]).toMatchObject({
    content: [
      { text: "read" },
      { type: "image_url", image_url: { url: "data:image/png;base64," + data } },
    ],
  });
  for (const name of ["bad.doc", "bad.png", "bad.docx", "bad.pdf"])
    await expect(parseMemoryImport(new File(["invalid"], name))).rejects.toMatchObject({
      status: 400,
    });
});
