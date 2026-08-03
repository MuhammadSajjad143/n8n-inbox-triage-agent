#!/usr/bin/env node
/**
 * Unit tests for the JavaScript inside the workflow's Code nodes.
 *
 * The jsCode is extracted straight out of workflows/inbox-triage-agent.json
 * and executed in a tiny harness that fakes n8n's $json / $('Node') /
 * $workflow / $execution globals — so what we test is exactly what runs
 * inside n8n, not a copy that can drift.
 *
 * Run: node scripts/test-parse-logic.mjs
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const wf = JSON.parse(
  readFileSync(join(here, "..", "workflows", "inbox-triage-agent.json"), "utf8"),
);

function codeOf(nodeName) {
  const node = wf.nodes.find((n) => n.name === nodeName);
  if (!node) throw new Error(`node not found: ${nodeName}`);
  return node.parameters.jsCode;
}

function runNode(jsCode, { json, nodes = {} }) {
  const $ = (name) => {
    if (!(name in nodes)) throw new Error(`no stub for $('${name}')`);
    return { item: { json: nodes[name] }, first: () => ({ json: nodes[name] }) };
  };
  const fn = new Function("$json", "$", "$workflow", "$execution", jsCode);
  return fn(json, $, { name: "Inbox Triage Agent" }, { id: "test-exec-1" });
}

const CONFIG = {
  spreadsheetId: "SHEET123",
  maxBodyChars: 4000,
  label_sales: "Label_1",
  label_support: "Label_2",
  label_spam: "SPAM",
  label_other: "Label_4",
};

const EMAIL = {
  messageId: "msg-1",
  threadId: "thr-1",
  sender: "a@b.example",
  senderName: "Alice",
  subject: "Hello",
  bodyText: "some body",
  receivedAt: "2026-08-03T09:00:00.000Z",
};

let passed = 0;
let failed = 0;
function check(label, cond, extra = "") {
  if (cond) {
    passed++;
    console.log(`  [ok] ${label}`);
  } else {
    failed++;
    console.log(`  [FAIL] ${label} ${extra}`);
  }
}

const anthropic = (text) => ({
  content: [
    { type: "thinking", thinking: "" },
    { type: "text", text },
  ],
});
const openai = (text) => ({ choices: [{ message: { content: text } }] });

// ---------------------------------------------------------------- extract --
console.log("\nExtract Email Fields:");
{
  const sample = JSON.parse(
    readFileSync(join(here, "..", "samples", "sample-emails.json"), "utf8"),
  )[0];
  const out = runNode(codeOf("Extract Email Fields"), {
    json: sample,
    nodes: { "Workflow Config": CONFIG },
  });
  check("sender extracted from mailparser shape",
    out.json.sender === "sarah.chen@meridianlogistics.example");
  check("subject extracted", out.json.subject.startsWith("Quote request"));
  check("body text present", out.json.bodyText.includes("dispatch confirmation"));
  check("messageId preserved", out.json.messageId === "18f2a9c4d5e6b7a8");

  const huge = runNode(codeOf("Extract Email Fields"), {
    json: { ...sample, text: "x".repeat(10000) },
    nodes: { "Workflow Config": CONFIG },
  });
  check("body truncated to maxBodyChars", huge.json.bodyText.length <= 4020,
    `(len=${huge.json.bodyText.length})`);

  const htmlOnly = runNode(codeOf("Extract Email Fields"), {
    json: { id: "x", from: { text: "z@y.example" }, subject: "s",
            html: "<p>Hello <b>world</b></p>", date: "2026-01-01T00:00:00Z" },
    nodes: { "Workflow Config": CONFIG },
  });
  check("HTML-only email gets stripped text", htmlOnly.json.bodyText.includes("Hello"));
}

// -------------------------------------------------------------- parse -----
const PARSE = codeOf("Parse & Validate AI Output");
const parse = (response) =>
  runNode(PARSE, { json: response, nodes: { "Extract Email Fields": EMAIL } });

console.log("\nParse & Validate AI Output:");
{
  const good = '{"category": "sales", "summary": "Wants a quote for automation", "urgency": 4}';
  let out = parse(anthropic(good));
  check("valid Anthropic response accepted", out.json.aiValid === true);
  check("category propagated", out.json.category === "sales");
  check("urgency propagated as number", out.json.urgency === 4);
  check("email fields merged through", out.json.messageId === "msg-1");

  out = parse(openai(good));
  check("valid OpenAI-shaped response accepted", out.json.aiValid === true);

  out = parse(anthropic("```json\n" + good + "\n```"));
  check("markdown-fenced JSON salvaged", out.json.aiValid === true);

  out = parse(anthropic("Sure! Here is the result:\n" + good + "\nHope that helps."));
  check("JSON inside prose salvaged", out.json.aiValid === true);

  out = parse(anthropic('{"category": "SALES ", "summary": "s", "urgency": "4"}'));
  check("case/whitespace/string-number normalised", out.json.aiValid === true
    && out.json.category === "sales" && out.json.urgency === 4);

  out = parse(anthropic('{"category": "sales", "summary": "s", "urgency"'));
  check("truncated JSON rejected", out.json.aiValid === false);

  out = parse(anthropic('{"category": "billing", "summary": "s", "urgency": 3}'));
  check("unknown category rejected", out.json.aiValid === false);

  out = parse(anthropic('{"category": "sales", "summary": "s", "urgency": 9}'));
  check("urgency out of range rejected", out.json.aiValid === false);

  out = parse(anthropic('{"category": "sales", "summary": "", "urgency": 3}'));
  check("empty summary rejected", out.json.aiValid === false);

  out = parse(anthropic("I cannot classify this email."));
  check("plain prose rejected", out.json.aiValid === false);

  out = parse({ content: [] });
  check("empty content array rejected (e.g. refusal)", out.json.aiValid === false);

  out = parse({ unexpected: true });
  check("unknown response shape rejected without throwing", out.json.aiValid === false);
}

// ------------------------------------------------------- build record -----
console.log("\nBuild Triage Record:");
{
  const rec = runNode(codeOf("Build Triage Record"), {
    json: { ...EMAIL, aiValid: true, category: "sales", urgency: 4, summary: "s" },
    nodes: { "Workflow Config": CONFIG },
  });
  check("labelId resolved from config", rec.json.labelId === "Label_1");
  check("gmail deep link built", rec.json.gmailLink === "https://mail.google.com/mail/u/0/#all/msg-1");

  const spam = runNode(codeOf("Build Triage Record"), {
    json: { ...EMAIL, category: "spam" },
    nodes: { "Workflow Config": CONFIG },
  });
  check("spam maps to system SPAM label", spam.json.labelId === "SPAM");

  const none = runNode(codeOf("Build Triage Record"), {
    json: { ...EMAIL, category: "" },
    nodes: { "Workflow Config": CONFIG },
  });
  check("missing category defaults to other", none.json.category === "other"
    && none.json.labelId === "Label_4");
}

// ------------------------------------------------------- error record -----
console.log("\nBuild Error Record:");
{
  const out = runNode(codeOf("Build Error Record"), {
    json: { ...EMAIL, error: { message: "getaddrinfo ENOTFOUND api.anthropic.com",
                               node: { name: "Classify Email with AI" } } },
    nodes: { "Extract Email Fields": EMAIL },
  });
  check("error message captured", out.json["Error Message"].includes("ENOTFOUND"));
  check("failed node captured", out.json["Failed Node"] === "Classify Email with AI");
  check("email context captured", out.json["Email Sender"] === "a@b.example");

  const noStub = runNode(codeOf("Build Error Record"), {
    json: { error: { message: "boom" } },
    nodes: {}, // $('Extract Email Fields') throws -> must be caught inside
  });
  check("survives missing paired item", noStub.json["Error Message"] === "boom");
}

// -------------------------------------------------------------- result ----
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
