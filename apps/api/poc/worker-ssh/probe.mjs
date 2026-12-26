/* global console */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { Duplex } from "node:stream";

// Public fixture only, from ssh2 1.17.0 test/fixtures/keyParser/openssh_new_ed25519.pub.
const publicBlob = "AAAAC3NzaC1lZDI1NTE5AAAAILI4wa2zRZoB26D015dsafYmu3jDCI7rh26bFXZrUiAp";
const pin = "SHA256:cT6Ca0I/0a+wzMQKCDuIYpYxEPWwe8O+hI+wBauuM2g";
function matchesPin(raw) {
  return `SHA256:${createHash("sha256").update(raw).digest("base64").replace(/=+$/, "")}` === pin;
}

export default {
  async test() {
    const key = Buffer.from(publicBlob, "base64");
    assert.equal(matchesPin(key), true);
    key[key.length - 1] ^= 1;
    assert.equal(matchesPin(key), false);
    console.log("fixture: pin matched, changed key rejected");

    const { Client } = await import("ssh2");
    const client = new Client();
    let bytes = 0;
    let connected = false;
    let verified = false;
    let handshake = false;
    const sock = new Duplex({
      read() {},
      write(data, _, done) {
        bytes += data.length;
        done();
      },
    });
    client.on("connect", () => (connected = true));
    client.on("handshake", () => (handshake = true));
    try {
      const failure = await new Promise((resolve, reject) => {
        client.on("error", resolve);
        client.on("ready", () => reject(new Error("unexpected authentication")));
        client.connect({
          sock,
          readyTimeout: 2000,
          username: "fixture",
          authHandler: () => false,
          hostVerifier(raw) {
            verified = true;
            return matchesPin(raw);
          },
        });
      });
      console.log(
        "client:",
        JSON.stringify({ connected, bytes, verified, handshake }),
        failure.message,
      );
      assert.match(
        failure.message,
        /WebAssembly\.instantiate\(\): Wasm code generation disallowed by embedder/,
      );
      assert.equal(connected, true);
      assert.equal(bytes, 0);
      assert.equal(verified, false);
      assert.equal(handshake, false);
    } finally {
      sock.destroy();
    }
    assert.equal(sock.destroyed, true);
    console.log("BLOCKED before SSH identification");
  },
};
