// serialbench-js: cross-language benchmark harness, JavaScript (wasm) runtime.
// Measures the canonical fixtures with the tris wasm bindings
// (leptris / yeptris / teptris), writing the shared data-repo schema.
//
// Usage: node harness.mjs <fixtures-dir> <out-results-yaml> [format]
// Formats: xml yaml toml (default: all).

import { performance } from "node:perf_hooks";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import * as leptris from "leptris";
import * as teptris from "teptris";
import * as yeptris from "yeptris";
import { XMLParser as FxpParser } from "fast-xml-parser";
import { parseDocument as Hp2ParseDocument } from "htmlparser2";
import { parse as Yaml22Parse, stringify as Yaml22Stringify } from "yaml";
import { parse as SmolTomlParse, stringify as SmolTomlStringify } from "smol-toml";
import cborPkg from "cbor";
const cbor = cborPkg.default ?? cborPkg;

// Adapter versions, kept in lockstep with package.json dependencies.
const LEPTRIS_VERSION = "0.1.139";
const TEPTRIS_VERSION = "0.3.51";
const YEPTRIS_VERSION = "0.6.127";
const FXP_VERSION = "5.11.2";
const HP2_VERSION = "12.0.0";
const YAML22_VERSION = "2.9.1";
const SMOL_TOML_VERSION = "1.9.1";
const CBOR_VERSION = "11.0.1";

const WARMUP = 3;
const ITERS = { small: 10, medium: 3, large: 1 };
const SIZES = ["small", "medium", "large"];

const rows = [];

async function bench(adapter, format, op, size, work) {
  for (let i = 0; i < WARMUP; i++) await work();
  const start = performance.now();
  const iters = ITERS[size];
  for (let i = 0; i < iters; i++) await work();
  const elapsed = (performance.now() - start) / 1000;
  rows.push({
    adapter,
    format,
    size,
    op,
    time_per_iteration: elapsed / iters,
    iterations_per_second: iters / elapsed,
  });
}

function readFixture(dir, size, ext) {
  const p = `${dir}/${size}.${ext}`;
  if (!existsSync(p)) {
    console.error(`missing ${p}`);
    return null;
  }
  return readFileSync(p, "utf8");
}

async function benchJson(ctx, size) {
  const data = readFixture(ctx.dir, size, "json");
  if (data == null) return;
  await ctx.bench("native-json", "json", "parsing", size, async () => {
    JSON.parse(data);
  });
  // columnar tape parse (#48): one C pass, records instead of a tree
  await ctx.bench("yeptris-tape", "json", "parsing", size, async () => {
    const tape = await yeptris.parseJsonTape(data);
    await tape.columns();
  });
  // the strict-JSON DOM door (yeptris-ts#103, wasm 0.6.121): parseJson /
  // serializeJson — the ruby/py/C yeptris-json parse/generation pair
  // (Yeptris::JSON.load/dump, yeptris.json.loads/dumps, yeptris_parse_json)
  await ctx.bench("yeptris-json", "json", "parsing", size, async () => {
    await yeptris.parseJson(data);
  });
  await ctx.bench("yeptris-json", "json", "generation", size, async () => {
    const value = await yeptris.parseJson(data);
    await yeptris.serializeJson(value);
  });
  // JSON Schema validation (compileSchema, wasm 0.6.119): one compiled
  // schema per canonical shape, raw bytes validated per iteration
  const jschema = await jsonSchemaFor(ctx, data);
  await ctx.bench("yeptris-schema", "json", "validation", size, async () => {
    jschema.isValid(data);
  });
  // compiled plan face (json grammar; same core the yaml face walks) —
  // parse+walk per iteration, mirroring the ruby/py/C faces
  await ctx.bench("yeptris-json-plan", "json", "plan", size, async () => {
    const plan = await jsonPlanFor(data);
    const r = plan.walk(data);
    r.free();
  });
  await ctx.bench("native-json", "json", "generation", size, async () => {
    JSON.stringify(JSON.parse(data));
  });
}

// per-shape plan specs — the canonical json fixtures (plain key names)
const JSON_PLANS = {
  "small": {
    kind: "map", path: ["config", "database"],
    children: [
      { name: "host", kind: "str" }, { name: "port", kind: "int" },
      { name: "name", kind: "str" }, { name: "user", kind: "str" },
      { name: "password", kind: "str" },
    ],
  },
  "medium": {
    kind: "seq", path: ["users"],
    children: [
      { name: "id", kind: "int" }, { name: "name", kind: "str" },
      { name: "email", kind: "str" }, { name: "created_at", kind: "str" },
    ],
  },
  "large": {
    kind: "map", path: ["dataset", "records"],
    children: [
      { name: "id", kind: "int" }, { name: "timestamp", kind: "str" },
    ],
  },
};

const jsonPlans = {};
async function jsonPlanFor(data) {
  const stem = data.includes('"users"') ? "medium" : data.includes('"dataset"') ? "large" : "small";
  return (jsonPlans[stem] ??= await yeptris.compilePlan(JSON_PLANS[stem]));
}

const jsonSchemas = {};
async function jsonSchemaFor(ctx, data) {
  const stem = data.includes('"users"') ? "users" : data.includes('"dataset"') ? "dataset" : "config";
  return (jsonSchemas[stem] ??= await yeptris.compileSchema(readFixture(ctx.dir, stem, "schema.json")));
}

// per-shape XML plan specs — the ruby/py dialect: nested rows recurse
// via plan, and wrapper elements (records -> record) need their own
// intermediate plan
const XML_PLANS = {
  "config": {
    name: "config",
    children: [
      { name: "database", kind: "nested", plan: {
        name: "database",
        children: ["host", "port", "name", "user", "password"].map((f) => ({ name: f, kind: "scalar" })),
      } },
      { name: "cache", kind: "nested", plan: {
        name: "cache",
        children: [{ name: "enabled", kind: "scalar" }, { name: "ttl", kind: "scalar" }],
      } },
    ],
  },
  "users": {
    name: "users",
    children: [
      { name: "user", kind: "nested", plan: {
        name: "user",
        attributes: [{ name: "id", kind: "scalar" }],
        children: [
          { name: "name", kind: "scalar" },
          { name: "email", kind: "scalar" },
          { name: "created_at", kind: "scalar" },
          { name: "profile", kind: "nested", plan: {
            name: "profile",
            children: [
              { name: "age", kind: "scalar" },
              { name: "city", kind: "scalar" },
              { name: "preferences", kind: "nested", plan: {
                name: "preferences",
                children: [
                  { name: "theme", kind: "scalar" },
                  { name: "notifications", kind: "scalar" },
                ],
              } },
            ],
          } },
        ],
      } },
    ],
  },
  "dataset": {
    name: "dataset",
    children: [
      { name: "header", kind: "nested", plan: {
        name: "header",
        children: ["created", "count", "format"].map((f) => ({ name: f, kind: "scalar" })),
      } },
      { name: "records", kind: "nested", plan: {
        name: "records",
        children: [
          { name: "record", kind: "nested", plan: {
            name: "record",
            attributes: [{ name: "id", kind: "scalar" }],
            children: [
              { name: "timestamp", kind: "scalar" },
              { name: "data", kind: "nested", plan: {
                name: "data",
                children: ["field1", "field2", "field3"].map((f) => ({ name: f, kind: "scalar" })),
              } },
              { name: "metadata", kind: "nested", plan: {
                name: "metadata",
                children: ["source", "version", "checksum"].map((f) => ({ name: f, kind: "scalar" })),
              } },
            ],
          } },
        ],
      } },
    ],
  },
};

const xmlPlans = {};
async function leptrisPlanFor(stem) {
  return (xmlPlans[stem] ??= await leptris.planBuild(XML_PLANS[stem]));
}

async function benchXml(ctx, size) {
  const data = readFixture(ctx.dir, size, "xml");
  if (data == null) return;
  // validation faces: per-size schema follows the document shape
  // (config/users/dataset), compiled/parsed once per stem
  const stem = size === "small" ? "config" : size === "medium" ? "users" : "dataset";
  const xsdId = await leptris.xsdCompile(readFixture(ctx.dir, stem, "xsd"));
  const schId = await leptris.schematronCompile(readFixture(ctx.dir, stem, "sch"));
  await ctx.bench("leptris", "xml", "parsing", size, async () => {
    const id = await leptris.load(data);
    await leptris.close(id);
  });
  await ctx.bench("leptris-xsd", "xml", "validation", size, async () => {
    const id = await leptris.load(data);
    await leptris.xsdValidate(xsdId, id);
    await leptris.close(id);
  });
  await ctx.bench("leptris-schematron", "xml", "validation", size, async () => {
    const id = await leptris.load(data);
    await leptris.schematronValidate(schId, id);
    await leptris.close(id);
  });
  await leptris.xsdClose(xsdId);
  await leptris.schematronClose(schId);
  await ctx.bench("leptris", "xml", "generation", size, async () => {
    const id = await leptris.load(data);
    try {
      await leptris.xml(id);
    } finally {
      await leptris.close(id);
    }
  });
  // c14n (leptris-wasm 0.1.92 — leptris-ts#105): canonical form per
  // iteration, doc load inside like the validation faces
  await ctx.bench("leptris-c14n", "xml", "c14n", size, async () => {
    const id = await leptris.load(data);
    try {
      await leptris.canonicalize(id);
    } finally {
      await leptris.close(id);
    }
  });
  // tree diff: both sides parse inside the face, mirroring C/ruby/py
  await ctx.bench("leptris-diff", "xml", "diff", size, async () => {
    const a = await leptris.load(data);
    const b = await leptris.load(data);
    try {
      const diff = await leptris.diffOpen(a, b, { ignoreWs: true });
      try {
        await leptris.diffOps(diff);
      } finally {
        await leptris.diffClose(diff);
      }
    } finally {
      await leptris.close(a);
      await leptris.close(b);
    }
  });
  // descriptor plan walk (0.1.92): compile once per stem, parse+walk
  // per iteration — the ruby/py dialect (nested rows recurse via plan)
  const planId = await leptrisPlanFor(stem);
  await ctx.bench("leptris-plan", "xml", "plan", size, async () => {
    const id = await leptris.load(data);
    try {
      await leptris.planWalk(planId, id);
    } finally {
      await leptris.close(id);
    }
  });
  const fxp = new FxpParser();
  await ctx.bench("fast-xml-parser", "xml", "parsing", size, async () => {
    fxp.parse(data);
  });
  await ctx.bench("leptris", "xml", "xpath", size, async () => {
    const id = await leptris.load(data);
    try {
      for (const q of ["//user | //record", "//user[@id='101']", "//preferences/theme"]) {
        await leptris.xpath(id, q);
      }
    } finally {
      await leptris.close(id);
    }
  });
  // XSLT 1.0 / 3.0 (leptris-wasm 0.1.128 — leptris-ts#148): parse +
  // compile + apply per iteration, the ruby/C/py contract; @version on
  // the stylesheet selects the 1.0 or 3.0 lane
  const xsl10 = readFileSync(`${ctx.dir}/transform.xsl`, "utf8");
  const xsl30 = readFileSync(`${ctx.dir}/transform30.xsl`, "utf8");
  for (const [op, styleSrc] of [["xslt", xsl10], ["xslt30", xsl30]]) {
    await ctx.bench("leptris", "xml", op, size, async () => {
      const id = await leptris.load(data);
      try {
        const style = await leptris.xsltCompile(styleSrc);
        try {
          await leptris.xsltApply(style, id);
        } finally {
          await leptris.xsltClose(style);
        }
      } finally {
        await leptris.close(id);
      }
    });
  }
  // XQuery (leptris-wasm 0.1.128): parse once, the canonical two
  // expressions (C/py parity); fused compile+eval+free per call
  await ctx.bench("leptris", "xml", "xquery", size, async () => {
    const id = await leptris.load(data);
    try {
      for (const q of ["count(//user | //record)", "//record[@id='101']/data/field1"]) {
        await leptris.xquery(id, q);
      }
    } finally {
      await leptris.close(id);
    }
  });
  // pull-streaming (leptris-wasm 0.1.128): every event of the document
  // in one call (open + drain + close), the streaming counterpart of
  // tree()
  await ctx.bench("leptris", "xml", "streaming", size, async () => {
    await leptris.streamEvents(data);
  });
}

async function benchHtml(ctx, size) {
  const data = readFixture(ctx.dir, size, "html");
  if (data == null) return;
  // leptris-wasm HTML faces (leptris-ts#135): `leptris` = the html4
  // (libxml2/Nokogiri-parity) lane, the same face ruby/py/rust price;
  // the WHATWG engine is priced separately as `leptris-whatwg`
  await ctx.bench("leptris", "html", "parsing", size, async () => {
    const id = await leptris.parseHtml(data, { mode: "html4" });
    await leptris.close(id);
  });
  await ctx.bench("leptris-whatwg", "html", "parsing", size, async () => {
    const id = await leptris.parseHtml(data);
    await leptris.close(id);
  });
  await ctx.bench("leptris", "html", "generation", size, async () => {
    const id = await leptris.parseHtml(data, { mode: "html4" });
    try {
      await leptris.xml(id);
    } finally {
      await leptris.close(id);
    }
  });
  await ctx.bench("htmlparser2", "html", "parsing", size, async () => {
    Hp2ParseDocument(data);
  });
  // html xpath over the html4 document — the ruby/py query set
  await ctx.bench("leptris", "html", "xpath", size, async () => {
    const id = await leptris.parseHtml(data, { mode: "html4" });
    try {
      for (const q of ["//user | //record", "//user[@id='101']", "//preferences/theme"]) {
        await leptris.xpath(id, q);
      }
    } finally {
      await leptris.close(id);
    }
  });
}

async function benchYaml(ctx, size) {
  const data = readFixture(ctx.dir, size, "yaml");
  if (data == null) return;
  // yeptris-wasm restored: 0.6.8x fixed the silent-empty core (#4) and
  // ships the compiled-plan face (#48)
  await ctx.bench("yeptris", "yaml", "parsing", size, async () => {
    await yeptris.load(data);
  });
  await ctx.bench("yeptris", "yaml", "generation", size, async () => {
    const doc = await yeptris.load(data);
    await yeptris.dump(doc);
  });
  // pull-event stream (the recorder's bulk drain): every event of the
  // stream in one wasm crossing — the ruby/py streaming face
  await ctx.bench("yeptris", "yaml", "streaming", size, async () => {
    await yeptris.events(data);
  });
  await ctx.bench("yeptris-plan", "yaml", "plan", size, async () => {
    const plan = await yeptrisPlanFor(data);
    await plan.walk(data);
  });
  await ctx.bench("yaml22", "yaml", "parsing", size, async () => {
    Yaml22Parse(data);
  });
  await ctx.bench("yaml22", "yaml", "generation", size, async () => {
    Yaml22Stringify(Yaml22Parse(data));
  });
}

// per-shape plan specs — the canonical yaml uses symbol-style keys,
// parsed to ":config"/":host" (leading colon only)
const YAML_PLANS = {
  "small": {
    kind: "map", path: [":config", ":database"],
    children: [
      { name: ":host", kind: "str" }, { name: ":port", kind: "int" },
      { name: ":name", kind: "str" }, { name: ":user", kind: "str" },
      { name: ":password", kind: "str" },
    ],
  },
  "medium": {
    kind: "seq", path: [":users"],
    children: [
      { name: ":id", kind: "int" }, { name: ":name", kind: "str" },
      { name: ":email", kind: "str" }, { name: ":created_at", kind: "str" },
    ],
  },
  "large": {
    kind: "map", path: [":dataset", ":records"],
    children: [
      { name: ":id", kind: "int" }, { name: ":timestamp", kind: "str" },
    ],
  },
};

const yamlPlans = {};
async function yeptrisPlanFor(data) {
  const stem = data.includes(":users") ? "medium" : data.includes(":dataset") ? "large" : "small";
  return (yamlPlans[stem] ??= await yeptris.compilePlan(YAML_PLANS[stem]));
}

// cbor leg: the platform codec + the yeptris-wasm binary faces
// (loadCbor/dumpCbor, wasm 0.6.119)
async function benchCbor(ctx, size) {
  const p = `${ctx.dir}/${size}.cbor`;
  if (!existsSync(p)) {
    console.error(`missing ${p}`);
    return;
  }
  // binary fixture: read bytes, not text
  const data = readFileSync(p);
  await ctx.bench("cbor", "cbor", "parsing", size, async () => {
    cbor.decode(data);
  });
  await ctx.bench("cbor", "cbor", "generation", size, async () => {
    cbor.encodeCanonical(cbor.decode(data));
  });
  await ctx.bench("yeptris-cbor", "cbor", "parsing", size, async () => {
    await yeptris.loadCbor(data);
  });
  await ctx.bench("yeptris-cbor", "cbor", "generation", size, async () => {
    const value = await yeptris.loadCbor(data);
    await yeptris.dumpCbor(value);
  });
}

async function benchToml(ctx, size) {
  const data = readFixture(ctx.dir, size, "toml");
  if (data == null) return;
  await ctx.bench("teptris", "toml", "parsing", size, async () => {
    ctx.teptris.loads(data);
  });
  await ctx.bench("teptris", "toml", "generation", size, async () => {
    ctx.teptris.dump(ctx.teptris.loads(data));
  });
  // TOML schema validation (teptris compileSchema, 0.3.47): one
  // compiled schema per canonical shape, raw bytes validated per iteration
  const tschema = tomlSchemaFor(ctx, data);
  await ctx.bench("teptris-schema", "toml", "validation", size, async () => {
    tschema.isValid(data);
  });
  // compiled plan face (descriptor materialization — planBuild takes a
  // rows array, strings are scalars, { name, rows } recurses),
  // mirroring the py/C/ruby faces
  await ctx.bench("teptris-plan", "toml", "plan", size, async () => {
    const plan = teptrisPlanFor(ctx, data);
    ctx.teptris.planWalk(plan, data);
  });
  await ctx.bench("smol-toml", "toml", "parsing", size, async () => {
    SmolTomlParse(data);
  });
  await ctx.bench("smol-toml", "toml", "generation", size, async () => {
    SmolTomlStringify(SmolTomlParse(data));
  });
}

// per-shape plan specs — the canonical toml fixtures
const TOML_PLANS = {
  "small": [
    { name: "config", rows: [
      { name: "database", rows: ["host", "port", "name", "user", "password"] },
      { name: "cache", rows: ["enabled", "ttl"] },
    ] },
  ],
  "medium": [
    { name: "users", rows: ["id", "name", "email", "created_at"] },
  ],
  "large": [
    { name: "dataset", rows: [
      { name: "header", rows: ["created", "count", "format"] },
      { name: "records", rows: ["id", "timestamp"] },
    ] },
  ],
};

const tomlPlans = {};
function teptrisPlanFor(ctx, data) {
  const stem = /\[\[users\]\]/.test(data) ? "medium" : /\[dataset\]|\[\[.*records\]\]/.test(data) ? "large" : "small";
  return (tomlPlans[stem] ??= ctx.teptris.planBuild(TOML_PLANS[stem]));
}

const tomlSchemas = {};
function tomlSchemaFor(ctx, data) {
  const stem = /\[\[users\]\]/.test(data) ? "users" : /\[dataset\]|\[\[.*records\]\]/.test(data) ? "dataset" : "config";
  return (tomlSchemas[stem] ??= ctx.teptris.compileSchema(readFixture(ctx.dir, stem, "schema.json")));
}

function osFamily() {
  switch (process.platform) {
    case "darwin": return "macos";
    case "linux": return "linux";
    case "win32": return "windows";
    default: return process.platform;
  }
}

function arch() {
  return process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x86_64" : process.arch;
}

const runtimeVersion = process.version.replace(/^v/, "");
const platformLabel = process.env.SERIALBENCH_PLATFORM ?? `local-${arch()}`;

async function main() {
  const [, , fixtures, outPath, want] = process.argv;
  if (!fixtures || !outPath) {
    console.error("usage: node harness.mjs <fixtures-dir> <out-yaml> [format]");
    process.exit(2);
  }
  const formats = want ? [want] : ["json", "xml", "html", "yaml", "toml", "cbor"];

  // leptris exposes init(); yeptris initializes lazily inside load/dump.
  if (typeof leptris.init === "function") await leptris.init();

  // teptris's init() returns the API object; its namespace exports only init.
  const teptrisApi = await teptris.init();
  const ctx = { dir: fixtures, bench, teptris: teptrisApi };

  for (const size of SIZES) {
    if (formats.includes("json")) await benchJson(ctx, size);
    if (formats.includes("xml")) await benchXml(ctx, size);
    if (formats.includes("html")) await benchHtml(ctx, size);
    if (formats.includes("yaml")) await benchYaml(ctx, size);
    if (formats.includes("toml")) await benchToml(ctx, size);
    if (formats.includes("cbor")) await benchCbor(ctx, size);
  }

  let out = "";
  out += "platform:\n";
  out += `  platform_string: ${platformLabel}-js-${runtimeVersion}\n`;
  out += "  kind: wasm\n";
  out += `  os: ${osFamily()}\n`;
  out += `  arch: ${arch()}\n`;
  out += "  runtime: js\n";
  out += `  runtime_version: ${runtimeVersion}\n`;
  out += "benchmark_config:\n";
  out += "  name: js-full\n";
  out += "  formats: [json, xml, html, yaml, toml, cbor]\n";
  out += "  operations: [parsing, generation, xpath, xquery, xslt, xslt30, validation, streaming, c14n, diff, plan]\n";
  out += "benchmark_result:\n";
  out += "  serializers:\n";
  out += `    - {name: leptris, format: xml, version: '${LEPTRIS_VERSION}', features: {xpath: true, xquery: true, xslt: true, xslt30: true, streaming: true, wasm: true}}\n`;
  out += `    - {name: teptris, format: toml, version: '${TEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: yeptris, format: yaml, version: '${YEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: leptris-xsd, format: xml, version: '${LEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: leptris-schematron, format: xml, version: '${LEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: leptris-c14n, format: xml, version: '${LEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: leptris-diff, format: xml, version: '${LEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: leptris-plan, format: xml, version: '${LEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: yeptris-plan, format: yaml, version: '${YEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: yeptris-json, format: json, version: '${YEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: yeptris-schema, format: json, version: '${YEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: yeptris-tape, format: json, version: '${YEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: yeptris-json-plan, format: json, version: '${YEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: yeptris-cbor, format: cbor, version: '${YEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: teptris-plan, format: toml, version: '${TEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: teptris-schema, format: toml, version: '${TEPTRIS_VERSION}', features: {wasm: true}}\n`;
  out += `    - {name: native-json, format: json, version: '${runtimeVersion}', features: {native: true}}\n`;
  out += `    - {name: fast-xml-parser, format: xml, version: '${FXP_VERSION}', features: {}}\n`;
  out += `    - {name: leptris, format: html, version: '${LEPTRIS_VERSION}', features: {html4: true, wasm: true}}\n`;
  out += `    - {name: leptris-whatwg, format: html, version: '${LEPTRIS_VERSION}', features: {whatwg: true, wasm: true}}\n`;
  out += `    - {name: htmlparser2, format: html, version: '${HP2_VERSION}', features: {}}\n`;
  out += `    - {name: yaml22, format: yaml, version: '${YAML22_VERSION}', features: {}}\n`;
  out += `    - {name: smol-toml, format: toml, version: '${SMOL_TOML_VERSION}', features: {}}\n`;
  out += `    - {name: cbor, format: cbor, version: '${CBOR_VERSION}', features: {}}\n`;
  for (const op of ["parsing", "generation", "xpath", "xquery", "xslt", "xslt30", "validation", "streaming", "c14n", "diff", "plan"]) {
    // cbor rows ride the same parsing/generation keys
    out += `  ${op}:\n`;
    for (const row of rows) {
      if (row.op === op) {
        out += `    - {adapter: ${row.adapter}, format: ${row.format}, data_size: ${row.size}, time_per_iteration: ${row.time_per_iteration.toFixed(9)}, iterations_per_second: ${row.iterations_per_second.toFixed(6)}}\n`;
      }
    }
  }
  writeFileSync(outPath, out);
  console.log(`rows: ${rows.length}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
