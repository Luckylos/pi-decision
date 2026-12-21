import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTypeSafe, noul, providerBackend } from "../src/index.js";
import { credentialId } from "../src/credentials.js";
import { resolveSessionRoute } from "../src/extension-core.js";

const blue = { host: "https://blue.invalid", path: "/judge", protocol: "systemone", keyEnv: "BLUE_JUDGE_KEY", defaultModel: "~Test/Case:free",
  models: { "other": { stateFormat: "trajectory" as const } } };
const green = { host: "http://127.0.0.1:3434", path: "/decide", protocol: "openrouter-decisions", keyEnv: "GREEN_JUDGE_KEY", defaultModel: "abc" };

test("aliases share the client pipeline but isolate targets, auth, model overrides and reported costs", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-"));
  const env = process.env;
  process.env = { ...env, PI_CODING_AGENT_DIR: dir, BLUE_JUDGE_KEY: "synthetic-blue-key", GREEN_JUDGE_KEY: "synthetic-green-key" };
  t.after(() => { process.env = env; rmSync(dir, { recursive: true }); });
  mkdirSync(join(dir,"pi-typesafe"));
  const configure = (providers: unknown) => writeFileSync(join(dir,"pi-typesafe","providers.json"), JSON.stringify({providers}));
  configure({blue,green});
  const seen: unknown[] = [];
  for (const alias of ["blue","green"]) {
    const route = resolveSessionRoute({PI_TYPESAFE_BACKEND:alias});
    assert.equal(route.status,"valid");
    const client = createTypeSafe({backend:providerBackend(alias),fetch:async (url,init) => {
      const body = JSON.parse(String(init?.body));
      seen.push([String(url),new Headers(init?.headers).get("authorization"),body.model,body.state,init?.redirect]);
      return Response.json({model:body.model,answers:{ok:{type:"noul",noul:0.8}},usage:{input_tokens:10,output_tokens:1,...(alias==="green"?{cost:0}:{})}});
    }});
    const result = await client.evaluate({state:"demo", questions:{ok:noul("OK?")}});
    assert.equal(result.reportedCostUsd,alias==="green"?0:undefined);
    if(alias==="blue") {
      assert.deepEqual(await client.listModels(),["~Test/Case:free","other"]);
      await client.evaluate({model:"other",state:"demo",questions:{ok:noul("OK?")}});
    } else assert.equal(client.getUsage().estimatedUsd,0);
  }
  assert.deepEqual(seen,[
    ["https://blue.invalid/judge","Bearer synthetic-blue-key","~Test/Case:free","demo","error"],
    ["https://blue.invalid/judge","Bearer synthetic-blue-key","other",[{role:"user",content:"demo"}],"error"],
    ["http://127.0.0.1:3434/decide","Bearer synthetic-green-key","abc","demo","error"],
  ]);
  const old = credentialId(providerBackend("blue"));
  configure({blue:{...blue,path:"/new"}});
  assert.notEqual(old,credentialId(providerBackend("blue")));
  for(const entry of [{...blue,host:"http://example.org"},{...blue,path:"//evil"},{...blue,protocol:"chat"},{...blue,keyEnv:"OPENROUTER_API_KEY"},{...blue,apiKey:"forbidden"}]){
    configure({blue:entry});
    assert.throws(()=>providerBackend("blue"));
  }
  configure({blue,openrouter:blue});
  assert.throws(()=>providerBackend("blue"));
});

test("loopback HTTP: discovery, manual batch, status errors, cancellation and redirect safety", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-"));
  const env = process.env;
  process.env = { ...env, PI_CODING_AGENT_DIR: dir };
  const received: string[] = [];
  let status = 200;
  const server = createServer(async (req, res) => {
    received.push(req.url!);
    res.setHeader("content-type", "application/json");
    if (req.url === "/list") {
      res.end(JSON.stringify({ data: [{ id: "remote" }] }));
      return;
    }
    if (status === 307) res.setHeader("location", "/redirected");
    res.statusCode = status;
    if (status !== 200) {
      res.end(JSON.stringify({ error: { message: "sensitive-test-key and synthetic content" } }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    res.end(JSON.stringify({ model: body.model, answers: { ok: { type: "noul", noul: 0.56 } },
      usage: { input_tokens: 10, output_tokens: 0, cost: 0 } }));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    process.env = env;
    rmSync(dir, { recursive: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const backend = { ...blue, protocol: "openrouter-decisions" as const, label: "loopback", host: "http://127.0.0.1:" + address.port,
    modelsPath: "/list", modelsField: "data", modelsIdField: "id" };
  const client = createTypeSafe({ backend, apiKey: "sensitive-test-key" });
  assert.deepEqual(await client.listModels(), ["~Test/Case:free", "other", "remote"]);
  const request = { model: "MissingFromList", state: "synthetic content", questions: { ok: noul("OK?") } };
  const batch = await client.evaluateMany([request, request]);
  assert.equal(batch.model, "MissingFromList");
  assert.deepEqual(received, ["/list", "/judge", "/judge"]);
  for (status of [401, 403, 404, 422, 429, 503, 307]) {
    await assert.rejects(client.evaluate(request), (error: Error & { status?: number }) => {
      assert.doesNotMatch(error.message, /sensitive-test-key|synthetic content/);
      if (status !== 307) assert.equal(error.status, status);
      return true;
    });
  }
  assert.equal(received.length, 10);
  assert.ok(!received.includes("/redirected"));
  await assert.rejects(client.evaluate(request, { signal: AbortSignal.abort() }), /cancelled/);
  assert.equal(received.length, 10);
});
