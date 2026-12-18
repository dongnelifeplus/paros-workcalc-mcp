#!/usr/bin/env node
/**
 * stdio <-> MCP bridge for local clients (Claude Desktop, Cursor, Glama sandbox).
 * Reads newline-delimited JSON-RPC messages on stdin and writes the worker's
 * JSON-RPC responses to stdout, using the same worker code as the hosted endpoint.
 *
 *   node mcp-stdio.mjs
 */
import readline from "node:readline";
import worker from "./_worker.js";

const ORIGIN = "https://paros-workcalc-mcp.pages.dev";
const clientIp = "stdio-" + process.pid + "-" + Math.random().toString(16).slice(2);
const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on("line", async (line) => {
  const text = line.trim();
  if (!text) return;
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return;
  }
  try {
    const res = await worker.fetch(
      new Request(ORIGIN + "/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "cf-connecting-ip": clientIp,
        },
        body: JSON.stringify(payload),
      }),
      {},
    );
    if (res.status === 202) return; // notification, no response
    const body = await res.text();
    if (body) process.stdout.write(body.endsWith("\n") ? body : body + "\n");
  } catch (err) {
    const id = payload && payload.id !== undefined ? payload.id : null;
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: String((err && err.message) || err) } }) + "\n",
    );
  }
});
