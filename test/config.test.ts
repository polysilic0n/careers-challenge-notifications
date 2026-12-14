import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../core/config.js";

test("defaults: port 8080, auto-provision off", () => {
  const c = loadConfig({});
  assert.equal(c.port, 8080);
  assert.equal(c.autoProvisionDevices, false);
  assert.equal(c.callbackUrl, "http://localhost:8080/callbacks/gateway");
  assert.equal(c.maxInFlight, 1500, "spec: 1,500 sends in flight per worker");
});

test("MAX_IN_FLIGHT is read and checked (WI-06)", () => {
  assert.equal(loadConfig({ MAX_IN_FLIGHT: "50" }).maxInFlight, 50);
  assert.equal(loadConfig({ MAX_IN_FLIGHT: "" }).maxInFlight, 1500, "compose passes an empty default through");
  assert.throws(() => loadConfig({ MAX_IN_FLIGHT: "0" }), /MAX_IN_FLIGHT/);
  assert.throws(() => loadConfig({ MAX_IN_FLIGHT: "-5" }), /MAX_IN_FLIGHT/);
  assert.throws(() => loadConfig({ MAX_IN_FLIGHT: "fifty" }), /MAX_IN_FLIGHT/);
});

test("reads compose-style values", () => {
  const c = loadConfig({
    PORT: "8080",
    AUTO_PROVISION_DEVICES: "true",
    GATEWAY_URL: "http://host.docker.internal:9000",
    DATABASE_URL: "postgres://postgres:postgres@postgres:5432/postgres",
  });
  assert.equal(c.autoProvisionDevices, true);
  assert.equal(c.gatewayUrl, "http://host.docker.internal:9000");
});

test("rejects bad values instead of guessing", () => {
  assert.throws(() => loadConfig({ PORT: "80a" }), /PORT/);
  assert.throws(() => loadConfig({ PORT: "70000" }), /PORT/);
  assert.throws(() => loadConfig({ AUTO_PROVISION_DEVICES: "maybe" }), /AUTO_PROVISION_DEVICES/);
  assert.throws(() => loadConfig({ GATEWAY_URL: "not a url" }), /GATEWAY_URL/);
  // Each parses as a URL, but the gateway client couldn't send a single request with it.
  for (const g of ["localhost:9000", "host.docker.internal:9000", "https://gw:9000", "ftp://gw"]) {
    assert.throws(() => loadConfig({ GATEWAY_URL: g }), /GATEWAY_URL must be an http/, g);
  }
});
