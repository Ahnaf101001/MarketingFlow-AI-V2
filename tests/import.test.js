// Bulk product import (src/services/bulkProductImport.js): no database, no network.   npm run test:unit
// The real TECHNOKIT HEALTHCARE price list of 17 Apr 2023 is read from Excel and from PDF and must give the same 496 products.
process.env.TOKEN_ENC_KEY ||= "a".repeat(64);
delete process.env.REDIS_URL;
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const JSZip = require("jszip");
const ExcelJS = require("exceljs");
const T = require("../src/services/bulkProductImport")._test;

const DIR = path.join(__dirname, "fixtures", "import");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

async function read(files) {
  const ctx = { rows: [], images: [], texts: [], warnings: [], files: [] };
  for (const f of files) await T.readOne(f, ctx);
  return ctx;
}
const fixture = (ext) => ({ name: `technokit-price-list-2023-04-17.${ext}`, buffer: fs.readFileSync(path.join(DIR, `technokit-price-list-2023-04-17.${ext}`)) });
const bySku = (rows, sku) => rows.find((r) => r.sku === sku);

const CATEGORIES = ["Blood Glucose Monitor & Test Strip", "Blood Pressure Monitor", "Pulse Oximeter", "Nebulizer", "Thermo Meter", "Hygrometer", "Weight Measurement Scale",
  "Kitchen Scale", "Luggage Scale", "Sterile Hand Gloves", "Non Sterile Hand Gloves", "Profesonal Medical Scale", "Oxygen Concentrator", "Heating Pads", "Infrared Heat Lamp",
  "Massage & Therapy", "Beauty Care Products", "Baby Care Items", "Baby Care Item (Medela)", "Honey", "OTHERS Medical Accessories", "Lab items", "Stethoscope",
  "E.T Tube &Catheter", "ECG, ETT & CTG Paper", "HBA1C and Cardio Check", "Plaster Bandage", "Face Mask", "Sheer Support Stockings", "Local Purchase"];

function checkTechnokit(rows) {
  assert.equal(rows.length, 496, "every product row");
  assert.equal(new Set(rows.map((r) => r.sku)).size, 496, "every SKU once");
  assert.deepEqual([...new Set(rows.map((r) => r.category))], CATEGORIES);
  assert.equal(rows.filter((r) => r.price == null).length, 156, "rows without an MRP are flagged, not guessed");
  assert.ok(rows.every((r) => r.name && r.category && /^\d{6}$/.test(r.sku)));
  // large numbers with Indian commas
  const big = bySku(rows, "120106");
  assert.equal(big.costPrice, 313600); assert.equal(big.price, 447999);
  // brand, pack size, TP, MRP, remarks
  const ox = bySku(rows, "103102");
  assert.deepEqual([ox.name, ox.category, ox.categoryCode, ox.brand, ox.packSize, ox.costPrice, ox.price], ["PO 40 Pulse Oximeter", "Pulse Oximeter", "103", "Beurer", "4 sets/Ctn", 4000, 5715]);
  assert.match(ox.notes, /Hard Cash/);
  // "Discount TP Price" section in the middle of the sheet
  assert.equal(bySku(rows, "118107").discountPrice, 1900);
  // country of origin / manufacturer lines become details; wrapped manufacturer stays whole
  const suction = bySku(rows, "113104");
  assert.equal(suction.name, "Portable Suction Unit");
  assert.deepEqual(suction.info, [{ label: "Country of origin", value: "Taiwan" }, { label: "Manufacturer", value: "Gemmy Industrial Corp" }]);
  // broken inch sign (4â€• / 4―) is repaired
  assert.match(bySku(rows, "128104").name, /4"/);
  // "Current TP / New TP" section: the new TP is the price
  const paper = bySku(rows, "126102");
  assert.equal(paper.category, "ECG, ETT & CTG Paper"); assert.equal(paper.costPrice, 800);
  // a 0 in the remarks column is not a remark
  assert.equal(bySku(rows, "121105").notes, "");
}

test("TECHNOKIT price list: Excel gives every category, SKU, brand, pack size, TP and MRP", async () => {
  const ctx = await read([fixture("xlsx")]);
  checkTechnokit(ctx.rows);
});

test("TECHNOKIT price list: the PDF gives exactly the same products as the Excel file", async () => {
  const [x, p] = [await read([fixture("xlsx")]), await read([fixture("pdf")])];
  checkTechnokit(p.rows);
  const pick = (r) => [r.sku, r.name, r.category, r.brand, r.packSize, r.costPrice, r.price, r.discountPrice, JSON.stringify(r.info)];
  assert.deepEqual(p.rows.map(pick), x.rows.map(pick));
});

test("numbers, text clean-up and categories", () => {
  assert.equal(T.toNumber("3,13,600.00"), 313600);
  assert.equal(T.toNumber("৳ 1,250/-"), 1250);
  assert.equal(T.toNumber("১২৫০"), 1250);
  assert.equal(T.toNumber("Tk. 99.5"), 99.5);
  for (const empty of ["", "-", "0", "N/A", null]) assert.equal(T.toNumber(empty), null);
  assert.equal(T.cleanText("Bandage 4â€• x 5yds"), 'Bandage 4" x 5yds');
  assert.equal(T.tidyCategory("BLOOD PRESSURE MONITOR"), "Blood Pressure Monitor");
  assert.equal(T.tidyCategory("ECG, ETT & CTG PAPER"), "ECG, ETT & CTG Paper");
  assert.ok(T.codeLike("101101") && !T.codeLike("Blood Pressure"));
});

test("CSV with a header in any order, quoted commas and a missing price", async () => {
  const csv = 'Product Name,SKU,MRP,TP,Brand,Pack Size,Category\n"Gloves, sterile (L)",G-100,"1,200",900,Ansell,50 pairs/box,Gloves\nThermometer,TM-2,,300,Omron,1 pc,Thermo Meter\n';
  const { rows } = await read([{ name: "list.csv", buffer: Buffer.from(csv) }]);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].name, rows[0].sku, rows[0].price, rows[0].costPrice, rows[0].brand, rows[0].packSize, rows[0].category], ["Gloves, sterile (L)", "G-100", 1200, 900, "Ansell", "50 pairs/box", "Gloves"]);
  assert.equal(rows[1].price, null);
});

test("JSON list with variants", async () => {
  const json = [{ name: "Cotton Abaya Demo", sku: "AB-1", price: 2500, category: "Abaya", variants: [{ name: "M", sku: "AB-1-M", stock: 3 }, { name: "L", sku: "AB-1-L", stock: 2 }] }];
  const { rows } = await read([{ name: "products.json", buffer: Buffer.from(JSON.stringify(json)) }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].price, 2500);
  assert.deepEqual(rows[0].variants.map((v) => [v.name, v.stock]), [["M", 3], ["L", 2]]);
});

test("Word (.docx) table", async () => {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  const cell = (t) => `<w:tc><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:tc>`;
  const row = (...c) => `<w:tr>${c.map(cell).join("")}</w:tr>`;
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl>${row("Code", "Product Name", "Brand", "TP", "MRP")}${row("NEBULIZERS", "", "", "", "")}${row("104101", "Compressor Nebulizer", "Omron", "2,800", "3,500")}${row("104102", "Mesh Nebulizer", "Beurer", "6,000", "")}</w:tbl></w:body></w:document>`);
  const { rows } = await read([{ name: "list.docx", buffer: await zip.generateAsync({ type: "nodebuffer" }) }]);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].sku, rows[0].name, rows[0].brand, rows[0].costPrice, rows[0].price, rows[0].category], ["104101", "Compressor Nebulizer", "Omron", 2800, 3500, "Nebulizers"]);
  assert.equal(rows[1].price, null);
});

test("Excel with a picture in the row", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Products");
  ws.addRow(["SKU", "Product Name", "Price", "Photo"]);
  ws.addRow(["P-1", "Blue Mug", 450, ""]);
  ws.addRow(["P-2", "Red Mug", 470, ""]);
  ws.addImage(wb.addImage({ buffer: PNG, extension: "png" }), { tl: { col: 3, row: 2 }, ext: { width: 20, height: 20 } }); // row 3 = Red Mug
  const ctx = await read([{ name: "mugs.xlsx", buffer: Buffer.from(await wb.xlsx.writeBuffer()) }]);
  assert.equal(ctx.rows.length, 2);
  assert.equal((ctx.rows[0].embedded || []).length, 0);
  assert.equal(ctx.rows[1].embedded.length, 1);
});

test(".zip with a price list and photos: photos match by SKU, then name, then row number", async () => {
  const zip = new JSZip();
  zip.file("list.csv", "SKU,Product Name,Price\nA-10,Steel Bottle,800\nB-20,Glass Jar,350\nC-30,Clay Pot,500\n");
  zip.file("photos/A-10.png", PNG);
  zip.file("photos/glass jar.png", PNG);
  zip.file("photos/3.png", PNG);
  zip.file("__MACOSX/._A-10.png", "junk");
  zip.file("photos/unknown-thing.png", PNG);
  const ctx = await read([{ name: "catalogue.zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) }]);
  assert.equal(ctx.rows.length, 3);
  assert.equal(ctx.images.length, 4, "the __MACOSX file is skipped");
  const left = T.matchImages(ctx.rows, ctx.images);
  assert.deepEqual(ctx.rows.map((r) => (r.pending || []).map((p) => `${p.name}:${p.how}`)), [["photos/A-10.png:sku"], ["photos/glass jar.png:name"], ["photos/3.png:order"]]);
  assert.deepEqual(left.map((i) => i.name), ["photos/unknown-thing.png"]);
});

test("free text without a table: simple lines are read, nothing is invented", () => {
  const rows = T.rowsFromTextPatterns("Price list\nOmron M2 Blood Pressure Monitor - Tk 3,450\nDigital Thermometer: 350 taka\nCall us: 01711000000\nDelivery charge - 120\nTotal: 3,800\n", "notes.txt");
  assert.deepEqual(rows.map((r) => [r.name, r.price]), [["Omron M2 Blood Pressure Monitor", 3450], ["Digital Thermometer", 350]]);
});

test("old binary Excel / Word files get a clear message", async () => {
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(100)]);
  const ctx = await read([{ name: "old.xls", buffer: ole }, { name: "old.doc", buffer: ole }]);
  assert.equal(ctx.rows.length, 0);
  assert.match(ctx.warnings.join(" "), /save as \.xlsx/i);
  assert.match(ctx.warnings.join(" "), /\.docx/);
});
