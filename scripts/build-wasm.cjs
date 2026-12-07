#!/usr/bin/env node
// Builds the WebAssembly binding of the Rust core into ./wasm (gitignored, never published).
// Needs the wasm32-unknown-unknown target and wasm-bindgen-cli matching the pinned crate version:
//   rustup target add wasm32-unknown-unknown
//   cargo install wasm-bindgen-cli --version 0.2.100 --locked
"use strict"

const { spawnSync } = require("node:child_process")
const path = require("node:path")

const root = path.join(__dirname, "..")
const run = (cmd, args) => {
  const result = spawnSync(cmd, args, { cwd: root, stdio: "inherit" })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run("cargo", ["build", "-p", "ouro-friends-wasm", "--target", "wasm32-unknown-unknown", "--release", "--locked"])
run("wasm-bindgen", [
  "--target", "nodejs",
  "--out-dir", "wasm",
  "--out-name", "ouro_friends_wasm",
  "target/wasm32-unknown-unknown/release/ouro_friends_wasm.wasm",
])
