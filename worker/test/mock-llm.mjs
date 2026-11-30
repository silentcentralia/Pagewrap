// worker/test/mock-llm.mjs — 本地 mock OpenAI 兼容服务（供 wrangler dev 集成测试）
// 用法: node test/mock-llm.mjs [port=8799]
// 行为: 任何 /chat/completions 请求返回 content = "<base路径标记>:{model}"；
//       记录请求到 stdout（含路径与 model），供人工核对解析顺序。
import http from "node:http";
const port = Number(process.argv[2] || 8799);
const server = http.createServer((req, res) => {
  if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
    res.writeHead(404); res.end("not found"); return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    let parsed = {};
    try { parsed = JSON.parse(body); } catch {}
    const marker = req.url.startsWith("/user") ? "USER" : "GLOBAL";
    console.log(`[mock] ${req.url} model=${parsed.model || ""}`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: `${marker}:${parsed.model || "m"}` } }] }));
  });
});
server.listen(port, () => console.log(`mock LLM listening on :${port}`));
