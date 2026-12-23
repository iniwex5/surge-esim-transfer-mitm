import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const rootDir = path.resolve(import.meta.dirname, "..");

const reqMod = require(path.join(rootDir, "scripts/gzip-json-request.js"));
const resMod = require(
  path.join(rootDir, "scripts/entitlement-response-logger.js")
);
const fixture = JSON.parse(
  fs.readFileSync(
    path.join(rootDir, "test/fixtures/sample-entitlement-flow.json"),
    "utf8"
  )
);

function makeEnv() {
  const logs = [];
  const notifications = [];
  const store = {};
  return {
    logs,
    notifications,
    store,
    log: (msg) => logs.push(msg),
    notify: (title, subtitle, body, options) =>
      notifications.push({ title, subtitle, body, options }),
    writeStore: (key, value) => {
      store[key] = String(value);
    }
  };
}

function buildGzipWithOptionalHeaders(payload) {
  const base = zlib.gzipSync(payload, { level: 6 });
  const extra = Buffer.from("EX");
  const extraField = Buffer.concat([
    Buffer.from([extra.length & 0xff, (extra.length >>> 8) & 0xff]),
    extra
  ]);
  const fname = Buffer.from("sample.json\0", "latin1");
  const fcomment = Buffer.from("test comment\0", "latin1");
  const fhcrc = Buffer.from([0x12, 0x34]);

  const header = Buffer.from(base.subarray(0, 10));
  header[3] = 0x04 | 0x08 | 0x10 | 0x02;
  return new Uint8Array(
    Buffer.concat([header, extraField, fname, fcomment, fhcrc, base.subarray(10)])
  );
}

test("gunzip interoperates with node zlib across levels and Huffman modes", () => {
  const samples = [
    Buffer.from(""),
    Buffer.from("[]"),
    Buffer.from(JSON.stringify(fixture.requests.step7)),
    Buffer.from("AAAAABBBBBCCCCC".repeat(1200) + JSON.stringify(fixture.requests.step6)),
    Buffer.from("{\"unicode\":\"测试通知🚀\"}")
  ];

  for (const level of [0, 1, 6, 9]) {
    for (const sample of samples) {
      const gz = new Uint8Array(zlib.gzipSync(sample, { level }));
      const inflated = reqMod.gunzip(gz);
      assert.deepEqual(Buffer.from(inflated), sample);
    }
  }

  const fixedSample = Buffer.from("abcde");
  const fixedGz = new Uint8Array(
    zlib.gzipSync(fixedSample, { level: 1, strategy: zlib.constants.Z_FIXED })
  );
  assert.deepEqual(Buffer.from(reqMod.gunzip(fixedGz)), fixedSample);

  const withHeaders = buildGzipWithOptionalHeaders(
    Buffer.from(JSON.stringify(fixture.requests.step3))
  );
  assert.equal(
    reqMod.utf8Decode(reqMod.gunzip(withHeaders)),
    JSON.stringify(fixture.requests.step3)
  );
});

test("gunzip rejects corrupted CRC32", () => {
  const gz = new Uint8Array(
    zlib.gzipSync(Buffer.from(JSON.stringify(fixture.requests.step1)))
  );
  gz[gz.length - 8] ^= 0xff;
  assert.throws(() => reqMod.gunzip(gz), /CRC32 mismatch/);
});

test("gzip interoperates with node zlib including empty and >70KB multi-block payloads", () => {
  const payloads = [
    new Uint8Array(0),
    reqMod.utf8Encode(JSON.stringify(fixture.requests.step7)),
    reqMod.utf8Encode("x".repeat(70000) + "测试尾部")
  ];

  for (const payload of payloads) {
    const compressed = reqMod.gzip(payload);
    const restored = zlib.gunzipSync(Buffer.from(compressed));
    assert.deepEqual(new Uint8Array(restored), payload);
  }
});

test("isValidEid and isValidImei validate checksums accurately", () => {
  assert.equal(reqMod.isValidEid(fixture.meta.srcEid), true);
  assert.equal(reqMod.isValidEid(fixture.meta.dstEid), true);
  assert.equal(reqMod.isValidEid("89002000000000000000000000000200"), false);
  assert.equal(reqMod.isValidEid("12345"), false);

  assert.equal(reqMod.isValidImei(fixture.meta.srcImei1), true);
  assert.equal(reqMod.isValidImei(fixture.meta.srcImei2), true);
  assert.equal(reqMod.isValidImei(fixture.meta.dstImei), true);
  assert.equal(reqMod.isValidImei("359999000000030"), false);
  assert.equal(reqMod.isValidImei("35999900000003a"), false);

  const parsedNone = reqMod.parseArgs(
    "host=ios.es.2degreesmobile.co.nz&target_eid=none&target_imei=NONE&dry_run=true"
  );
  assert.equal(parsedNone.target_eid, "");
  assert.equal(parsedNone.target_imei, "");
});

test("processRequest defaults to read-only observation and protects postChallenge", () => {
  const env = makeEnv();
  const gz = new Uint8Array(
    zlib.gzipSync(Buffer.from(JSON.stringify(fixture.requests.step7)))
  );
  const result = reqMod.processRequest(
    {
      method: "POST",
      url: `https://${fixture.meta.host}/`,
      headers: { "content-encoding": "gzip", "content-length": String(gz.length) },
      body: gz
    },
    `host=${fixture.meta.host}&dry_run=false`,
    env
  );
  assert.deepEqual(result, {});
  assert.match(env.logs[0], /step7-transfer-sim/);

  let mapperCalled = false;
  const gz5 = new Uint8Array(
    zlib.gzipSync(Buffer.from(JSON.stringify(fixture.requests.step5)))
  );
  const res5 = reqMod.processRequest(
    {
      method: "POST",
      url: `https://${fixture.meta.host}/`,
      headers: { "content-encoding": "gzip", "content-length": String(gz5.length) },
      body: gz5
    },
    `host=${fixture.meta.host}&dry_run=false`,
    makeEnv(),
    () => {
      mapperCalled = true;
      return { changed: true };
    }
  );
  assert.deepEqual(res5, {});
  assert.equal(mapperCalled, false);
});

test("processRequest supports dry_run and customMapper gzip round-trip with exact content-length", () => {
  const gz = new Uint8Array(
    zlib.gzipSync(Buffer.from(JSON.stringify(fixture.requests.step7)))
  );
  const req = {
    method: "POST",
    url: `https://${fixture.meta.host}/`,
    headers: {
      "content-type": "application/json",
      "content-encoding": "gzip",
      "Content-Length": String(gz.length)
    },
    body: gz
  };

  const dryEnv = makeEnv();
  const dryRes = reqMod.processRequest(
    req,
    `host=${fixture.meta.host}&dry_run=true`,
    dryEnv,
    (actions) => ({
      changed: true,
      actions: actions.map((item) => ({ ...item })),
      note: "synthetic-test"
    })
  );
  assert.deepEqual(dryRes, {});
  assert.equal(dryEnv.notifications.length, 1);

  const liveEnv = makeEnv();
  const liveRes = reqMod.processRequest(
    req,
    `host=${fixture.meta.host}&dry_run=false&target_eid=${fixture.meta.dstEid}`,
    liveEnv,
    (actions, cfg) => {
      const cloned = JSON.parse(JSON.stringify(actions));
      cloned[2]["target-device"].eid = cfg.target_eid;
      return { changed: true, actions: cloned, note: "hook-applied" };
    }
  );
  assert.ok(liveRes.body instanceof Uint8Array);
  assert.equal(
    liveRes.headers["Content-Length"],
    String(liveRes.body.length)
  );
  assert.equal(liveRes.headers["content-encoding"], "gzip");

  const decoded = JSON.parse(
    zlib.gunzipSync(Buffer.from(liveRes.body)).toString("utf8")
  );
  assert.equal(decoded[2]["target-device"].eid, fixture.meta.dstEid);
  assert.deepEqual(decoded[2]["source-device"], fixture.requests.step7[2]["source-device"]);
});

test("processRequest ignores non-matching host and non-POST requests", () => {
  const getRes = reqMod.processRequest(
    { method: "GET", url: `https://${fixture.meta.host}/`, body: "[]" },
    `host=${fixture.meta.host}`,
    makeEnv()
  );
  assert.deepEqual(getRes, {});

  const otherHostRes = reqMod.processRequest(
    { method: "POST", url: "https://other.example.invalid/", body: "[]" },
    `host=${fixture.meta.host}`,
    makeEnv()
  );
  assert.deepEqual(otherHostRes, {});
});

test("processResponse extracts LPA code from gzip and plain JSON and stays read-only", () => {
  const step7Json = JSON.stringify(fixture.responses.step7);
  const gzRes = new Uint8Array(zlib.gzipSync(Buffer.from(step7Json)));

  const envGz = makeEnv();
  const retGz = resMod.processResponse(
    { url: `https://${fixture.meta.host}/` },
    { body: gzRes },
    `host=${fixture.meta.host}`,
    envGz
  );
  const expectedLpa = `LPA:1$${fixture.meta.smdpFqdn}$`;
  assert.deepEqual(retGz, {});
  assert.equal(envGz.notifications.length, 1);
  assert.equal(envGz.notifications[0].subtitle, expectedLpa);
  assert.deepEqual(envGz.notifications[0].options, {
    action: "clipboard",
    text: expectedLpa
  });
  assert.equal(envGz.store.entitlement_last_lpa_code, expectedLpa);
  const savedProfile = JSON.parse(envGz.store.entitlement_last_profile_json);
  assert.equal(savedProfile.lpa_code, expectedLpa);
  assert.equal(savedProfile.alt_smdp_fqdn, fixture.meta.smdpFqdn);
  assert.equal(savedProfile.iccid, fixture.meta.newIccid);
  assert.equal(savedProfile.use_ds, false);
  assert.equal(savedProfile.profile_released, false);
  assert.equal(savedProfile.status, 6000);
  assert.equal(savedProfile.host, fixture.meta.host);
  assert.ok(savedProfile.updated_at);

  const envPlain = makeEnv();
  const retPlain = resMod.processResponse(
    { url: `https://${fixture.meta.host}/` },
    { body: step7Json },
    `host=${fixture.meta.host}`,
    envPlain
  );
  assert.deepEqual(retPlain, {});
  assert.equal(envPlain.notifications.length, 1);
  assert.deepEqual(envPlain.notifications[0].options, {
    action: "clipboard",
    text: expectedLpa
  });
  assert.equal(envPlain.store.entitlement_last_lpa_code, expectedLpa);

  const envToken = makeEnv();
  resMod.processResponse(
    { url: `https://${fixture.meta.host}/` },
    { body: JSON.stringify(fixture.responses.step5) },
    `host=${fixture.meta.host}`,
    envToken
  );
  assert.match(envToken.logs[0], /transfer-token issued: gAAAAAB_SYNT\.\.\./);
  assert.ok(!envToken.logs[0].includes("VALUE"));

  const envErr = makeEnv();
  resMod.processResponse(
    { url: `https://${fixture.meta.host}/` },
    { body: JSON.stringify(fixture.responses.error) },
    `host=${fixture.meta.host}`,
    envErr
  );
  assert.equal(envErr.notifications.length, 1);
  assert.equal(envErr.notifications[0].subtitle, "status 6101");
  assert.equal(envErr.notifications[0].options, undefined);
  assert.equal(envErr.store.entitlement_last_lpa_code, undefined);
});

test("Surge module files declare every placeholder and never enable wildcard MITM", () => {
  const moduleFiles = [
    "modules/entitlement-debug.sgmodule",
    "modules/entitlement-debug-local.sgmodule"
  ];

  for (const rel of moduleFiles) {
    const content = fs.readFileSync(path.join(rootDir, rel), "utf8");
    const argsLine = content
      .split(/\r?\n/)
      .find((line) => line.startsWith("#!arguments="));
    assert.ok(argsLine, `${rel} missing #!arguments`);

    const argPairs = argsLine
      .slice("#!arguments=".length)
      .split(",")
      .map((pair) => pair.trim())
      .filter(Boolean);
    for (const pair of argPairs) {
      assert.match(
        pair,
        /^[A-Za-z0-9_]+:[^,:]+$/,
        `${rel} has invalid #!arguments entry: ${pair}`
      );
    }

    const declared = new Set(argPairs.map((pair) => pair.split(":")[0]));

    const placeholders = [...content.matchAll(/\{\{\{([^}]+)\}\}\}/g)].map(
      (m) => m[1]
    );
    for (const name of placeholders) {
      assert.ok(declared.has(name), `${rel} uses undeclared placeholder ${name}`);
    }

    const mitmMatch = content.match(/\[MITM\]([\s\S]*?)(?:\n\[|$)/);
    assert.ok(mitmMatch, `${rel} missing [MITM] section`);
    const hostnameLine = mitmMatch[1]
      .split(/\r?\n/)
      .find((line) => line.trim().startsWith("hostname"));
    assert.ok(hostnameLine, `${rel} missing MITM hostname`);
    assert.ok(!hostnameLine.includes("*"), `${rel} must not use wildcard MITM`);
  }
});
