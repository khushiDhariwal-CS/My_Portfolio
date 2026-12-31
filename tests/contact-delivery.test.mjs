import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { z } from "zod";

const source = fs.readFileSync(new URL("../src/app/api/contact/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function setup(env, outcomes = []) {
  const deliveries = [];
  const mockResend = class {
    emails = {
      send: async (payload) => {
        deliveries.push(payload);
        return outcomes[deliveries.length - 1] ?? { data: { id: "mock-email" }, error: null };
      },
    };
  };
  const context = {
    exports: {},
    process: { env },
    console: { warn() {}, error() {} },
    require: (name) => {
      if (name === "next/server") return { NextResponse: Response };
      if (name === "resend") return { Resend: mockResend };
      if (name === "zod") return { z };
      throw new Error("Unexpected import: " + name);
    },
  };
  vm.runInNewContext(compiled, context, { filename: "contact/route.ts" });
  const request = new Request("http://localhost/api/contact", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Test Visitor",
      email: "visitor@example.test",
      subject: "Test inquiry",
      message: "Synthetic test message, never sent.",
    }),
  });
  return { post: () => context.exports.POST(request), deliveries };
}

test("missing delivery configuration fails without claiming success", async () => {
  const { post, deliveries } = setup({});
  const response = await post();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).success, undefined);
  assert.equal(deliveries.length, 0);
});

test("provider rejection does not reroute a visitor message or disclose provider details", async () => {
  const { post, deliveries } = setup(
    { RESEND_API_KEY: "mock-only", CONTACT_TO_EMAIL: "owner@example.test" },
    [{ data: null, error: { message: "Sandbox only allows (other@example.test)" } }],
  );
  const response = await post();
  assert.equal(response.status, 502);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].to, "owner@example.test");
  assert.doesNotMatch(JSON.stringify(await response.json()), /other@example\.test/);
});

test("successful delivery uses the configured owner and sends a visitor acknowledgment", async () => {
  const { post, deliveries } = setup({
    RESEND_API_KEY: "mock-only",
    CONTACT_TO_EMAIL: "owner@example.test",
  });
  const response = await post();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).success, true);
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].to, "owner@example.test");
  assert.equal(deliveries[0].replyTo, "visitor@example.test");
  assert.equal(deliveries[1].to, "visitor@example.test");
});

test("acknowledgment rejection does not invalidate successfully delivered inquiry", async () => {
  const { post, deliveries } = setup(
    { RESEND_API_KEY: "mock-only", CONTACT_TO_EMAIL: "owner@example.test" },
    [{ data: { id: "mock-owner" }, error: null }, { data: null, error: { message: "unverified domain" } }],
  );
  const response = await post();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).success, true);
  assert.equal(deliveries.length, 2);
});
